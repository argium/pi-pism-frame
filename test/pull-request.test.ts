import assert from "node:assert/strict";
import { test } from "node:test";
import { readPullRequest } from "../src/pull-request";

test("GitHub looks up an open branch PR, its failing checks and the newest of its unresolved threads", async () => {
  const url = "https://github.com/acme/app/pull/42";
  const exec: Parameters<typeof readPullRequest>[0] = async (command, args) => {
    if (command === "git") {
      return { code: 0, stdout: args[0] === "symbolic-ref"
        ? "refs/heads/fix/header\n" : "origin\tgit@github.com:acme/app.git (fetch)\n" };
    }
    assert.equal(command, "gh");
    if (args[0] === "pr") {
      assert.ok(args.includes("state,url,number,statusCheckRollup"));
      return { code: 0, stdout: JSON.stringify({ state: "OPEN", url, number: 42, statusCheckRollup: [
        { status: "COMPLETED", conclusion: "SUCCESS" },
        { status: "COMPLETED", conclusion: "FAILURE" },
        { status: "COMPLETED", conclusion: "TIMED_OUT" },
        { status: "IN_PROGRESS", conclusion: "" },
        { state: "SUCCESS" },
        { status: "COMPLETED", conclusion: "SKIPPED" },
      ] }) };
    }
    assert.ok(args.includes("--paginate"));
    assert.ok(args.includes("number=42"));
    return { code: 0, stdout: JSON.stringify([
      githubPage([{ isResolved: true }, githubThread("2026-11-25"), githubThread("2026-12-01")]),
      githubPage([githubThread("2026-11-20")]),
    ]) };
  };
  assert.deepEqual(await readPullRequest(exec, ".", new AbortController().signal), {
    service: "github", number: 42, url,
    comments: { count: 3, newest: Date.parse("2026-12-01") },
    build: { state: "failed", count: 2 },
  });
});

function githubThread(createdAt: string) {
  return { isResolved: false, comments: { nodes: [{ createdAt }] } };
}

function githubPage(nodes: unknown[]) {
  return { data: { repository: { pullRequest: { reviewThreads: { nodes } } } } };
}

test("Azure DevOps matches the full branch ref and ignores resolved and system threads", async () => {
  const exec: Parameters<typeof readPullRequest>[0] = async (command, args) => {
    if (command !== "git") return { code: 0, stdout: "test-token\n" };
    return { code: 0, stdout: args[0] === "symbolic-ref"
      ? "refs/heads/fix/header\n" : "origin\tgit@ssh.dev.azure.com:v3/acme/Project%20One/app (fetch)\n" };
  };
  const calls: string[] = [];
  const request: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer test-token");
    assert.equal(url.origin, "https://dev.azure.com");
    calls.push(url.pathname);
    if (url.pathname.endsWith("/pullrequests")) {
      assert.equal(url.searchParams.get("searchCriteria.sourceRefName"), "refs/heads/fix/header");
      assert.equal(url.searchParams.get("searchCriteria.status"), "active");
      return Response.json({ value: [{ pullRequestId: 7 }] });
    }
    if (url.pathname.endsWith("/_apis/build/builds")) {
      assert.equal(url.searchParams.get("branchName"), "refs/pull/7/merge");
      return Response.json({ value: [
        { status: "completed", result: "failed", definition: { id: 1 } },
        { status: "completed", result: "succeeded", definition: { id: 1 } }, // older run of a pipeline already seen
        { status: "completed", result: "succeeded", definition: { id: 2 } },
        { status: "completed", result: "failed", definition: { id: 3 } },
      ] });
    }
    return Response.json({ value: [
      { status: "active", comments: [{ commentType: "system", publishedDate: "2026-11-12" }] },
      { status: "fixed", comments: [{ commentType: "text", publishedDate: "2026-11-15" }] },
      { status: "pending", comments: [{ commentType: "text", publishedDate: "2026-11-29" }] },
      { status: "active", comments: [{ commentType: "text", publishedDate: "2026-12-01" }] },
    ] });
  };
  assert.deepEqual(await readPullRequest(exec, ".", new AbortController().signal, request), {
    service: "azure", number: 7, url: "https://dev.azure.com/acme/Project%20One/_git/app/pullrequest/7",
    comments: { count: 2, newest: Date.parse("2026-12-01") },
    build: { state: "failed", count: 2 },
  });
  assert.deepEqual(calls, [
    "/acme/Project%20One/_apis/git/repositories/app/pullrequests",
    "/acme/Project%20One/_apis/build/builds",
    "/acme/Project%20One/_apis/git/repositories/app/pullrequests/7/threads",
  ]);
});

test("a closed GitHub PR does not contribute a header link", async () => {
  const exec: Parameters<typeof readPullRequest>[0] = async (command, args) => {
    if (command === "git") return { code: 0, stdout: args[0] === "symbolic-ref"
      ? "refs/heads/fix/header" : "origin\thttps://github.com/acme/app.git (fetch)\n" };
    assert.equal(args[0], "pr");
    return { code: 0, stdout: JSON.stringify({ state: "MERGED", url: "https://github.com/acme/app/pull/42", number: 42 }) };
  };
  assert.equal(await readPullRequest(exec, ".", new AbortController().signal), undefined);
});
