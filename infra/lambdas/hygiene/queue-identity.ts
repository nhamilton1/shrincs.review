import { parseLink, type GitHubClient } from "../lib/github.ts";

const oid = /^[0-9a-f]{40}$/;

/** A merge queue branch identifies a candidate, not proof of live membership. */
export interface QueueGroup {
  sha: string;
  branch: string;
  pr: number;
  parent: string;
}

/** Accept only GitHub's main queue branch spelling, with or without refs/heads/. */
export function parseQueueGroup(sha: string, ref: string): QueueGroup | undefined {
  const match = /^(?:refs\/heads\/)?(gh-readonly-queue\/main\/pr-([1-9]\d*)-([0-9a-f]{40}))$/.exec(ref);
  if (!match || !oid.test(sha)) return undefined;
  const pr = Number(match[2]);
  if (!Number.isSafeInteger(pr)) return undefined;
  return { sha, branch: match[1]!, pr, parent: match[3]! };
}

interface QueuedPull {
  state: string;
  baseRefName: string;
  headRefOid: string;
  mergeQueueEntry: {
    baseCommit: { oid: string } | null;
    headCommit: { oid: string; parents: { totalCount: number; nodes: { oid: string }[] } } | null;
  } | null;
}

/** Resolve the affected PR's own entry, without inferring predecessors from commit messages. */
export async function queueGroupForPr(gh: GitHubClient, number: number): Promise<QueueGroup | undefined> {
  const [owner, name] = gh.repo.split("/");
  const query = `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) { mergeQueueEntry { baseCommit { oid } headCommit { oid } } }
    }
  }`;
  const { repository } = await gh.graphql<{ repository: { pullRequest: Pick<QueuedPull, "mergeQueueEntry"> } }>(
    query, { owner, name, number },
  );
  const entry = repository.pullRequest.mergeQueueEntry;
  if (entry === null) return undefined;
  const group = parseQueueGroup(entry.headCommit?.oid ?? "", `gh-readonly-queue/main/pr-${number}-${entry.baseCommit?.oid}`);
  if (!group) throw new Error("hygiene: incomplete queue entry");
  return group;
}

/** Return the current PR head only for this live SQUASH entry; ALLGREEN checks its parent separately. */
export async function liveQueueHead(gh: GitHubClient, group: QueueGroup): Promise<string | undefined> {
  const [owner, name] = gh.repo.split("/");
  const query = `query($owner: String!, $name: String!, $number: Int!, $ref: String!) {
    repository(owner: $owner, name: $name) {
      ref(qualifiedName: $ref) { target { oid } }
      mergeQueue(branch: "main") { configuration { mergeMethod mergingStrategy } }
      pullRequest(number: $number) {
        state baseRefName headRefOid
        mergeQueueEntry { baseCommit { oid } headCommit { oid parents(first: 2) { totalCount nodes { oid } } } }
      }
    }
  }`;
  const { repository } = await gh.graphql<{ repository: {
    ref: { target: { oid: string } | null } | null;
    mergeQueue: { configuration: { mergeMethod: string; mergingStrategy: string } | null } | null;
    pullRequest: QueuedPull | null;
  } | null }>(query, { owner, name, number: group.pr, ref: `refs/heads/${group.branch}` });
  const config = repository?.mergeQueue?.configuration;
  if (repository?.ref?.target?.oid !== group.sha || config?.mergeMethod !== "SQUASH" || config.mergingStrategy !== "ALLGREEN") return undefined;
  const pr = repository.pullRequest;
  const entry = pr?.mergeQueueEntry;
  if (pr?.state !== "OPEN" || pr.baseRefName !== "main" || entry?.headCommit?.oid !== group.sha || entry.baseCommit?.oid !== group.parent) return undefined;
  const { parents } = entry.headCommit;
  if (parents.totalCount !== 1 || parents.nodes[0]?.oid !== group.parent) return undefined;
  return oid.test(pr.headRefOid) && pr.headRefOid !== group.sha ? pr.headRefOid : undefined;
}

const MAX_QUEUE_REF_PAGES = 20;

/** Guard PR check writes: follow any pagination and fail closed if the queue listing is truncated. */
export async function isQueueTip(gh: GitHubClient, sha: string): Promise<boolean> {
  const path = `/repos/${gh.repo}/git/matching-refs/heads/gh-readonly-queue/main/`;
  let next: string | undefined;
  for (let page = 0; page < MAX_QUEUE_REF_PAGES; page++) {
    const { data, headers } = next
      ? await gh.request<{ object: { sha: string } }[]>("GET", path, { url: next })
      : await gh.request<{ object: { sha: string } }[]>("GET", path, { query: { per_page: 100 } });
    if (!Array.isArray(data)) throw new Error("Invalid merge queue ref listing");
    for (const ref of data) {
      if (!oid.test(ref?.object?.sha ?? "")) throw new Error("Invalid merge queue ref SHA");
      if (ref.object.sha === sha) return true;
    }
    const link = headers.get("link");
    if (!link) return false;
    next = parseLink(link).next;
    if (!next) return false;
  }
  throw new Error("Incomplete merge queue ref listing");
}
