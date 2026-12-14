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
  const seen = new Map<string, string>();
  const types = policy.linkTypes.types;
  for (const node of index.nodes.values()) {
    node.links.forEach((l, i) => {
      const where = `links[${i}] (${String(l.type)} → ${String(l.target)})`;
      const rule = typeof l.type === "string" && Object.hasOwn(types, l.type) ? types[l.type] : undefined;
      if (!rule) {
        issues.push(err(node.path, "link.unknown-type", `${where}: unknown link type`));
        return;
      }
      if (typeof l.target !== "string") {
        issues.push(err(node.path, "link.target", `${where}: target must be a string`));
        return;
      }
      if (isUrl(l.target)) {
        if (!rule.to.includes("url")) issues.push(err(node.path, "link.url-target", `${where}: only cites may point at an external URL`));
        return;
      }
      if (l.target === node.id) {
        issues.push(err(node.path, "link.self", `${where}: a node cannot link to itself`));
        return;
      }
      const target = index.nodes.get(l.target);
      const targetType = target?.type ?? typeOfId(l.target);
      if (!target || !targetType) {
        issues.push(err(node.path, "link.dangling", `${where}: target does not exist`));
        return;
      }
      const [from, to, fromT, toT] = rule.declared_on === "target"
        ? [target.id, node.id, targetType, node.type]
        : [node.id, target.id, node.type, targetType];
      if (!linkAllowed(rule, fromT, toT)) {
        // Would it be valid if declared on the other end? Then it is on the wrong end (REQ-1103).
        const swapped = rule.declared_on === "target" ? linkAllowed(rule, node.type, targetType) : linkAllowed(rule, targetType, node.type);
        if (swapped) {
          issues.push(err(node.path, "link.wrong-end", `${where}: ${l.type} must be declared on the ${rule.declared_on === "target" ? "target (the proof or vector set)" : "source"} node (REQ-1103)`));
        } else {
          issues.push(err(node.path, "link.type-mismatch", `${where}: ${l.type} does not allow ${fromT} → ${toT}`));
        }
        return;
      }
      const key = `${l.type}|${from}|${to}`;
      const prior = seen.get(key);
      if (prior) {
        issues.push(err(node.path, "link.duplicate", `${where}: link already declared in ${prior} (REQ-1103)`));
        return;
      }
      seen.set(key, node.path);
      links.push({ type: l.type, from, to, declaredOn: node.id, path: node.path });
    });
  }
  return { issues, links };
}

/** Cycle detection for acyclic link types (REQ-1102). One issue per distinct cycle found. */
export function checkCycles(links: SemanticLink[], policy: Policy, index: RepoIndex): Issue[] {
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

/** Required links per node type (01 §11.4). */
export function checkRequiredLinks(index: RepoIndex, links: SemanticLink[]): Issue[] {
  const issues: Issue[] = [];
  const typeOf = (id: string) => index.nodes.get(id)?.type;
  const need = (n: IndexedNode, ok: boolean, what: string) => {
    if (!ok) issues.push(err(n.path, "link.required", `${n.type} ${n.id} must have ${what} (§11.4)`));
  };
  const bySrc = new Map<string, SemanticLink[]>();
  const hasProvedBy = new Set<string>();
  const hasTestedBy = new Set<string>();
  for (const l of links) {
    let list = bySrc.get(l.from);
    if (!list) {
      list = [];
      bySrc.set(l.from, list);
    }
    list.push(l);
    if (l.type === "proved-by") hasProvedBy.add(l.to);
    else if (l.type === "tested-by") hasTestedBy.add(l.to);
  }
  for (const n of index.nodes.values()) {
    const o = bySrc.get(n.id) ?? [];
    const outTo = (types: string[], targetTypes?: NodeType[]) =>
      o.filter((l) => types.includes(l.type) && (!targetTypes || targetTypes.includes(typeOf(l.to) as NodeType)));
    const subject = typeof n.data.subject === "string" ? n.data.subject : undefined;
    switch (n.type) {
      case "spec-section":
        need(n, outTo(["part-of"], ["spec-section", "baseline-pin"]).length > 0, "a part-of link to its spec root (another SPC- or its PIN-)");
        break;
      case "code-location":
        need(n, outTo(["part-of"], ["implementation", "code-location"]).length > 0, "a part-of link to an implementation");
        break;
      case "implementation":
        need(n, n.pins.length > 0 || o.some((l) => typeOf(l.to) === "baseline-pin"), "a PIN- (pins entry or link)");
        break;
      case "finding":
        need(n, outTo(["about"]).length > 0, "an about link to at least one target");
        break;
      case "review": {
        const r = outTo(["reviews"]);
        need(n, r.length === 1, "exactly one reviews link");
        if (r.length === 1 && subject && r[0]?.to !== subject) issues.push(err(n.path, "link.review-subject", `reviews link must point at the subject ${subject}`));
        break;
      }
      case "proof":
        need(n, hasProvedBy.has(n.id), "a proved-by declaration from a spec-section or concept");
        break;
      case "test-vector-set":
        need(n, hasTestedBy.has(n.id), "a tested-by declaration from at least one target");
        break;
      case "adapter":
        need(n, outTo(["implements"], ["implementation"]).length > 0, "an implements link to an IMP- node");
        break;
      case "task":
        need(n, outTo(["about", "derived-from"]).length > 0, "an about or derived-from link");
        break;
      case "decision":
        // ADR-1003: the REQ-413 `subject` field is the decision's about link; an explicit link must agree.
        if (outTo(["about"]).length > 0 && subject && !outTo(["about"]).some((l) => l.to === subject)) {
          issues.push(err(n.path, "link.required", `decision ${n.id} must link about its subject ${subject}`));
        }
        break;
      case "question":
        need(n, outTo(["asks-about"]).length > 0, "an asks-about link to at least one node");
        break;
      case "lead":
        // ADR 0016: a lead promoting follow-ups names its source in `from_follow_ups` instead.
        need(n, outTo(["derived-from"], ["question", "finding"]).length > 0 || (Array.isArray(n.data.from_follow_ups) && n.data.from_follow_ups.length > 0), "a derived-from link to a question or finding");
        break;
      case "graveyard":
        need(n, outTo(["refutes", "about"]).some((l) => !subject || l.to === subject), "a refutes or about link to its subject");
        break;
      case "explainer":
        need(n, outTo(["explains"]).length > 0, "an explains link to a concept or spec-section");
        break;
      default:
        break;
    }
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
