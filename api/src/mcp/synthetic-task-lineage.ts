import { syntheticTaskLineageTree, type LineageTreeNode, type LiveRecordFact } from "@shrincs/checker";
import type { Ctx } from "../context.ts";
import { taskPublic, taskRow } from "../tasks.ts";
import type { Corpus } from "./corpus.ts";

export interface SyntheticTaskLineageResult {
  root: LiveRecordFact;
  ancestors: LineageTreeNode[];
  descendants: LineageTreeNode[];
  matching_topics: string[];
}

/**
 * Resolve a DB-backed synthetic TASK-* ID (such as a follow-up lead task) to its indexed parent lineage.
 * Reads only the public task projection: raw title, scope, deliverable and author IDs never reach the result.
 */
export function syntheticTaskLineage(
  ctx: Ctx,
  corpus: Corpus,
  taskId: string,
  maxDepth: number,
): SyntheticTaskLineageResult | null {
  const row = taskRow(ctx, taskId);
  if (!row) return null;
  const task = taskPublic(ctx, row);
  if (!task.synthetic) return null;
  return syntheticTaskLineageTree(corpus.atlas, {
    id: task.id,
    kind: task.kind,
    title: task.title,
    state: task.state,
    subject: task.subject,
    targets: task.targets,
  }, maxDepth);
}
