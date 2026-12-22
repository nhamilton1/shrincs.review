// Typed-link validation (01 §11.3–§11.5, REQ-1101–REQ-1103, policy/link-types.yaml).
import type { IndexedNode, RepoIndex } from "./graph.ts";
import { isUrl, typeOfId } from "./ids.ts";
import { err, type Issue } from "./issues.ts";
import { NODE_TYPES, type NodeType } from "./model.ts";
import type { LinkTypeRule, Policy } from "./policy.ts";

const ALL_TYPES = Object.keys(NODE_TYPES) as NodeType[];

/**
 * "Any content node" (refines). ADR-1003: content = everything a contributor writes about the subject matter,
 * i.e. all node types except process records (task, review, decision, coverage) and baseline pins.
 */
export const CONTENT_TYPES: NodeType[] = ALL_TYPES.filter((t) => !["task", "review", "decision", "coverage", "baseline-pin"].includes(t));

/**
 * Families for `part-of` (ADR-1003). Spec sections are part of other sections or of their spec pin's root (§11.4);
 * code locations are part of an implementation (or a section of code, or the pin); others contain only their own type.
 */
export const FAMILIES: Partial<Record<NodeType, NodeType[]>> = {
  "spec-section": ["spec-section", "baseline-pin"],
  "code-location": ["code-location", "implementation", "baseline-pin"],
  implementation: ["implementation", "baseline-pin"],
};

function fromAllowed(rule: LinkTypeRule, t: NodeType): boolean {
  return rule.from.some((g) => g === "any" || (g === "any-content" ? CONTENT_TYPES.includes(t) : g === t));
}

function toAllowed(rule: LinkTypeRule, src: NodeType, dst: NodeType): boolean {
  return rule.to.some((g) => {
    if (g === "any") return true;
    if (g === "same") return dst === src;
    if (g === "same-family") return ((Object.hasOwn(FAMILIES, src) ? FAMILIES[src] : undefined) ?? [src]).includes(dst);
    return g === dst;
  });
}

export function linkAllowed(rule: LinkTypeRule, src: NodeType, dst: NodeType): boolean {
  return fromAllowed(rule, src) && toAllowed(rule, src, dst);
}

/** A link in its semantic direction (source → target per §11.3), wherever it was declared. */
export interface SemanticLink {
  type: string;
  from: string;
  to: string;
  declaredOn: string;
  path: string;
}

export interface LinkCheckResult {
  issues: Issue[];
  links: SemanticLink[];
}

