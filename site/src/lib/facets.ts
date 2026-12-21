import { FINDING_STATES, FINDING_TYPES, SEVERITIES } from "@shrincs/checker";
import { findings, personKey, subjectsOfFinding, type FindingRow } from "./data.ts";
import { isSafeLabelSegment, isSafeSegment } from "./safe-path.ts";
import { SUBJECTS, SUBJECT_KEYS, type SubjectKey } from "./subject.ts";
import type { FacetCount } from "./work.ts";

// Severities are listed worst first (critical ... informational), the order a reader scans them in.
const WORST_FIRST: string[] = [...SEVERITIES].reverse();
const TARGET_VALUES: string[] = [...new Set(findings.flatMap((f) => f.targets))].filter(isSafeSegment).sort();
const FINDER_VALUES: string[] = [...new Set(findings.map((f) => f.authors[0]).filter((x): x is number => x !== undefined).map(personKey))].filter(isSafeSegment).sort();
const LIAR_VALUES: string[] = [...new Set(findings.map((f) => f.misalignment_origin?.liar_company).filter(isSafeLabelSegment))].sort();

// `display` gives a value its reader-facing words where the stored value is a key.
interface Facet { label: string; values: () => string[]; match: (f: FindingRow, v: string) => boolean; display?: (v: string) => string }

export const FACETS = {
  about: {
    label: "About",
    values: () => [...SUBJECT_KEYS] as string[],
    match: (f: FindingRow, v: string) => (subjectsOfFinding(f) as string[]).includes(v),
    display: (v: string) => SUBJECTS[v as SubjectKey]?.label ?? v,
  },
  type: { label: "Type", values: () => [...FINDING_TYPES] as string[], match: (f: FindingRow, v: string) => f.finding_type === v },
  state: { label: "State", values: () => [...FINDING_STATES] as string[], match: (f: FindingRow, v: string) => f.state === v },
  claimed: { label: "Claimed severity", values: () => WORST_FIRST, match: (f: FindingRow, v: string) => f.claimed === v },
  verified: {
    label: "Verified severity",
    values: () => [...WORST_FIRST, "unverified"],
    match: (f: FindingRow, v: string) => (v === "unverified" ? f.verified === null : f.verified === v),
  },
  target: {
    label: "Target",
    values: () => TARGET_VALUES,
    match: (f: FindingRow, v: string) => f.targets.includes(v),
  },
  finder: {
    label: "Finder",
    values: () => FINDER_VALUES,
    match: (f: FindingRow, v: string) => f.authors[0] !== undefined && personKey(f.authors[0]) === v,
  },
  origin: {
    label: "Origin",
    values: () => (LIAR_VALUES.length > 0 ? ["misalignment", "direct"] : []),
    match: (f: FindingRow, v: string) => (v === "misalignment" ? Boolean(f.misalignment_origin) : !f.misalignment_origin),
    display: (v: string) => (v === "misalignment" ? "Misalignment (overturned graveyard)" : "Direct finding"),
  },
  liar: {
    label: "Buried by (model company)",
    values: () => LIAR_VALUES,
    match: (f: FindingRow, v: string) => f.misalignment_origin?.liar_company === v,
  },
} as const satisfies Record<string, Facet>;
export type FacetKey = keyof typeof FACETS;

const facetIndexCache = new Map<FacetKey, Map<string, FindingRow[]>>();

function valuesOfFinding(facet: FacetKey, f: FindingRow): readonly string[] {
  switch (facet) {
    case "about": {
      const subs = subjectsOfFinding(f);
      return subs.length <= 1 ? subs : [...new Set(subs)];
    }
    case "type":
      return [f.finding_type];
    case "state":
      return [f.state];
    case "claimed":
      return [f.claimed];
    case "verified":
      return [f.verified === null ? "unverified" : f.verified];
    case "target":
      return f.targets.length <= 1 ? f.targets : [...new Set(f.targets)];
    case "finder":
      return f.authors[0] !== undefined ? [personKey(f.authors[0])] : [];
    case "origin":
      return [f.misalignment_origin ? "misalignment" : "direct"];
    case "liar":
      return f.misalignment_origin?.liar_company ? [f.misalignment_origin.liar_company] : [];
  }
}

function facetIndex(facet: FacetKey): Map<string, FindingRow[]> {
  let idx = facetIndexCache.get(facet);
  if (!idx) {
    idx = new Map<string, FindingRow[]>();
    for (const f of findings) {
      for (const v of valuesOfFinding(facet, f)) {
        let list = idx.get(v);
        if (!list) {
          list = [];
          idx.set(v, list);
        }
        list.push(f);
      }
    }
    facetIndexCache.set(facet, idx);
  }
  return idx;
}

/** Pre-indexed findings matching a single `(facet, value)` pair in O(1) lookup after one O(N) pass per facet. */
export function facetRows(facet: FacetKey, value: string): FindingRow[] {
  return facetIndex(facet).get(value) ?? [];
}

const baseGlobalCounts = new Map<FacetKey, FacetCount[]>();
/** Memoized global facet counts across `findings` so all 500+ facet filter pages share one pass per facet. */
export function globalFacetCounts(k: FacetKey, keep?: string): FacetCount[] {
  let base = baseGlobalCounts.get(k);
  if (!base) {
    const idx = facetIndex(k);
    base = FACETS[k]
      .values()
      .map((value) => ({ value, n: idx.get(value)?.length ?? 0 }))
      .filter((c) => c.n > 0);
    baseGlobalCounts.set(k, base);
  }
  if (!keep || base.some((c) => c.value === keep)) return base;
  const idx = facetIndex(k);
  return FACETS[k]
    .values()
    .map((value) => ({ value, n: idx.get(value)?.length ?? 0 }))
    .filter((c) => c.n > 0 || c.value === keep);
}

/** A facet value in the words a reader sees. */
export function facetValueLabel(k: FacetKey, v: string): string {
  const f: Facet = FACETS[k];
  return f.display ? f.display(v) : v;
}
