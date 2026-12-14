import { describe, expect, it } from "vitest";
import { isQueueTip, liveQueueHead, parseQueueGroup } from "../hygiene/queue-identity.ts";
import { AnonymousTokenSource } from "../lib/broker-client.ts";
import { fakeFetch, jsonResponse, type FakeRoute } from "../lib/fakes.ts";
import { GitHubClient, GitHubError } from "../lib/github.ts";

const repo = "shrincsnet/shrincs.review";
const sha = "a".repeat(40);
const parent = "b".repeat(40);
const head = "c".repeat(40);
const branch = `gh-readonly-queue/main/pr-42-${parent}`;
const group = { sha, parent, branch, pr: 42 };
const headCommit = { oid: sha, parents: { totalCount: 1, nodes: [{ oid: parent }] } };
const entry = { baseCommit: { oid: parent }, headCommit };
const pull = { state: "OPEN", baseRefName: "main", headRefOid: head, mergeQueueEntry: entry };
const repository = {
  ref: { target: { oid: sha } }, pullRequest: pull,
  mergeQueue: { configuration: { mergeMethod: "SQUASH", mergingStrategy: "ALLGREEN" } },
};

function client(...routes: FakeRoute[]) {
  const fetch = fakeFetch(...routes, ({ url, body }) => {
    if (url.pathname === "/graphql") {
      const { query, variables } = JSON.parse(body);
      expect(variables).toEqual({ owner: "shrincsnet", name: "shrincs.review", number: 42, ref: `refs/heads/${branch}` });
      expect(query).toContain("mergeQueueEntry");
      return jsonResponse({ data: { repository } });
    }
  });
  return new GitHubClient({ repo, tokens: new AnonymousTokenSource(), maxRetries: 0, fetch });
}

describe("parseQueueGroup", () => {
  it("normalizes only the optional heads prefix", () => {
    expect(parseQueueGroup(sha, branch)).toEqual(group);
    expect(parseQueueGroup(sha, `refs/heads/${branch}`)).toEqual(group);
    for (const ref of [`refs/tags/${branch}`, `${branch}/more`, branch.replace("main", "dev"), branch.slice(0, -1), branch.replace(parent, parent.toUpperCase())]) {
      expect(parseQueueGroup(sha, ref)).toBeUndefined();
    }
    for (const n of ["0", "042", "-1", "9007199254740992"]) expect(parseQueueGroup(sha, branch.replace("42", n))).toBeUndefined();
    for (const bad of [sha.toUpperCase(), sha.slice(1), `${sha}0`]) expect(parseQueueGroup(bad, branch)).toBeUndefined();
  });
});

describe("liveQueueHead", () => {
  it("binds the PR to the live synthetic commit regardless of its subject", async () => {
    expect(await liveQueueHead(client(), group)).toBe(head);
  });

  it("rejects a deleted or moved queue branch or a different grouping strategy", async () => {
    for (const change of [{ ref: null }, { ref: { target: { oid: head } } }, { mergeQueue: { configuration: { mergeMethod: "SQUASH", mergingStrategy: "HEADGREEN" } } }]) {
      expect(await liveQueueHead(client(() => jsonResponse({ data: { repository: { ...repository, ...change } } })), group)).toBeUndefined();
    }
  });

  it("requires exactly the parent named by the branch", async () => {
    for (const nodes of [[], [{ oid: head }], [{ oid: parent }, { oid: head }]]) {
      const mergeQueueEntry = { ...entry, headCommit: { oid: sha, parents: { totalCount: nodes.length, nodes } } };
      const gh = client(() => jsonResponse({ data: { repository: { ...repository, pullRequest: { ...pull, mergeQueueEntry } } } }));
      expect(await liveQueueHead(gh, group)).toBeUndefined();
    }
  });

  it("rejects stale membership, retargeted or closed PRs and invalid head OIDs", async () => {
    for (const change of [{ state: "CLOSED" }, { baseRefName: "dev" }, { headRefOid: "" }, { mergeQueueEntry: null },
      { mergeQueueEntry: { headCommit: null } }, { mergeQueueEntry: { headCommit: { oid: head } } }]) {
      const gh = client(() => jsonResponse({ data: { repository: { ...repository, pullRequest: { ...pull, ...change } } } }));
      expect(await liveQueueHead(gh, group)).toBeUndefined();
    }
  });

  it("propagates GraphQL errors", async () => {
    await expect(liveQueueHead(client(() => jsonResponse({ errors: [{ message: "failed" }] })), group)).rejects.toThrow(GitHubError);
  });
});

describe("isQueueTip", () => {
  it("guards every tip under main's queue prefix", async () => {
    const gh = client(({ url }) => url.pathname === `/repos/${repo}/git/matching-refs/heads/gh-readonly-queue/main/`
      ? jsonResponse([{ object: { sha: parent } }, { object: { sha } }]) : undefined);
    expect(await isQueueTip(gh, sha)).toBe(true);
    expect(await isQueueTip(gh, head)).toBe(false);
  });

  it("accepts unpaginated listings over 100 refs and follows Link rel=next pagination", async () => {
    const big = client(({ url }) => url.pathname === `/repos/${repo}/git/matching-refs/heads/gh-readonly-queue/main/`
      ? jsonResponse(Array(123).fill({ object: { sha: parent } })) : undefined);
    expect(await isQueueTip(big, head)).toBe(false);

    let pages = 0;
    const paged = client(({ url }) => {
      if (url.pathname !== `/repos/${repo}/git/matching-refs/heads/gh-readonly-queue/main/`) return undefined;
      pages++;
      if (!url.searchParams.get("page")) {
        return jsonResponse([{ object: { sha: parent } }], 200, { link: `<${url.origin}${url.pathname}?per_page=100&page=2>; rel="next"` });
      }
      return jsonResponse([{ object: { sha } }], 200, { link: `<${url.origin}${url.pathname}?per_page=100&page=1>; rel="prev"` });
    });
    expect(await isQueueTip(paged, sha)).toBe(true);
    expect(pages).toBe(2);
    expect(await isQueueTip(paged, head)).toBe(false);
  });

  it("never clears a PR write on a truncated listing, invalid entry, or API failure", async () => {
    for (const response of [
      jsonResponse([], 200, { link: '<https://api.github.test/repos/shrincsnet/shrincs.review/git/matching-refs/heads/gh-readonly-queue/main/?page=2>; rel="next"' }),
      jsonResponse([], 200, { link: '<https://evil.example/next>; rel="next"' }),
      jsonResponse([{ object: {} }]),
      jsonResponse({}, 403),
    ]) {
      await expect(isQueueTip(client(() => response), head)).rejects.toThrow();
    }
  });
});
