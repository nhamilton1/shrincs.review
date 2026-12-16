// Exact duplicate-question identity for dispatch: the same question text, baseline and target set within one kind.
// Record prose and title similarity are never consulted here; explicit task/lease provenance is handled separately.
// The key preserves operators, punctuation and letter case, folding only leading question labels and whitespace.
import { followUpPolicy, tokens, type Policy } from "@shrincs/checker";

export interface IndexedQuestion<T = undefined> {
  id: string;
  title: string;
  meta: T;
}

/** Exact question scope: baseline and target set; both must match for a duplicate (kind is scoped by the caller map). */
export interface QuestionScope {
  baseline: string;
  targets: readonly string[];
}

/** Parse a task row's JSON `targets` field or a record's target array into a clean string list. */
export function parseQuestionTargets(raw: unknown): string[] {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      value = [];
    }
  }
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
}

/** Build the exact scope of a task row or repo task front matter, preserving baseline and target IDs verbatim. */
export function questionScopeOf(row: { baseline: unknown; targets: unknown }): QuestionScope {
  return {
    baseline: typeof row.baseline === "string" ? row.baseline : "",
    targets: parseQuestionTargets(row.targets),
  };
}

/** Canonical scope key: baseline is exact and targets compare as an order-insensitive set. */
export function questionScopeKey(scope: QuestionScope): string {
  const targets = [...new Set(scope.targets)].sort();
  return JSON.stringify([scope.baseline, targets]);
}

/**
 * Exact question text key: trims and collapses whitespace and removes a leading "Question:" / "Ask:" / "Q:" label.
 * Operators, punctuation and letter case are preserved verbatim so opposite conditions and code symbols never collide.
 */
export function questionTextKey(text: string): string {
  return text
    .trim()
    .replace(/^(?:(?:question|ask|q)\s*:\s*)+/i, "")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Index of task questions keyed by kind (caller scopes by map), baseline, target set and exact question text.
 * Matching requires every part to be equal; there is no token-similarity fallback and no record title indexing.
 */
export class QuestionMatchIndex<T = undefined> {
  private readonly pol: ReturnType<typeof followUpPolicy>;
  private readonly byKey = new Map<string, IndexedQuestion<T>[]>();
  private readonly entries: IndexedQuestion<T>[] = [];

  constructor(policy: Policy) {
    this.pol = followUpPolicy(policy);
  }

  get minTokens(): number {
    return this.pol.min_tokens;
  }

  get size(): number {
    return this.entries.length;
  }

  /** Add the candidate question texts for one task under its exact scope, baseline and target set. */
  add(id: string, texts: readonly string[], scope: QuestionScope, meta?: T): boolean {
    const scopeKey = questionScopeKey(scope);
    let added = false;
    for (const title of texts) {
      const textKey = questionTextKey(title);
      if (!textKey || tokens(textKey).size < this.pol.min_tokens) continue;
      const key = `${scopeKey}\u0000${textKey}`;
      let list = this.byKey.get(key);
      if (!list) {
        list = [];
        this.byKey.set(key, list);
      }
      const entry: IndexedQuestion<T> = { id, title, meta: meta as T };
      list.push(entry);
      this.entries.push(entry);
      added = true;
    }
    return added;
  }

  /** Return the first indexed task with the identical exact question, scope, baseline and target set. */
  matchQuestion(
    texts: readonly string[],
    scope: QuestionScope,
    excludeId?: string,
  ): IndexedQuestion<T> | null {
    const scopeKey = questionScopeKey(scope);
    const seen = new Set<string>();
    for (const title of texts) {
      const textKey = questionTextKey(title);
      if (!textKey || seen.has(textKey) || tokens(textKey).size < this.pol.min_tokens) continue;
      seen.add(textKey);
      for (const entry of this.byKey.get(`${scopeKey}\u0000${textKey}`) ?? []) {
        if (entry.id !== excludeId) return entry;
      }
    }
    return null;
  }
}
