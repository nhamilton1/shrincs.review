// Pin citation checks (02 §7.1, §7.4; REQ-1104).
import type { RepoIndex } from "./graph.ts";
import { PIN_ID } from "./ids.ts";
import { err, flag, type Issue } from "./issues.ts";
import type { PinFrontMatter, PinRef, RepoContent } from "./model.ts";
import supplementary from "./pin-citations.json" with { type: "json" };

interface SupplementaryCitation {
  key: string;
  repo: string;
  commit: string;
  path: string;
  blob: string;
}

const SUPPLEMENTARY_CITATIONS: readonly SupplementaryCitation[] = supplementary;

/**
 * Verified blobs omitted from a pin's own maps (issues #40686, #54672, #54673, #39365), matched by exact pin
 * identity and path. May fill an omitted path or replace only a directory-level `unverified` entry; never replaces
 * an explicit listed path or changes whether a pin is treated as a whole-tree reference.
 */
function supplementaryBlob(pin: PinFrontMatter, path: string): string | undefined {
  return SUPPLEMENTARY_CITATIONS.find(
    (entry) => entry.key === pin.key && entry.repo === pin.repo && entry.commit === pin.commit && entry.path === path,
  )?.blob;
}

export interface IndexedPin {
  data: PinFrontMatter;
  paths: Record<string, string>;
  /** Verified path blobs from another baseline's pin of the exact same `(key, repo, commit)` (issue #28806). */
  sameCommitPaths: Record<string, string>;
  hasPaths: boolean;
  dirKeys: string[];
}

export function buildPinMap(pinList: readonly PinFrontMatter[]): Map<string, IndexedPin> {
  const pins = new Map<string, IndexedPin>();
  const byRepoCommit = new Map<string, Record<string, string>>();
  for (const data of pinList) {
    if (typeof data.key !== "string" || typeof data.repo !== "string" || typeof data.commit !== "string") continue;
    const paths = data.paths && typeof data.paths === "object" ? data.paths : {};
    const ck = `${data.key}\0${data.repo}\0${data.commit}`;
    const merged = byRepoCommit.get(ck) ?? Object.create(null) as Record<string, string>;
    for (const [p, blob] of Object.entries(paths)) {
      if (typeof blob === "string" && (merged[p] === undefined || merged[p] === "unverified")) merged[p] = blob;
    }
    byRepoCommit.set(ck, merged);
  }
  for (const data of pinList) {
    const paths = data.paths && typeof data.paths === "object" ? data.paths : {};
    const keys = Object.keys(paths);
    const ck = typeof data.key === "string" && typeof data.repo === "string" && typeof data.commit === "string"
      ? `${data.key}\0${data.repo}\0${data.commit}`
      : "";
    const sameCommitPaths = (ck ? byRepoCommit.get(ck) : undefined) ?? {};
    pins.set(data.id, {
      data,
      paths,
      sameCommitPaths,
      hasPaths: keys.length > 0 || Object.keys(sameCommitPaths).length > 0,
      dirKeys: keys.filter((k) => k.endsWith("/")),
    });
  }
  return pins;
}

