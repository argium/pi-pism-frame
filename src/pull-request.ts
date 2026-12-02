import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LOOKUP_TIMEOUT_MS = 15_000;
const MAX_COMMAND_OUTPUT = 4 * 1024 * 1024;
const AZURE_DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
const API_VERSION = "7.1";
const GITHUB_LINK = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;
const GITHUB_REMOTE = /^(?:(?:https|ssh):\/\/(?:[^/@\s]+@)?|git@)github\.com[:/]/i;
const GITHUB_THREADS = `query($owner: String!, $repository: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $repository) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $endCursor) {
        nodes { isResolved comments(first: 1) { nodes { createdAt } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

type CommentSummary = { count: number; oldest?: number };
export type PullRequest = {
  service: "github" | "azure";
  number: number;
  url: string;
  comments?: CommentSummary;
};

type Run = (command: string, args: string[]) => Promise<string>;
type Exec = (...args: Parameters<ExtensionAPI["exec"]>) => Promise<{ code: number; stdout: string }>;

function summarize(dates: (string | undefined)[]): CommentSummary {
  let oldest: number | undefined;
  for (const date of dates) {
    const time = typeof date === "string" ? Date.parse(date) : NaN;
    if (Number.isFinite(time) && (oldest === undefined || time < oldest)) oldest = time;
  }
  return { count: dates.length, oldest };
}

type GitHubThread = { isResolved?: boolean; comments?: { nodes?: { createdAt?: string }[] } };
type GitHubPage = {
  data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: GitHubThread[] } } } };
};

async function githubPullRequest(run: Run): Promise<PullRequest | undefined> {
  const pr = JSON.parse(await run("gh", ["pr", "view", "--json", "state,url,number"]));
  if (pr?.state !== "OPEN" || typeof pr.url !== "string") return undefined;
  const link = GITHUB_LINK.exec(pr.url);
  if (!link || pr.number !== Number(link[3]) || !validNumber(pr.number)) return undefined;

  const [, owner, repository] = link;
  const result: PullRequest = { service: "github", number: pr.number, url: pr.url };
  try {
    const pages: GitHubPage[] = JSON.parse(await run("gh", [
      "api", "graphql", "--paginate", "--slurp", "-f", `query=${GITHUB_THREADS}`,
      "-f", `owner=${owner}`, "-f", `repository=${repository}`, "-F", `number=${result.number}`,
    ]));
    const dates = pages.flatMap((page) => {
      const nodes = page.data?.repository?.pullRequest?.reviewThreads?.nodes;
      if (!Array.isArray(nodes)) throw new Error("Review threads unavailable");
      return nodes.filter((thread) => thread?.isResolved === false)
        .map((thread) => thread.comments?.nodes?.[0]?.createdAt);
    });
    result.comments = summarize(dates);
  } catch {
    // The PR link is useful even if the token cannot read threads.
  }
  return result;
}

type AzureRepo = { organization: string; project: string; repository: string };

function parseAzureRemote(remote: string): AzureRepo | undefined {
  const ssh = /^(?:ssh:\/\/)?git@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)[:/]v3\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(remote);
  const cloud = /^https:\/\/(?:[^/@\s]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)$/i.exec(remote);
  const legacy = /^https:\/\/(?:[^/@\s]+@)?([\w-]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/]+)$/i.exec(remote);
  const match = ssh ?? cloud ?? legacy;
  if (!match) return undefined;
  try {
    const segments = match.slice(1).map(decodeURIComponent);
    if (segments.some((part) => !part || part === "." || part === ".." || /[/\\\p{Cc}]/u.test(part))) return undefined;
    const [organization, project, repository] = segments.map(encodeURIComponent);
    return { organization, project, repository };
  } catch {
    return undefined;
  }
}

function validNumber(number: unknown): number is number {
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0;
}

type AzureThread = {
  status?: string;
  isDeleted?: boolean;
  comments?: { commentType?: string; isDeleted?: boolean; publishedDate?: string }[];
};

async function azurePullRequest(
  run: Run, remote: AzureRepo, ref: string, signal: AbortSignal, request: typeof fetch,
): Promise<PullRequest | undefined> {
  const tokenArgs = [
    "account", "get-access-token", "--resource", AZURE_DEVOPS_RESOURCE,
    "--query", "accessToken", "--output", "tsv", "--only-show-errors",
  ];
  // Azure CLI is a batch shim on Windows. The shell receives only these fixed arguments.
  const token = (process.platform === "win32"
    ? await run(process.env.ComSpec || "cmd.exe", ["/d", "/c", "az", ...tokenArgs])
    : await run("az", tokenArgs)).trim();
  if (!token) return undefined;

  const { organization, project, repository } = remote;
  const projectUrl = `https://dev.azure.com/${organization}/${project}`;
  const api = `${projectUrl}/_apis/git/repositories/${repository}/pullrequests`;
  const get = async <T>(url: string, params: Record<string, string> = {}): Promise<T[]> => {
    signal.throwIfAborted();
    const query = new URLSearchParams({ "api-version": API_VERSION, ...params });
    const response = await request(`${url}?${query}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      redirect: "error", signal,
    });
    if (!response.ok) throw new Error("Azure DevOps lookup failed");
    const body = await response.json() as { value?: unknown } | null;
    if (!Array.isArray(body?.value)) throw new Error("Unrecognised Azure DevOps response");
    return body.value;
  };

  const prs = await get<{ pullRequestId?: unknown }>(api, {
    "searchCriteria.sourceRefName": ref, "searchCriteria.status": "active", "$top": "1",
  });
  const number = prs[0]?.pullRequestId;
  if (!validNumber(number)) return undefined;
  const result: PullRequest = {
    service: "azure", number, url: `${projectUrl}/_git/${repository}/pullrequest/${number}`,
  };
  try {
    const threads = await get<AzureThread>(`${api}/${number}/threads`);
    const dates = threads.flatMap((thread) => {
      if (!thread || thread.isDeleted || (thread.status !== "active" && thread.status !== "pending")) return [];
      const firstText = thread.comments?.find((comment) => comment?.commentType === "text" && !comment.isDeleted);
      return firstText ? [firstText.publishedDate] : [];
    });
    result.comments = summarize(dates);
  } catch {
    // A threads failure does not invalidate the open PR we found.
  }
  return result;
}

/** Find the current branch's open PR. A detached HEAD, unavailable CLI or unreadable PR leaves the header alone. */
export async function readPullRequest(
  exec: Exec, cwd: string, cancelled: AbortSignal, request: typeof fetch = fetch,
): Promise<PullRequest | undefined> {
  const signal = AbortSignal.any([cancelled, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
  const run: Run = async (command, args) => {
    signal.throwIfAborted();
    const result = await exec(command, args, { cwd, signal, maxBuffer: MAX_COMMAND_OUTPUT });
    if (result.code !== 0) throw new Error("PR lookup command failed");
    return result.stdout;
  };
  try {
    const ref = (await run("git", ["symbolic-ref", "--quiet", "HEAD"])).trim();
    if (!ref.startsWith("refs/heads/")) return undefined;
    const lines = (await run("git", ["remote", "-v"])).split(/\r?\n/);
    const fetchRemotes = lines.flatMap((line) => {
      const match = /^(\S+)\t(.+) \(fetch\)$/.exec(line);
      return match ? [{ name: match[1], url: match[2] }] : [];
    });
    const origin = fetchRemotes.find((remote) => remote.name === "origin");
    if (origin && GITHUB_REMOTE.test(origin.url)) return await githubPullRequest(run);
    const azure = (origin && parseAzureRemote(origin.url)) ??
      fetchRemotes.map((remote) => parseAzureRemote(remote.url)).find((remote) => remote !== undefined);
    if (azure) return await azurePullRequest(run, azure, ref, signal, request);
    if (fetchRemotes.some((remote) => GITHUB_REMOTE.test(remote.url))) return await githubPullRequest(run);
  } catch {
    // The frame is optional and must not interrupt a session for a Git or provider error.
  }
  return undefined;
}
