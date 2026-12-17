/**
 * Pure publish-time mirror link helpers.
 *
 * Builds the fail-closed tree index used while publishing proposals/decisions/dossiers and strips unavailable
 * mirror links from rendered bodies instead of dropping whole proposals. Also plans repair of already-published
 * mirror item bodies whose links no longer resolve.
 */
import {
  extractMirrorLinks,
  omitUnavailableMirrorLinks,
  validateMirrorLinks,
  type BrokenMirrorLink,
  type MirrorLinkTargetExists,
} from "../../../checker/src/mirror-docs.ts";

/** Files always written to the `review-dossier` branch by the proposal pipeline. */
export const REVIEW_DOSSIER_FILES = [
  "review/README.md",
  "review/decisions.md",
  "review/screening.tsv",
  "review/validation.md",
] as const;

export interface PublishProposalTree {
  branch: string;
  /** Full file listing of the proposal branch (main files plus the applied diff). */
  files: readonly string[] | null | undefined;
  /** True when the proposal was skipped after verification and its branch will not be pushed. */
  skipped?: boolean;
}

export interface PublishLinkTreeInput {
  mainFiles: readonly string[] | null | undefined;
  /** Set to the dossier files when the dossier branch will be published, or null/undefined when it will not. */
  dossierFiles?: readonly string[] | null | undefined;
  /** Pinned evidence bundle commit and its file listing, if published. */
  evidence?: { ref: string; files: readonly string[] } | null;
  proposals?: readonly PublishProposalTree[];
  extraTrees?: ReadonlyMap<string, readonly string[]> | Readonly<Record<string, readonly string[]>>;
}

/**
 * Build the per-ref file index available to the link-target validator at publish time.
 * Skipped proposals are intentionally absent so links to a branch that is never pushed fail closed.
 * The `review-dossier` tree is included whenever the same run publishes that branch.
 */
export function buildPublishLinkTrees(input: PublishLinkTreeInput): Map<string, readonly string[]> {
  const trees = new Map<string, readonly string[]>();
  const mainFiles = Array.isArray(input.mainFiles) ? input.mainFiles : null;
  if (mainFiles) trees.set("main", [...mainFiles]);

  const baseFiles = mainFiles ?? [];
  if (Array.isArray(input.dossierFiles)) {
    trees.set("review-dossier", [...new Set([...baseFiles, ...input.dossierFiles])]);
  }

  if (input.evidence) {
    const evidenceFiles = [...new Set([...baseFiles, ...input.evidence.files])];
    trees.set(input.evidence.ref, evidenceFiles);
    trees.set("review-evidence", evidenceFiles);
  }

  for (const proposal of input.proposals ?? []) {
    if (proposal.skipped) continue;
    if (!Array.isArray(proposal.files)) continue;
    trees.set(proposal.branch, [...proposal.files]);
  }

  if (input.extraTrees) {
    const entries =
      input.extraTrees instanceof Map ? [...input.extraTrees.entries()] : Object.entries(input.extraTrees);
    for (const [ref, files] of entries) trees.set(ref, [...files]);
  }

  return trees;
}

export interface PreparedPublishedBody {
  body: string;
  omitted: BrokenMirrorLink[];
  brokenBefore: BrokenMirrorLink[];
  /** False if a broken mirror link survived omission (caller must fail closed rather than publish). */
  ok: boolean;
}

/** Validate a rendered body and omit unavailable mirror links, keeping the remaining text intact. */
export function preparePublishedBody(
  md: string,
  opts: { mirrorRepo: string; targetExists?: MirrorLinkTargetExists },
): PreparedPublishedBody {
  const before = validateMirrorLinks(md, opts);
  if (before.broken.length === 0) {
    return { body: md, omitted: [], brokenBefore: [], ok: true };
  }
  const cleaned = omitUnavailableMirrorLinks(md, opts);
  const after = validateMirrorLinks(cleaned.text, opts);
  return {
    body: cleaned.text,
    omitted: cleaned.omitted,
    brokenBefore: before.broken,
    ok: after.ok,
  };
}

export interface RemediableMirrorItem {
  number: number;
  isPr?: boolean;
  body: string;
}

export interface ExistingBodyRemediation {
  number: number;
  isPr: boolean;
  body: string;
  omitted: BrokenMirrorLink[];
}

/**
 * Plan body updates for already-published mirror items (e.g. PRs 42-53) whose links no longer resolve.
 * Only items with at least one omitted broken link are returned, and only when the cleaned body validates.
 */
export function planExistingBodyRemediation(
  items: readonly RemediableMirrorItem[],
  opts: { mirrorRepo: string; targetExists?: MirrorLinkTargetExists },
): ExistingBodyRemediation[] {
  const out: ExistingBodyRemediation[] = [];
  for (const item of items) {
    if (!item.body) continue;
    const prepared = preparePublishedBody(item.body, opts);
    if (!prepared.ok || prepared.omitted.length === 0) continue;
    if (prepared.body === item.body) continue;
    out.push({
      number: item.number,
      isPr: Boolean(item.isPr),
      body: prepared.body,
      omitted: prepared.omitted,
    });
  }
  return out;
}

/** Collect distinct refs referenced by mirror links in the given markdown bodies. */
export function collectMirrorLinkRefs(bodies: readonly string[], mirrorRepo: string): string[] {
  const refs = new Set<string>();
  for (const body of bodies) {
    for (const link of extractMirrorLinks(body, mirrorRepo)) refs.add(link.ref);
  }
  return [...refs];
}