/** Check one node's `pins[]` citations against the pre-indexed baseline pin map. */
export function checkNodePinCitations(path: string, baseline: string | undefined, refs: readonly PinRef[], pins: ReadonlyMap<string, IndexedPin>): Issue[] {
  if (refs.length === 0) return [];
  const issues: Issue[] = [];
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i]!;
    const where = `pins[${i}] (${String(ref.pin)})`;
    if (typeof ref.pin !== "string") continue; // schema reports it
    const m = PIN_ID.exec(ref.pin);
    const entry = pins.get(ref.pin);
    if (!entry) {
      issues.push(err(path, "pin.unknown", `${where}: no such pin file in baseline/`));
      continue;
    }
    const { data: pin, paths, sameCommitPaths, hasPaths, dirKeys } = entry;
    if (m && m[1] !== "EXT" && baseline && m[1] !== baseline) {
      issues.push(err(path, "pin.baseline-mismatch", `${where}: pin belongs to ${m[1]}, but the node's baseline is ${baseline} (02 §7.4)`));
    }
    if (typeof ref.path === "string") {
      let recorded = hasPaths && Object.hasOwn(paths, ref.path) ? paths[ref.path] : undefined;
      let directoryUnverified = false;
      // Directory entries (`dir/`, value `unverified`) cover every path below them.
      if (hasPaths && recorded === undefined && dirKeys.length > 0) {
        const dir = dirKeys.find((k) => ref.path.startsWith(k));
        if (dir !== undefined && Object.hasOwn(paths, dir)) {
          recorded = paths[dir];
          directoryUnverified = true;
        }
      }
      if (hasPaths && recorded === undefined && Object.hasOwn(sameCommitPaths, ref.path)) {
        recorded = sameCommitPaths[ref.path];
      }
      if (recorded === undefined) {
        recorded = supplementaryBlob(pin, ref.path);
      } else if (directoryUnverified && recorded === "unverified") {
        const verified = supplementaryBlob(pin, ref.path);
        if (verified !== undefined) recorded = verified;
      }
      if (recorded === undefined) {
        if (hasPaths) {
          issues.push(err(path, "pin.path-unknown", `${where}: path ${ref.path} is not listed in ${ref.pin}`));
        } else if (ref.blob !== undefined) {
          issues.push(err(path, "pin.path-unknown", `${where}: ${ref.pin} lists no paths, so blob ${ref.blob} cannot be verified`));
        }
      } else if (recorded === "unverified") {
        if (ref.blob !== undefined) issues.push(flag(path, "pin.blob-unverified", `${where}: ${ref.pin} records no verified blob for ${ref.path}, so blob ${ref.blob} cannot be checked`));
      } else if (ref.blob !== undefined && ref.blob !== recorded) {
        issues.push(err(path, "pin.blob-mismatch", `${where}: blob ${ref.blob} does not match ${recorded} recorded in ${ref.pin} (02 §7.4)`));
      }
    }
    if (typeof ref.permalink === "string") {
      let url: URL | null = null;
      try {
        url = new URL(ref.permalink);
      } catch {
        url = null;
      }
      const rawPath = ref.permalink.split(/[?#]/, 1)[0]?.replace(/^https?:\/\/[^/]*/i, "") ?? "";
      const hasDotDot = (segs: readonly string[]) =>
        segs.some((seg) => {
          if (seg === "..") return true;
          try {
            return decodeURIComponent(seg) === "..";
          } catch {
            return false;
          }
        });
      if (!url || url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" || url.username || url.password || url.port) {
        issues.push(err(path, "pin.permalink-url", `${where}: permalink must be a plain https://github.com/ URL`));
      } else if (hasDotDot(rawPath.split("/")) || hasDotDot(url.pathname.split("/"))) {
        issues.push(err(path, "pin.permalink-traversal", `${where}: permalink must not contain '..' path segments`));
      } else {
        const segs = url.pathname.split("/").slice(1);
        const owner = segs[0] ?? "";
        const repoName = segs[1] ?? "";
        const kind = segs[2] ?? "";
        const commitSeg = segs[3] ?? "";
        if (kind === "blob" || kind === "tree" || kind === "raw") {
          if (typeof pin.commit === "string" && commitSeg !== pin.commit) {
            issues.push(err(path, "pin.permalink-commit", `${where}: permalink must be pinned to commit ${pin.commit}`));
          }
          if (typeof pin.repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(pin.repo)) {
            if (`${owner}/${repoName}`.toLowerCase() !== pin.repo.toLowerCase()) {
              issues.push(flag(path, "pin.permalink-repo", `${where}: permalink repository ${owner}/${repoName} does not match ${pin.repo} recorded in ${ref.pin}`));
            }
          }
        }
      }
    }
  }
  return issues;
}

/**
 * Every `pins[]` entry must name a pin in the node's own baseline, a path the pin file lists,
 * and (when given) the blob the pin file records for that path. Permalinks must use the pin's commit.
 */
export function checkPinCitations(repo: RepoContent, index: RepoIndex, onlyPaths?: ReadonlySet<string>): Issue[] {
  const issues: Issue[] = [];
  const pins = buildPinMap(repo.pins.map((p) => p.data));
  for (const n of index.nodes.values()) {
    if (n.type === "baseline-pin") continue;
    if (onlyPaths && !onlyPaths.has(n.path)) continue;
    const baseline = typeof n.data.baseline === "string" ? n.data.baseline : undefined;
    issues.push(...checkNodePinCitations(n.path, baseline, n.pins, pins));
  }
  return issues;
}

/** `baseline/CURRENT` must name a baseline that has pin files (REQ-1104), once any pins exist. */
export function checkBaselineCurrent(repo: RepoContent): Issue[] {
  if (!/^R\d+$/.test(repo.baselineCurrent)) return [err("baseline/CURRENT", "baseline.current", `"${repo.baselineCurrent}" is not a baseline ID`)];
  if (repo.pins.length === 0) return [];
  if (!repo.pins.some((p) => p.data.baseline === repo.baselineCurrent)) {
    return [err("baseline/CURRENT", "baseline.current", `baseline ${repo.baselineCurrent} has no pin files`)];
  }
  return [];
}