/** Validate every declared link and return the semantic edge list (valid edges only). */
export function checkLinks(index: RepoIndex, policy: Policy): LinkCheckResult {
  const issues: Issue[] = [];
  const links: SemanticLink[] = [];
  const types = policy.linkTypes.types;
  // Pack (typeIdx, fromIdx, toIdx) into a 53-bit integer key to avoid 86k+ string allocations for duplicate checks.
  const idToIdx = new Map<string, number>();
  let nextIdx = 0;
  for (const id of index.nodes.keys()) idToIdx.set(id, nextIdx++);
  const typeToIdx = new Map<string, number>();
  let nextType = 0;
  for (const t of Object.keys(types)) typeToIdx.set(t, nextType++);
  const canPack = nextIdx < 0x400000 && nextType < 512;
  const seenInt = canPack ? new Map<number, string>() : undefined;
  const seenStr = canPack ? undefined : new Map<string, string>();

  const seenUrl = new Map<string, string>();
  const seenExternal = new Map<string, string>();
  for (const node of index.nodes.values()) {
    const nLinks = node.links;
    for (let i = 0; i < nLinks.length; i++) {
      const l = nLinks[i]!;
      const where = () => `links[${i}] (${String(l.type)} → ${String(l.target)})`;
      const rule = typeof l.type === "string" && Object.hasOwn(types, l.type) ? types[l.type] : undefined;
      if (!rule) {
        issues.push(err(node.path, "link.unknown-type", `${where()}: unknown link type`));
        continue;
      }
      if (typeof l.target !== "string") {
        issues.push(err(node.path, "link.target", `${where()}: target must be a string`));
        continue;
      }
      if (isUrl(l.target)) {
        if (!rule.to.includes("url")) {
          issues.push(err(node.path, "link.url-target", `${where()}: only cites may point at an external URL`));
        } else {
          const urlKey = `${node.id}\0${l.type}\0${l.target}`;
          const prev = seenUrl.get(urlKey);
          if (prev) issues.push(err(node.path, "link.duplicate", `${where()}: duplicate of link in ${prev}`));
          else seenUrl.set(urlKey, node.path);
        }
        continue;
      }
      if (l.target === node.id) {
        issues.push(err(node.path, "link.self", `${where()}: a node cannot link to itself`));
        continue;
      }
      if (l.type === "about" && /^IMN-\d{6,}$/.test(l.target)) {
        // Implementer focus entries (`IMN-NNNNNN`) live in the Task API database rather than git (#62816).
        if (!fromAllowed(rule, node.type)) {
          issues.push(err(node.path, "link.type-mismatch", `${where()}: ${l.type} does not allow ${node.type} → implementer-focus`));
          continue;
        }
        const extKey = `${l.type}|${node.id}|${l.target}`;
        const prior = seenExternal.get(extKey);
        if (prior) {
          issues.push(err(node.path, "link.duplicate", `${where()}: link already declared in ${prior} (REQ-1103)`));
          continue;
        }
        seenExternal.set(extKey, node.path);
        links.push({ type: l.type, from: node.id, to: l.target, declaredOn: node.id, path: node.path });
        continue;
      }
      const target = index.nodes.get(l.target);
      const targetType = target?.type ?? typeOfId(l.target);
      if (!target || !targetType) {
        issues.push(err(node.path, "link.dangling", `${where()}: target does not exist`));
        continue;
      }
      const isTarget = rule.declared_on === "target";
      const from = isTarget ? target.id : node.id;
      const to = isTarget ? node.id : target.id;
      const fromT = isTarget ? targetType : node.type;
      const toT = isTarget ? node.type : targetType;
      if (!linkAllowed(rule, fromT, toT)) {
        // Would it be valid if declared on the other end? Then it is on the wrong end (REQ-1103).
        const swapped = isTarget ? linkAllowed(rule, node.type, targetType) : linkAllowed(rule, targetType, node.type);
        if (swapped) {
          issues.push(err(node.path, "link.wrong-end", `${where()}: ${l.type} must be declared on the ${isTarget ? "target (the proof or vector set)" : "source"} node (REQ-1103)`));
        } else {
          issues.push(err(node.path, "link.type-mismatch", `${where()}: ${l.type} does not allow ${fromT} → ${toT}`));
        }
        continue;
      }
      if (seenInt) {
        const key = typeToIdx.get(l.type)! * 0x100000000000 + idToIdx.get(from)! * 0x400000 + idToIdx.get(to)!;
        const prior = seenInt.get(key);
        if (prior) {
          issues.push(err(node.path, "link.duplicate", `${where()}: link already declared in ${prior} (REQ-1103)`));
          continue;
        }
        seenInt.set(key, node.path);
      } else {
        const key = `${l.type}|${from}|${to}`;
        const prior = seenStr!.get(key);
        if (prior) {
          issues.push(err(node.path, "link.duplicate", `${where()}: link already declared in ${prior} (REQ-1103)`));
          continue;
        }
        seenStr!.set(key, node.path);
      }
      links.push({ type: l.type, from, to, declaredOn: node.id, path: node.path });
    }
  }
  return { issues, links };
}

