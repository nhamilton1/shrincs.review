// Was a merge group built from the pull request's current head? (issues 13838 and 13912)
//
// GitHub builds a merge group from the head the pull request had when it entered the queue. On 2026-12-13 two fork
// pull requests (11591, 13174) were pushed to while they waited: GitHub recorded the pushes on the pull request,
// sent no `synchronize` event, left the entries in the queue and merged the old commits. The gate on a merge group
// reads the pull request's current head, so it certified text that was not what merged.
//
// This check compares what the group commit changes with what the pull request changes now. It answers `changed`
// only when that is certain, and `unknown` whenever it cannot tell: the gate fails on `changed` alone.
//
// What makes it certain. The group commit is the squash of one pull request on its parent, so:
// - every path the group changes is a path the pull request changes; a path that is not belongs to an older head;
// - a file the pull request adds has no earlier version to merge with, so the group must hold exactly the pull
//   request's blob at that path.
// A file the pull request modifies is not compared: `main` may have changed it too, and the merged text then
// differs from both sides. A later head that only edits existing files is therefore not detected here.
import type { GhPullFile, GitHubClient } from "../lib/github.ts";

export type QueuedHead = "current" | "changed" | "unknown";

const oid = /^[0-9a-f]{40}$/;
/** GitHub lists at most 300 files for a comparison and 3000 for a pull request: a full list may be cut short. */
const COMPARE_FILE_LIMIT = 300;
const PR_FILE_LIMIT = 3000;
/** Added files the group's own diff does not list are read one by one; past this many the answer is `unknown`. */
export const MAX_BLOB_READS = 5;

/** The blob at `path` in commit `sha`: its ID, null when there is no such file, undefined when it cannot be told. */
async function blobAt(gh: GitHubClient, sha: string, path: string): Promise<string | null | undefined> {
  const enc = path.split("/").map(encodeURIComponent).join("/");
  const r = await gh.request<unknown>("GET", `/repos/${gh.repo}/contents/${enc}`, { query: { ref: sha }, allow: [404] });
  if (r.status === 404) return null;
  const d = r.data as { type?: unknown; sha?: unknown; path?: unknown } | null;
  if (!d || typeof d !== "object" || Array.isArray(d) || d.type !== "file" || d.path !== path) return undefined;
  return typeof d.sha === "string" && oid.test(d.sha) ? d.sha : undefined;
}

/**
 * `prFiles` is the pull request's file list at its current head (`GET /pulls/<n>/files`). The caller confirms
 * afterwards that the head did not move while this ran.
 */
export async function queuedHead(gh: GitHubClient, groupSha: string, prFiles: readonly GhPullFile[]): Promise<QueuedHead> {
  if (!oid.test(groupSha) || prFiles.length >= PR_FILE_LIMIT) return "unknown";
  const parents = await gh.getCommitParents(groupSha);
  if (parents.length !== 1 || !oid.test(parents[0]!)) return "unknown";
  const built = (await gh.compareCommits(parents[0]!, groupSha)).files;
  if (!Array.isArray(built) || built.length >= COMPARE_FILE_LIMIT) return "unknown";

  const inPr = new Set(prFiles.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename])));
  if (built.some((f) => !inPr.has(f.filename))) return "changed";

  const group = new Map(built.map((f) => [f.filename, f]));
  let reads = 0;
  let unknown = false;
  const readBlob = async (path: string): Promise<string | null | undefined> => {
    if (reads >= MAX_BLOB_READS) {
      unknown = true;
      return undefined;
    }
    reads++;
    const b = await blobAt(gh, groupSha, path);
    if (b === undefined) unknown = true;
    return b;
  };
  for (const f of prFiles) {
    if (f.status === "removed") {
      const g = group.get(f.filename);
      if (g) {
        if (g.status !== "removed") return "changed";
        continue;
      }
      const blob = await readBlob(f.filename);
      if (blob !== undefined && blob !== null) return "changed";
      continue;
    }
    if (f.status === "renamed") {
      if (f.previous_filename && f.previous_filename !== f.filename) {
        const prevG = group.get(f.previous_filename);
        if (prevG) {
          if (prevG.status !== "removed") return "changed";
        } else {
          const prevBlob = await readBlob(f.previous_filename);
          if (prevBlob !== undefined && prevBlob !== null) return "changed";
        }
      }
      if (oid.test(f.sha ?? "")) {
        const g = group.get(f.filename);
        if (g && (g.status === "added" || g.status === "renamed")) {
          if (!oid.test(g.sha ?? "")) {
            unknown = true;
          } else if (g.sha !== f.sha) {
            return "changed";
          }
        } else {
          const blob = await readBlob(f.filename);
          if (blob !== undefined && blob !== f.sha) return "changed";
        }
      }
      continue;
    }
    if (f.status === "modified") {
      // When both sides modify `f.filename`, `main` may have changed it too; when the group did NOT modify `f.filename`
      // at all, the group still holds the parent's blob, which is current only if it matches `f.sha`.
      if (!group.has(f.filename) && oid.test(f.sha ?? "")) {
        const blob = await readBlob(f.filename);
        if (blob !== undefined && blob !== f.sha) return "changed";
      }
      continue;
    }
    if (f.status !== "added" || !oid.test(f.sha ?? "")) continue;
    const g = group.get(f.filename);
    if (g) {
      if (g.status === "added" || g.status === "renamed") {
        if (!oid.test(g.sha ?? "")) {
          unknown = true;
        } else if (g.sha !== f.sha) {
          return "changed";
        }
        continue;
      }
      const blob = await readBlob(f.filename);
      if (blob !== undefined && blob !== f.sha) return "changed";
      continue;
    }
    // The group does not change this path, so it has the parent's file there. That is right only when `main`
    // already holds the same file; a missing or different file means the group was built without this one.
    const blob = await readBlob(f.filename);
    if (blob !== undefined && blob !== f.sha) return "changed";
  }
  return unknown ? "unknown" : "current";
}
