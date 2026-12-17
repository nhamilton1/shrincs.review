// ID formats (01 §3, REQ-1101).
import { NODE_TYPES, type NodeType } from "./model.ts";

/** Sequential IDs issued by the task API: 6+ digits, zero padded. */
export const SEQ_ID = /^(TASK|LSE|FND|REV|DEC|LEAD|GRV|PRF|TVS|ADP|QST)-\d{6,}$/;
/** Curated structural nodes with deterministic kebab-case slugs. */
export const SLUG_ID = /^[A-Z]+-[a-z0-9-]+$/;
/** Pin keys follow docs/02 §2.1–2.2 and may contain uppercase (`famB-spec`); the slug regex does not apply (lead decision). */
export const PIN_KEY_SRC = "[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*";
export const PIN_ID = new RegExp(`^PIN-(R\\d+|EXT)-(${PIN_KEY_SRC})$`);
/** Baseline pin filenames (`PIN-R<n>-<key>.md` or additive external pins `PIN-EXT-<key>.md`). */
export const PIN_FILE = /^PIN-(?:R\d+|EXT)-.+\.md$/;
/** Extract the key suffix of any pin ID (`PIN-R4-net-wallet` -> `net-wallet`, `PIN-EXT-foo` -> `foo`). */
export function pinKeyOf(pinId: string): string {
  return pinId.replace(/^PIN-(?:R\d+|EXT)-/, "");
}
/** True when a pin ID belongs to the additive external-target lane (`baseline/external/PIN-EXT-*.md`). */
export function isExternalPinId(pinId: string): boolean {
  return /^PIN-EXT-/.test(pinId);
}
/** Parameterized campaign slugs (`campaigns/<slug>/campaign.yaml`). */
export const CAMPAIGN_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Explainer modules are `EXP-<nn or nnn>-<slug>` (01 §3); two digits are historical, reservations use three. */
export const EXP_ID = /^EXP-\d{2,3}-[a-z0-9-]+$/;
/** Coverage notes are `COV-<lease>`; the lease may be written with or without its `LSE-` prefix (ADR-1001). */
export const COV_ID = /^COV-(?:LSE-)?\d{6,}$/;
/** Knowledge-web Map digest cards (`DIG-000001` or `DIG-core-protocol-0001`). */
export const DIG_ID = /^DIG-(?:\d{6,}|[a-z0-9][a-z0-9-]*)$/;
/** Knowledge-web Reduce topic syntheses (`TOP-<stratum>-<slug>`). */
export const TOP_ID = /^TOP-[a-z0-9][a-z0-9-]*$/;
/** Implementer symposium synthesis dossiers (`DOS-IMN-000001` or `DOS-000001`). */
export const DOS_ID = /^DOS-(?:IMN-\d{6,}|\d{6,})$/;
export const PERSON_ID = /^u\d+$/;
export const HEX_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function seqId(prefix: string): RegExp {
  return new RegExp(`^${prefix}-\\d{6,}$`);
}

const PREFIX_TO_TYPE = new Map<string, NodeType>(
  Object.entries(NODE_TYPES).map(([type, prefix]) => [prefix.slice(0, -1), type as NodeType]),
);

/** The node type an ID denotes, or undefined when the prefix is unknown. Does not check the full format. */
export function typeOfId(id: string): NodeType | undefined {
  const dash = id.indexOf("-");
  if (dash <= 0) return undefined;
  return PREFIX_TO_TYPE.get(id.slice(0, dash));
}

/** Full format check for a node ID, optionally of a given type. */
export function isValidId(id: string, type?: NodeType): boolean {
  const t = typeOfId(id);
  if (!t || (type && t !== type)) return false;
  switch (t) {
    case "baseline-pin":
      return PIN_ID.test(id);
    case "explainer":
      return EXP_ID.test(id);
    case "coverage":
      return COV_ID.test(id);
    case "web-digest":
      return DIG_ID.test(id);
    case "web-topic":
      return TOP_ID.test(id);
    case "implementer-dossier":
      return DOS_ID.test(id);
    case "spec-section":
    case "code-location":
    case "concept":
    case "implementation":
      return SLUG_ID.test(id);
    default:
      return SEQ_ID.test(id);
  }
}

export function isUrl(s: string): boolean {
  return /^https?:\/\/[^\s/]+/.test(s);
}

/**
 * Task IDs above this number belong to tasks the Task API generates (review and follow-up tasks). Repo task files
 * stay at or below it, so a proposal can never pick an ID the API has issued (2026-12-13: ten question batches met
 * IDs issued in between and the import stopped).
 */
export const GENERATED_TASK_ID_FLOOR = 900_000;