/** Cycle detection for acyclic link types (REQ-1102). One issue per distinct cycle found. */
export function checkCycles(
  links: SemanticLink[],
  policy: Policy,
  index: { nodes: { get(id: string): { path: string } | undefined } },
): Issue[] {
  const issues: Issue[] = [];
  const adjByType = new Map<string, Map<string, string[]>>();
  for (const [type, rule] of Object.entries(policy.linkTypes.types)) {
    if (rule.acyclic) adjByType.set(type, new Map());
  }
  for (const l of links) {
    const adj = adjByType.get(l.type);
    if (!adj) continue;
    let list = adj.get(l.from);
    if (!list) {
      list = [];
      adj.set(l.from, list);
    }
    list.push(l.to);
  }
  for (const [type, adj] of adjByType) {
    const color = new Map<string, 1 | 2>();
    const stack: string[] = [];
    const visit = (n: string): void => {
      color.set(n, 1);
      stack.push(n);
      for (const m of adj.get(n) ?? []) {
        const c = color.get(m);
        if (c === 1) {
          const cycle = [...stack.slice(stack.indexOf(m)), m];
          issues.push(err(index.nodes.get(n)?.path ?? n, "link.cycle", `${type} links form a cycle: ${cycle.join(" → ")} (REQ-1102)`));
        } else if (c === undefined) visit(m);
      }
      stack.pop();
      color.set(n, 2);
    };
    for (const n of [...adj.keys()].sort()) if (!color.has(n)) visit(n);
  }
  return issues;
}

// Bitmask flags for checkRequiredLinks (single linear scan over `links`, zero per-node arrays).
const REQ_SPEC_PART_OF = 1 << 0;
const REQ_CODE_PART_OF = 1 << 1;
const REQ_IMP_PIN = 1 << 2;
const REQ_ABOUT = 1 << 3;
const REQ_PROVED_BY = 1 << 4;
const REQ_TESTED_BY = 1 << 5;
const REQ_IMPLEMENTS = 1 << 6;
const REQ_TASK_LINK = 1 << 7;
const REQ_DEC_ABOUT_SUBJ = 1 << 8;
const REQ_ASKS_ABOUT = 1 << 9;
const REQ_LEAD_DERIVED = 1 << 10;
const REQ_GRV_SUBJ = 1 << 11;
const REQ_EXPLAINS = 1 << 12;

