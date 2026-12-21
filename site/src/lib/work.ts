// Small pure helpers for the Findings section (findings, questions, leads, graveyard and node pages).
// Nothing here reads the repo: the pages pass their records in, so these can be unit-tested (site/test/work.test.ts).

/** How many rows each section of /findings/ shows before its "All N ... →" link (owner amendment 6). */
export const SECTION_LIMIT = 10;

/** "2026-12-10T11:00:00Z" -> "2026-12-10". A value that does not start with a date comes back unchanged. */
export function dateOnly(s: string): string {
  const m = /^\d{4}-\d{2}-\d{2}/.exec(s.trim());
  return m ? m[0] : s;
}

/**
 * The newest `limit` items: by date, newest first, then by id, highest first. Dates are ISO strings (a date or a
 * timestamp), so they sort as text; items with no date go last.
 */
export function newest<T>(items: readonly T[], when: (x: T) => string, id: (x: T) => string, limit: number = SECTION_LIMIT): T[] {
  return [...items]
    .sort((a, b) => when(b).localeCompare(when(a)) || id(b).localeCompare(id(a)))
    .slice(0, Math.max(0, limit));
}

export interface FacetCount {
  value: string;
  n: number;
}

/**
 * How many rows carry each value of a facet, in the facet's own order. Values that no row carries are left out, so
 * the filter shows only links that lead somewhere; `keep` names one value to keep even at zero (the facet page the
 * reader is on).
 */
export function facetCounts<T>(values: readonly string[], rows: readonly T[], match: (row: T, value: string) => boolean, keep?: string): FacetCount[] {
  return values.map((value) => ({ value, n: rows.filter((r) => match(r, value)).length })).filter((c) => c.n > 0 || c.value === keep);
}

/** A front-matter key as a label: "source_questions" -> "Source questions", "created_by_pr" -> "Created by PR". */
export function fieldLabel(key: string): string {
  const words = key.replace(/[_-]+/g, " ").trim().replace(/\b(pr|id|url|api|bip)\b/g, (w) => w.toUpperCase());
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}

/**
 * Where a long generated identifier may break: once, after its "-auto-" prefix
 * ("LEAD-auto-FND-000001-1" -> ["LEAD-auto-", "FND-000001-1"]). Every other identifier stays whole.
 */
export function idParts(id: string): string[] {
  const m = /^([A-Z]+-auto-)(.+)$/.exec(id);
  return m ? [m[1]!, m[2]!] : [id];
}

/** A captured question: a QST- graph node. */
export function isQuestion(n: { id: string; type: string }): boolean {
  return n.type === "question" || n.id.startsWith("QST-");
}

/** A captured question is open while nobody has answered it: answer_state is "unanswered" or not set. */
export function isOpenQuestion(data: Record<string, unknown>): boolean {
  const s = data.answer_state;
  return s === undefined || s === null || s === "" || s === "unanswered";
}

// A shorter run or a run with text after it is content inside an open fence.
function nextFence(open: string | null, line: string): string | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
  if (!match) return open;
  const marker = match[1]!;
  const rest = match[2]!;
  if (open !== null) return marker.startsWith(open) && /^[ \t]*$/.test(rest) ? null : open;
  // A backtick fence cannot have backticks in its info string.
  return marker[0] === "`" && rest.includes("`") ? null : marker;
}

const ATX = /^( {0,3})(#{1,6})(?=[ \t]|$)/;
const plainHeading = (line: string) => line.replace(ATX, "").replace(/[ \t]+#+[ \t]*$/, "").replace(/[*_`]/g, "").trim().toLowerCase();

/**
 * Contributor Markdown that is shown under one of the page's own headings. Its headings are moved down so the
 * highest one lands on level `top` ("# A" becomes "### A" for top = 3; never past h6), which keeps one h1 per page
 * and a sound outline. A first heading that only repeats `title` is dropped. Fenced code is left alone; headings
 * already at or below `top` stay where they are.
 */
export function fitHeadings(md: string, top: number, title?: string): string {
  if (!md.includes("#")) return md;
  const lines = md.split("\n");
  // Drop a leading heading that repeats the page title.
  const first = lines.findIndex((l) => l.trim() !== "");
  if (title && first >= 0 && ATX.test(lines[first]!) && plainHeading(lines[first]!) === title.replace(/[*_`]/g, "").trim().toLowerCase()) lines.splice(first, 1);
  let fence: string | null = null;
  let min = 7;
  const headings: number[] = [];
  lines.forEach((l, i) => {
    fence = nextFence(fence, l);
    if (fence !== null) return;
    const h = ATX.exec(l);
    if (h) {
      headings.push(i);
      min = Math.min(min, h[2]!.length);
    }
  });
  const shift = Math.max(0, top - min);
  if (shift === 0) return lines.join("\n");
  for (const i of headings) lines[i] = lines[i]!.replace(ATX, (_m, pad: string, hashes: string) => pad + "#".repeat(Math.min(6, hashes.length + shift)));
  return lines.join("\n");
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
/** True for a date ("2026-12-01") or an ISO timestamp, the two forms records use. */
export function isTimestamp(v: unknown): v is string {
  return typeof v === "string" && TIMESTAMP.test(v.trim());
}
