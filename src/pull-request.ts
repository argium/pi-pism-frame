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

type CommentSummary = { count: number; newest?: number };
type BuildOutcome = "failed" | "blocked" | "running" | "passed" | "expired" | "queued" | "waiting";
/** The most urgent build state, with how many builds or checks are in it. */
type BuildSummary = { state: BuildOutcome; count: number };
export type PullRequest = {
  service: "github" | "azure";
  number: number;
  url: string;
  comments?: CommentSummary;
  build?: BuildSummary;
};

type Run = (command: string, args: string[]) => Promise<string>;
type Exec = (...args: Parameters<ExtensionAPI["exec"]>) => Promise<{ code: number; stdout: string }>;

function summarize(dates: (string | undefined)[]): CommentSummary {
  let newest: number | undefined;
  for (const date of dates) {
    const time = typeof date === "string" ? Date.parse(date) : NaN;
    if (Number.isFinite(time) && (newest === undefined || time > newest)) newest = time;
  }
  return { count: dates.length, newest };
}

function summarizeBuilds(outcomes: (BuildOutcome | undefined)[], priority: BuildOutcome[]): BuildSummary | undefined {
  for (const state of priority) {
    const count = outcomes.filter((outcome) => outcome === state).length;
    if (count > 0) return { state, count };
  }
  return undefined;
}

// CheckRun reports `conclusion`; a commit status reports `state`. Cancelled, skipped and neutral checks are ignored.
type GitHubCheck = { status?: string; conclusion?: string | null; state?: string };
const GITHUB_FAILED = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"]);

function githubOutcome(check: GitHubCheck): BuildOutcome | undefined {
  const result = check?.conclusion || check?.state;
  if (result && GITHUB_FAILED.has(result)) return "failed";
  const unfinished = (check?.status !== undefined && check.status !== "COMPLETED") ||
    result === "PENDING" || result === "EXPECTED";
  if (unfinished) return "running";
  return result === "SUCCESS" ? "passed" : undefined;
}

type GitHubThread = { isResolved?: boolean; comments?: { nodes?: { createdAt?: string }[] } };
type GitHubPage = {
  data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: GitHubThread[] } } } };
};

async function githubPullRequest(run: Run): Promise<PullRequest | undefined> {
  const pr = JSON.parse(await run("gh", ["pr", "view", "--json", "state,url,number,statusCheckRollup"]));
  if (pr?.state !== "OPEN" || typeof pr.url !== "string") return undefined;
  const link = GITHUB_LINK.exec(pr.url);
  if (!link || pr.number !== Number(link[3]) || !validNumber(pr.number)) return undefined;

  const [, owner, repository] = link;
  const result: PullRequest = { service: "github", number: pr.number, url: pr.url };
  if (Array.isArray(pr.statusCheckRollup)) result.build = summarizeBuilds(pr.statusCheckRollup.map(githubOutcome), ["failed", "running", "passed"]);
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

const AZURE_BUILD_POLICY = "0609b952-1397-4640-95ec-e00a01b2c241";
type AzurePolicy = {
  configuration?: { type?: { id?: string }; settings?: { manualQueueOnly?: boolean } };
  status?: string;
  context?: { buildId?: number; isExpired?: boolean };
};

function azureOutcome(policy: AzurePolicy, isDraft: boolean): BuildOutcome | undefined {
  if (policy?.configuration?.type?.id !== AZURE_BUILD_POLICY) return undefined;
  if (policy.status === "approved") return "passed";
  // Azure rejects the validation with buildId 0 when a merge conflict prevents the build from starting.
  if (policy.status === "rejected") return policy.context?.buildId === 0 ? "blocked" : "failed";
  if (policy.status === "running") return "running";
  if (policy.status === "queued") {
    if (policy.context?.isExpired) return "expired";
    if (validNumber(policy.context?.buildId)) return "queued";
    if (!isDraft && !policy.configuration.settings?.manualQueueOnly) return "waiting";
  }
  return undefined;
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

  const prs = await get<{ pullRequestId?: unknown; isDraft?: boolean; repository?: { project?: { id?: string } } }>(api, {
    "searchCriteria.sourceRefName": ref, "searchCriteria.status": "active", "$top": "1",
  });
  const number = prs[0]?.pullRequestId;
  if (!validNumber(number)) return undefined;
  const result: PullRequest = {
    service: "azure", number, url: `${projectUrl}/_git/${repository}/pullrequest/${number}`,
  };
  try {
    const projectId = prs[0].repository?.project?.id;
    if (projectId) {
      const policies = await get<AzurePolicy>(`${projectUrl}/_apis/policy/evaluations`, {
        artifactId: `vstfs:///CodeReview/CodeReviewId/${projectId}/${number}`, "api-version": "7.1-preview.1",
      });
      result.build = summarizeBuilds(policies.map(policy => azureOutcome(policy, prs[0].isDraft === true)),
        ["failed", "blocked", "passed", "expired", "running", "queued", "waiting"]);
    }
  } catch {
    // Builds are optional detail; a failure here must not hide the PR or its comments.
  }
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