/** Required links per node type (01 §11.4). */
export function checkRequiredLinks(index: RepoIndex, links: SemanticLink[]): Issue[] {
  const issues: Issue[] = [];
  const need = (n: IndexedNode, ok: boolean, what: string) => {
    if (!ok) issues.push(err(n.path, "link.required", `${n.type} ${n.id} must have ${what} (§11.4)`));
  };
  const idToIdx = new Map<string, number>();
  let count = 0;
  for (const id of index.nodes.keys()) idToIdx.set(id, count++);
  const mask = new Uint16Array(count);
  const reviewCount = new Uint8Array(count);
  const reviewTarget = new Map<number, string>();

  for (let i = 0; i < links.length; i++) {
    const l = links[i]!;
    const fromIdx = idToIdx.get(l.from);
    const toNode = index.nodes.get(l.to);
    const toT = toNode?.type;
    if (l.type === "proved-by") {
      const toIdx = idToIdx.get(l.to);
      if (toIdx !== undefined) mask[toIdx]! |= REQ_PROVED_BY;
    } else if (l.type === "tested-by") {
      const toIdx = idToIdx.get(l.to);
      if (toIdx !== undefined) mask[toIdx]! |= REQ_TESTED_BY;
    }
    if (fromIdx === undefined) continue;
    const fromNode = index.nodes.get(l.from)!;
    const subject = typeof fromNode.data.subject === "string" ? fromNode.data.subject : undefined;
    if (toT === "baseline-pin") mask[fromIdx]! |= REQ_IMP_PIN;
    switch (l.type) {
      case "part-of":
        if (toT === "spec-section" || toT === "baseline-pin") mask[fromIdx]! |= REQ_SPEC_PART_OF;
        if (toT === "implementation" || toT === "code-location") mask[fromIdx]! |= REQ_CODE_PART_OF;
        break;
      case "about":
        mask[fromIdx]! |= REQ_ABOUT | REQ_TASK_LINK;
        if (subject && l.to === subject) mask[fromIdx]! |= REQ_DEC_ABOUT_SUBJ;
        if (!subject || l.to === subject) mask[fromIdx]! |= REQ_GRV_SUBJ;
        break;
      case "refutes":
        if (!subject || l.to === subject) mask[fromIdx]! |= REQ_GRV_SUBJ;
        break;
      case "reviews":
        if (reviewCount[fromIdx]! < 255) reviewCount[fromIdx]!++;
        if (reviewCount[fromIdx] === 1) reviewTarget.set(fromIdx, l.to);
        break;
      case "implements":
        if (toT === "implementation") mask[fromIdx]! |= REQ_IMPLEMENTS;
        break;
      case "derived-from":
        mask[fromIdx]! |= REQ_TASK_LINK;
        if (toT === "question" || toT === "finding") mask[fromIdx]! |= REQ_LEAD_DERIVED;
        break;
      case "asks-about":
        mask[fromIdx]! |= REQ_ASKS_ABOUT;
        break;
      case "explains":
        mask[fromIdx]! |= REQ_EXPLAINS;
        break;
      default:
        break;
    }
  }

  let idx = 0;
  for (const n of index.nodes.values()) {
    const m = mask[idx]!;
    const subject = typeof n.data.subject === "string" ? n.data.subject : undefined;
    switch (n.type) {
      case "spec-section":
        need(n, (m & REQ_SPEC_PART_OF) !== 0, "a part-of link to its spec root (another SPC- or its PIN-)");
        break;
      case "code-location":
        need(n, (m & REQ_CODE_PART_OF) !== 0, "a part-of link to an implementation");
        break;
      case "implementation":
        need(n, n.pins.length > 0 || (m & REQ_IMP_PIN) !== 0, "a PIN- (pins entry or link)");
        break;
      case "finding":
        need(n, (m & REQ_ABOUT) !== 0, "an about link to at least one target");
        break;
      case "review": {
        const rc = reviewCount[idx]!;
        need(n, rc === 1, "exactly one reviews link");
        if (rc === 1 && subject && reviewTarget.get(idx) !== subject) {
          issues.push(err(n.path, "link.review-subject", `reviews link must point at the subject ${subject}`));
        }
        break;
      }
      case "proof":
        need(n, (m & REQ_PROVED_BY) !== 0, "a proved-by declaration from a spec-section or concept");
        break;
      case "test-vector-set":
        need(n, (m & REQ_TESTED_BY) !== 0, "a tested-by declaration from at least one target");
        break;
      case "adapter":
        need(n, (m & REQ_IMPLEMENTS) !== 0, "an implements link to an IMP- node");
        break;
      case "task":
        need(n, (m & REQ_TASK_LINK) !== 0, "an about or derived-from link");
        break;
      case "decision":
        // ADR-1003: the REQ-413 `subject` field is the decision's about link; an explicit link must agree.
        if ((m & REQ_ABOUT) !== 0 && subject && (m & REQ_DEC_ABOUT_SUBJ) === 0) {
          issues.push(err(n.path, "link.required", `decision ${n.id} must link about its subject ${subject}`));
        }
        break;
      case "question":
        need(n, (m & REQ_ASKS_ABOUT) !== 0, "an asks-about link to at least one node");
        break;
      case "lead":
        // ADR 0016: a lead promoting follow-ups names its source in `from_follow_ups` instead.
        need(n, (m & REQ_LEAD_DERIVED) !== 0 || (Array.isArray(n.data.from_follow_ups) && n.data.from_follow_ups.length > 0), "a derived-from link to a question or finding");
        break;
      case "graveyard":
        need(n, (m & REQ_GRV_SUBJ) !== 0, "a refutes or about link to its subject");
        break;
      case "explainer":
        need(n, (m & REQ_EXPLAINS) !== 0, "an explains link to a concept or spec-section");
        break;
      default:
        break;
    }
    idx++;
  }
  return issues;
}

/** REQ-1105: deleting a node is refused while other nodes link to it. `remaining` is the index after the PR. */
export function checkDeletions(deletedIds: string[], remaining: RepoIndex): Issue[] {
  const issues: Issue[] = [];
  const gone = new Set(deletedIds);
  for (const n of remaining.nodes.values()) {
    for (const l of n.links) {
      if (typeof l.target === "string" && gone.has(l.target)) {
        issues.push(err(n.path, "link.deleted-target", `${l.target} cannot be deleted while ${n.id} links to it; deprecate it with a supersedes link (REQ-1105)`));
      }
    }
  }
  return issues;
}
