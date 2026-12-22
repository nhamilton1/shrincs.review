// Reviews must acknowledge implementer context (ADR 0025). Implementer context lives in the Task API, not the repo,
// so the index of context entries is an input: `GET /api/v1/implementer/context-index`, passed to
// `validate --implementer-context=<file>`. Without it only the shape of `implementer_context:` is checked.
// Reviewers may disagree with the context; they may not ignore it.
import { err, type Issue } from "./issues.ts";
import type { RecordFile, RepoContent, ReviewFrontMatter } from "./model.ts";

export interface ImplementerContextRef {
  id: string;
  at: string;
  superseded_by: string | null;
}
/** Subject ID (FND-/REV-/node ID) → its implementer context entries (every version). */
export type ImplementerContextIndex = Record<string, ImplementerContextRef[]>;

/** Context entries current on `day` (YYYY-MM-DD): created on or before it and not superseded by then. */
export function currentContext(refs: ImplementerContextRef[], day: string): ImplementerContextRef[] {
  const byId = new Map(refs.map((r) => [r.id, r]));
  return refs.filter((r) => {
    if (r.at.slice(0, 10) > day) return false;
    const next = r.superseded_by ? byId.get(r.superseded_by) : undefined;
    return !(next && next.at.slice(0, 10) <= day);
  });
}

function reviewsOf(repo: RepoContent): RecordFile<ReviewFrontMatter>[] {
  return [...repo.reviews, ...repo.findings.flatMap((b) => b.reviews)];
}

/** Rule `review.implementer-context`. */
export function checkImplementerContext(
  repo: RepoContent,
  index?: ImplementerContextIndex,
  onlyPaths?: ReadonlySet<string>,
): Issue[] {
  if (!index) return [];
  const out: Issue[] = [];
  for (const r of reviewsOf(repo)) {
    if (onlyPaths && !onlyPaths.has(r.path)) continue;
    const d = r.data;
    // A malformed field (e.g. a string) is the schema rule's to report; it must not crash validate (issue 1181).
    const entries: unknown[] = Array.isArray(d.implementer_context) ? d.implementer_context : [];
    const listed = new Set(entries.flatMap((a) => (a !== null && typeof a === "object" && typeof (a as { id?: unknown }).id === "string" ? [(a as { id: string }).id] : [])));
    const subject = String(d.subject ?? "").split("#")[0] as string;
    const known = new Set((index[subject] ?? []).map((x) => x.id));
    for (const id of listed) {
      if (!known.has(id)) out.push(err(r.path, "review.implementer-context", `implementer_context: ${id} is not implementer context on ${subject}`));
    }
    const day = String(d.created ?? "9999-12-31");
    for (const c of currentContext(index[subject] ?? [], day)) {
      if (!listed.has(c.id)) {
        out.push(err(r.path, "review.implementer-context", `${subject} has implementer context ${c.id}; acknowledge it under implementer_context: with response agree | disagree | partly and a note (ADR 0025)`));
      }
    }
  }
  return out;
}
