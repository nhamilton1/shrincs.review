// supersessions() (derive.ts): only nodes that declare a `supersedes` link need a derived status, and the result is
// the same as deriving every node's status (the graveyard alone is ~24k records with no such links).
import { describe, expect, it } from "vitest";
import { deriveNodeStatus, supersessions, type DeriveContext } from "../src/derive.ts";
import type { CommonFrontMatter, GraveyardFrontMatter, RecordFile, RepoContent } from "../src/model.ts";
import { common, conRec, ctx, emptyRepo, rec, reviewRec } from "./fixtures.ts";

/** The rule as written before the restriction: derive every node's status, then apply links from accepted nodes. */
function reference(repo: RepoContent, c: DeriveContext): Map<string, string[]> {
  const all = [...repo.nodes, ...repo.graveyard] as RecordFile<CommonFrontMatter>[];
  const accepted = new Set(
    all
      .filter((n) => deriveNodeStatus(n, repo.reviews.filter((r) => r.data.subject === n.data.id), c, undefined, repo.decisions.filter((d) => d.data.subject === n.data.id)) === "accepted")
      .map((n) => n.data.id),
  );
  const m = new Map<string, string[]>();
  for (const n of all) {
    if (!accepted.has(n.data.id)) continue;
    for (const l of n.data.links ?? []) if (l.type === "supersedes" && l.target !== n.data.id) m.set(l.target, [...(m.get(l.target) ?? []), n.data.id]);
  }
  const snapshot = new Map(m);
  for (const [target, by] of snapshot) {
    const acyclic = by.filter((src) => !(snapshot.get(src)?.includes(target) && src > target));
    if (acyclic.length === 0) m.delete(target);
    else if (acyclic.length !== by.length) m.set(target, acyclic);
  }
  return m;
}

const two = (id: string) => [reviewRec(id, 8, "valid"), reviewRec(id, 9, "valid")].map((r, i) => rec(`reviews/REV-${id}-${i}.md`, { ...r.data, id: `REV-${id}-${i}`, subject: id }));
const grv = (id: string, extra: Record<string, unknown> = {}) =>
  rec(`graveyard/${id}.md`, { ...common(id, "graveyard", extra), kind: "null-result", subject: "TASK-000001", reason_code: "other", what_was_tried: "x", where_it_broke: "y" } as unknown as GraveyardFrontMatter);

describe("supersessions", () => {
  it("gives the same map as deriving every node, for accepted, unaccepted, self, mutual and graveyard links", () => {
    const sup = (target: string) => ({ links: [{ type: "supersedes", target }] });
    const nodes = [
      conRec("old"),
      conRec("new", sup("CON-old")),
      conRec("draft", sup("CON-new")), // unaccepted: deprecates nothing
      conRec("self", sup("CON-self")),
      conRec("a", sup("CON-b")),
      conRec("b", sup("CON-a")), // mutual, both accepted
      conRec("plain"),
    ];
    const graveyard = [grv("GRV-000001"), grv("GRV-000002", sup("GRV-000001")), grv("GRV-000003", sup("CON-plain"))];
    const reviews = ["CON-old", "CON-new", "CON-self", "CON-a", "CON-b", "CON-plain", "GRV-000002", "GRV-000003"].flatMap(two);
    const repo = emptyRepo({ nodes, graveyard, reviews });
    const got = supersessions(repo, ctx());
    expect([...got].sort()).toEqual([...reference(repo, ctx())].sort());
    expect(got.get("CON-old")).toEqual(["CON-new"]);
    expect(got.has("CON-new")).toBe(false);
    expect(supersessions(repo)).toEqual(new Map([["CON-old", ["CON-new"]], ["CON-new", ["CON-draft"]], ["CON-b", ["CON-a"]], ["CON-a", ["CON-b"]], ["GRV-000001", ["GRV-000002"]], ["CON-plain", ["GRV-000003"]]]));
  });
  it("derives no status for nodes without a supersedes link", () => {
    const repo = emptyRepo({ nodes: [conRec("a"), conRec("b")], graveyard: Array.from({ length: 50 }, (_, i) => grv(`GRV-${String(i + 1).padStart(6, "0")}`)), reviews: two("CON-a") });
    let reads = 0;
    const counted = new Proxy(ctx(), { get: (t, k) => (reads++, Reflect.get(t, k)) });
    expect(supersessions(repo, counted)).toEqual(new Map());
    expect(reads).toBe(0);
  });
});
