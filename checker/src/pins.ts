// Pin citation checks (02 §7.1, §7.4; REQ-1104).
import type { RepoIndex } from "./graph.ts";
import { PIN_ID } from "./ids.ts";
import { err, flag, type Issue } from "./issues.ts";
import type { PinFrontMatter, PinRef, RepoContent } from "./model.ts";

export interface IndexedPin {
  data: PinFrontMatter;
  paths: Record<string, string>;
  hasPaths: boolean;
  dirKeys: string[];
}

export function buildPinMap(pinList: readonly PinFrontMatter[]): Map<string, IndexedPin> {
  const pins = new Map<string, IndexedPin>();
  for (const data of pinList) {
    const paths = data.paths && typeof data.paths === "object" ? data.paths : {};
    const keys = Object.keys(paths);
    pins.set(data.id, { data, paths, hasPaths: keys.length > 0, dirKeys: keys.filter((k) => k.endsWith("/")) });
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
    const { data: pin, paths, hasPaths, dirKeys } = entry;
    if (m && baseline && m[1] !== baseline) {
      issues.push(err(path, "pin.baseline-mismatch", `${where}: pin belongs to ${m[1]}, but the node's baseline is ${baseline} (02 §7.4)`));
    }
    if (typeof ref.path === "string" && hasPaths) {
      let recorded = Object.hasOwn(paths, ref.path) ? paths[ref.path] : undefined;
      // Directory entries (`dir/`, value `unverified`) cover every path below them.
      if (recorded === undefined && dirKeys.length > 0) {
        const dir = dirKeys.find((k) => ref.path.startsWith(k));
        if (dir !== undefined && Object.hasOwn(paths, dir)) recorded = paths[dir];
      }
      if (recorded === undefined) {
        issues.push(err(path, "pin.path-unknown", `${where}: path ${ref.path} is not listed in ${ref.pin}`));
      } else if (recorded === "unverified") {
        if (ref.blob !== undefined) issues.push(flag(path, "pin.blob-unverified", `${where}: ${ref.pin} records no verified blob for ${ref.path}, so blob ${ref.blob} cannot be checked`));
      } else if (ref.blob !== undefined && ref.blob !== recorded) {
        issues.push(err(path, "pin.blob-mismatch", `${where}: blob ${ref.blob} does not match ${recorded} recorded in ${ref.pin} (02 §7.4)`));
      }
    } else if (ref.blob !== undefined && typeof ref.path === "string") {
      issues.push(err(path, "pin.path-unknown", `${where}: ${ref.pin} lists no paths, so blob ${ref.blob} cannot be verified`));
    }
    if (typeof ref.permalink === "string" && /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:blob|tree)\//.test(ref.permalink)) {
      if (typeof pin.commit === "string" && !ref.permalink.includes(`/${pin.commit}/`)) {
        issues.push(err(path, "pin.permalink-commit", `${where}: permalink must be pinned to commit ${pin.commit}`));
      }
    }
  }
  return issues;
}

/**
 * Every `pins[]` entry must name a pin in the node's own baseline, a path the pin file lists,
 * and (when given) the blob the pin file records for that path. Permalinks must use the pin's commit.
 */
export function checkPinCitations(repo: RepoContent, index: RepoIndex): Issue[] {
  const issues: Issue[] = [];
  const pins = buildPinMap(repo.pins.map((p) => p.data));
  for (const n of index.nodes.values()) {
    if (n.type === "baseline-pin") continue;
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
