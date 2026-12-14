// Repo-wide node index used by link, pin and derivation checks.
import { typeOfId } from "./ids.ts";
import { err, type Issue } from "./issues.ts";
import type { Link, NodeType, PinRef, RecordFile, RepoContent } from "./model.ts";

export interface IndexedNode {
  id: string;
  type: NodeType;
  path: string;
  links: Link[];
  pins: PinRef[];
  data: Record<string, unknown>;
}

export interface RepoIndex {
  nodes: Map<string, IndexedNode>;
  issues: Issue[];
}

/** Every record that is a graph node (01 §11.4), in a stable order. Withdrawals and people are not nodes. */
export function nodeRecords(repo: RepoContent): RecordFile<unknown>[] {
  return [
    ...repo.pins,
    ...repo.tasks,
    ...repo.findings.flatMap((b) => [b.finding, ...b.reviews, ...b.decisions]),
    ...repo.reviews,
    ...repo.decisions,
    ...repo.leads,
    ...repo.graveyard,
    ...repo.nodes,
    ...repo.coverage,
  ] as RecordFile<unknown>[];
}

const EMPTY_ARR: never[] = [];

function asArray<T>(v: unknown): T[] {
  if (!Array.isArray(v) || v.length === 0) return EMPTY_ARR;
  for (let i = 0; i < v.length; i++) {
    const x = v[i];
    if (!x || typeof x !== "object") return v.filter((el) => el && typeof el === "object") as T[];
  }
  return v as T[];
}

/** Index nodes by ID. Reports `id.duplicate` when two files claim one ID (REQ-1101 uniqueness). */
export function indexRepo(repo: RepoContent): RepoIndex {
  const nodes = new Map<string, IndexedNode>();
  const issues: Issue[] = [];
  const visit = (rec: RecordFile<unknown>): void => {
    const data = rec.data as Record<string, unknown>;
    const id = typeof data.id === "string" ? data.id : undefined;
    if (!id) return;
    const type = typeOfId(id) ?? (data.type as NodeType);
    const prior = nodes.get(id);
    if (prior) {
      issues.push(err(rec.path, "id.duplicate", `ID ${id} is already used by ${prior.path}`));
      return;
    }
    nodes.set(id, {
      id,
      type,
      path: rec.path,
      links: asArray<Link>(data.links),
      pins: asArray<PinRef>(data.pins),
      data,
    });
  };
  for (const r of repo.pins) visit(r);
  for (const r of repo.tasks) visit(r);
  for (const b of repo.findings) {
    visit(b.finding);
    for (const r of b.reviews) visit(r);
    for (const r of b.decisions) visit(r);
  }
  for (const r of repo.reviews) visit(r);
  for (const r of repo.decisions) visit(r);
  for (const r of repo.leads) visit(r);
  for (const r of repo.graveyard) visit(r);
  for (const r of repo.nodes) visit(r);
  for (const r of repo.coverage) visit(r);
  return { nodes, issues };
}
