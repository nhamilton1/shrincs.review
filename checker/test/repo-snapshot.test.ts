// Differential equivalence tests for incremental `RepoSnapshot` patching and witness.json parity.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, sep } from "node:path";
import { stringify } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { LeanRecordCache } from "../src/lean-records.ts";
import { loadRepo, type RecordCheckout } from "../src/loader.ts";
import type { Issue } from "../src/issues.ts";
import type { RepoContent } from "../src/model.ts";
import type { RecordCache } from "../src/record-cache.ts";
import {
  buildRepoSnapshot,
  compareGraphOrder,
  compareWalkPath,
  patchRepoSnapshot,
  type RepoPatchDelta,
  type RepoSnapshot,
} from "../src/repo-snapshot.ts";
import { validateContent } from "../src/validate.ts";
import { findingData, pinRec, policy, reviewRec } from "./fixtures.ts";

const ROOT = "/memory/shrincs.review";

type Tree = Record<string, string>;

interface MemoryCheckoutOptions {
  /** Repo-relative paths whose reads throw the given message. */
  failRead?: Readonly<Record<string, string>>;
}

/** In-memory `RecordCheckout` with the same sorted depth-first walk order as `safeWalk`/`ArchiveCheckout`. */
class MemoryCheckout implements RecordCheckout {
  readonly root: string;
  private readonly files = new Map<string, Buffer>();
  private readonly failures = new Map<string, string>();

  constructor(root: string, tree: Tree, opts: MemoryCheckoutOptions = {}) {
    this.root = root;
    for (const [rel, text] of Object.entries(tree)) {
      this.files.set(normalize(join(root, rel)), Buffer.from(text, "utf8"));
    }
    for (const [rel, message] of Object.entries(opts.failRead ?? {})) {
      this.failures.set(normalize(join(root, rel)), message);
    }
  }

  private children(dir: string): string[] {
    const base = normalize(dir);
    const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
    const names = new Set<string>();
    for (const p of this.files.keys()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf(sep);
      names.add(slash < 0 ? rest : rest.slice(0, slash));
    }
    return [...names];
  }

  private isDir(path: string): boolean {
    return this.children(path).length > 0;
  }

  exists(path: string): boolean {
    const p = normalize(path);
    return this.files.has(p) || this.isDir(p);
  }

  list(dir: string): string[] {
    return this.children(dir);
  }

  read(path: string): string {
    const p = normalize(path);
    const failure = this.failures.get(p);
    if (failure !== undefined) throw new Error(failure);
    const bytes = this.files.get(p);
    if (!bytes) throw Object.assign(new Error(`ENOENT: no such file ${p}`), { code: "ENOENT" });
    return bytes.toString("utf8");
  }

  readBytes(path: string): Uint8Array {
    const p = normalize(path);
    const failure = this.failures.get(p);
    if (failure !== undefined) throw new Error(failure);
    const bytes = this.files.get(p);
    if (!bytes) throw Object.assign(new Error(`ENOENT: no such file ${p}`), { code: "ENOENT" });
    return bytes;
  }

  walk(dir: string, pred: (path: string) => boolean, out: string[] = []): string[] {
    const base = normalize(dir);
    if (!this.exists(base)) return out;
    const names = this.children(base).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const p = join(base, name);
      if (this.isDir(p)) this.walk(p, pred, out);
      else if (pred(p)) out.push(p);
    }
    return out;
  }
}

function diffTrees(from: Tree, to: Tree): RepoPatchDelta {
  const addedOrModified = new Set<string>();
  const deleted = new Set<string>();
  for (const [path, text] of Object.entries(to)) if (from[path] !== text) addedOrModified.add(path);
  for (const path of Object.keys(from)) if (!(path in to)) deleted.add(path);
  return { addedOrModified, deleted };
}

function applyOps(tree: Tree, ops: { put?: readonly (readonly [string, string])[]; remove?: readonly string[] }): Tree {
  const next: Tree = { ...tree };
  for (const [path, text] of ops.put ?? []) next[path] = text;
  for (const path of ops.remove ?? []) delete next[path];
  return next;
}

function assertPatchEquivalent(
  baseTree: Tree,
  nextTree: Tree,
  opts: {
    baseSnapshot?: RepoSnapshot;
    buildCache?: RecordCache;
    patchCache?: RecordCache;
    evictDeleted?: boolean;
    nextCheckoutOptions?: MemoryCheckoutOptions;
  } = {},
) {
  const baseCheckout = new MemoryCheckout(ROOT, baseTree);
  const nextCheckout = new MemoryCheckout(ROOT, nextTree, opts.nextCheckoutOptions);
  const baseSnapshot = opts.baseSnapshot ?? buildRepoSnapshot(ROOT, baseCheckout, opts.buildCache);
  const delta = diffTrees(baseTree, nextTree);
  const patched = patchRepoSnapshot(baseSnapshot, nextCheckout, delta, {
    ...(opts.patchCache ? { cache: opts.patchCache } : {}),
    ...(opts.evictDeleted !== undefined ? { evictDeletedFromCache: opts.evictDeleted } : {}),
  });
  const freshIssues: Issue[] = [];
  const fresh = loadRepo(ROOT, freshIssues, undefined, undefined, nextCheckout);
  expect(patched.repo).toEqual(fresh);
  expect(patched.issues).toEqual(freshIssues);
  return { baseSnapshot, patched, delta, fresh };
}

function doc(id: string, body = "Body."): string {
  return `---\nid: ${id}\ntitle: Title ${id}\n---\n${body}\n`;
}

const BASE_TREE: Tree = {
  "baseline/CURRENT": "R0\n",
  "baseline/R0/PIN-R0-bip.md": doc("PIN-R0-bip"),
  "graph/spec/SPC-root.md": doc("SPC-root"),
  "graph/concepts/CON-a.md": doc("CON-a"),
  "web/digests/DIG-000001.md": doc("DIG-000001"),
  "web/topics/TOP-000001.md": doc("TOP-000001"),
  "web/dossiers/DOS-000001.md": doc("DOS-000001"),
  "explainer/modules/EXP-000001.md": doc("EXP-000001"),
  "proofs/registry/PRF-000001.md": doc("PRF-000001"),
  "crosstest/vectors/TVS-000001.md": doc("TVS-000001"),
  "crosstest/adapters/ADP-a/ADP-a.md": doc("ADP-a"),
  "tasks/TASK-000001.md": doc("TASK-000001"),
  "tasks/a/TASK-000002.md": doc("TASK-000002"),
  "tasks/a-b/TASK-000003.md": doc("TASK-000003"),
  "findings/FND-000001/finding.md": doc("FND-000001"),
  "findings/FND-000001/reviews/REV-000101.md": doc("REV-000101"),
  "findings/FND-000001/decisions/DEC-000101.md": doc("DEC-000101"),
  "findings/FND-000001/withdrawal.md": doc("FND-000001"),
  "findings/FND-000001/evidence/repro.py": "print('ok')\n",
  "findings/FND-000001/evidence/witness.json": "{\"ok\":true}\n",
  "findings/FND-000002/finding.md": doc("FND-000002"),
  "findings/FND-000010/finding.md": doc("FND-000010"),
  "findings/coverage/COV-000001.md": doc("COV-000001"),
  "reviews/REV-000001.md": doc("REV-000001"),
  "decisions/DEC-000001.md": doc("DEC-000001"),
  "leads/LEAD-000001.md": doc("LEAD-000001"),
  "graveyard/GRV-000001.md": doc("GRV-000001"),
  "people/u1.md": doc("u1"),
  "governance/maintainers.yaml": "maintainers: []\n",
  "governance/badges.yaml": "badges: []\n",
  "campaigns/demo/campaign.yaml": "id: demo\ntitle: Demo\n",
};

interface BucketStep {
  put?: readonly (readonly [string, string])[];
  remove?: readonly string[];
}

const BUCKET_CASES: readonly { name: string; steps: readonly BucketStep[] }[] = [
  {
    name: "graph",
    steps: [
      { put: [["graph/concepts/CON-b.md", doc("CON-b")]] },
      { put: [["graph/spec/SPC-root.md", doc("SPC-root", "Changed body.")]] },
      { remove: ["graph/concepts/CON-a.md"] },
    ],
  },
  {
    name: "web/digests",
    steps: [
      { put: [["web/digests/DIG-000002.md", doc("DIG-000002")]] },
      { put: [["web/digests/DIG-000001.md", doc("DIG-000001", "Changed.")]] },
      { remove: ["web/digests/DIG-000001.md"] },
    ],
  },
  {
    name: "web/topics",
    steps: [
      { put: [["web/topics/TOP-000002.md", doc("TOP-000002")]] },
      { put: [["web/topics/TOP-000001.md", doc("TOP-000001", "Changed.")]] },
      { remove: ["web/topics/TOP-000001.md"] },
    ],
  },
  {
    name: "web/dossiers",
    steps: [
      { put: [["web/dossiers/DOS-000002.md", doc("DOS-000002")]] },
      { put: [["web/dossiers/DOS-000001.md", doc("DOS-000001", "Changed.")]] },
      { remove: ["web/dossiers/DOS-000001.md"] },
    ],
  },
  {
    name: "explainer/modules",
    steps: [
      { put: [["explainer/modules/EXP-000002.md", doc("EXP-000002")]] },
      { put: [["explainer/modules/EXP-000001.md", doc("EXP-000001", "Changed.")]] },
      { remove: ["explainer/modules/EXP-000001.md"] },
    ],
  },
  {
    name: "proofs/registry",
    steps: [
      { put: [["proofs/registry/PRF-000002.md", doc("PRF-000002")]] },
      { put: [["proofs/registry/PRF-000001.md", doc("PRF-000001", "Changed.")]] },
      { remove: ["proofs/registry/PRF-000001.md"] },
    ],
  },
  {
    name: "crosstest/vectors",
    steps: [
      { put: [["crosstest/vectors/TVS-000002.md", doc("TVS-000002")]] },
      { put: [["crosstest/vectors/TVS-000001.md", doc("TVS-000001", "Changed.")]] },
      { remove: ["crosstest/vectors/TVS-000001.md"] },
    ],
  },
  {
    name: "crosstest/adapters",
    steps: [
      { put: [["crosstest/adapters/ADP-b/ADP-b.md", doc("ADP-b")]] },
      { put: [["crosstest/adapters/ADP-a/ADP-a.md", doc("ADP-a", "Changed.")]] },
      { remove: ["crosstest/adapters/ADP-a/ADP-a.md"] },
    ],
  },
  {
    name: "baseline/CURRENT",
    steps: [
      { put: [["baseline/CURRENT", "R1\n"]] },
      { remove: ["baseline/CURRENT"] },
      { put: [["baseline/CURRENT", "R0\n"]] },
    ],
  },
  {
    name: "pins",
    steps: [
      { put: [["baseline/R0/PIN-R0-new.md", doc("PIN-R0-new")]] },
      { put: [["baseline/R0/PIN-R0-bip.md", doc("PIN-R0-bip", "Changed.")]] },
      { remove: ["baseline/R0/PIN-R0-bip.md"] },
    ],
  },
  {
    name: "tasks",
    steps: [
      { put: [["tasks/TASK-000004.md", doc("TASK-000004")]] },
      { put: [["tasks/TASK-000001.md", doc("TASK-000001", "Changed.")]] },
      { remove: ["tasks/a/TASK-000002.md"] },
    ],
  },
  {
    name: "findings",
    steps: [
      { put: [["findings/FND-000003/finding.md", doc("FND-000003")]] },
      { put: [["findings/FND-000001/finding.md", doc("FND-000001", "Changed.")]] },
      { remove: ["findings/FND-000010/finding.md"] },
    ],
  },
  {
    name: "reviews",
    steps: [
      { put: [["reviews/REV-000002.md", doc("REV-000002")]] },
      { put: [["reviews/REV-000001.md", doc("REV-000001", "Changed.")]] },
      { remove: ["reviews/REV-000001.md"] },
    ],
  },
  {
    name: "decisions",
    steps: [
      { put: [["decisions/DEC-000002.md", doc("DEC-000002")]] },
      { put: [["decisions/DEC-000001.md", doc("DEC-000001", "Changed.")]] },
      { remove: ["decisions/DEC-000001.md"] },
    ],
  },
  {
    name: "leads",
    steps: [
      { put: [["leads/LEAD-000002.md", doc("LEAD-000002")]] },
      { put: [["leads/LEAD-000001.md", doc("LEAD-000001", "Changed.")]] },
      { remove: ["leads/LEAD-000001.md"] },
    ],
  },
  {
    name: "graveyard",
    steps: [
      { put: [["graveyard/GRV-000002.md", doc("GRV-000002")]] },
      { put: [["graveyard/GRV-000001.md", doc("GRV-000001", "Changed.")]] },
      { remove: ["graveyard/GRV-000001.md"] },
    ],
  },
  {
    name: "coverage",
    steps: [
      { put: [["findings/coverage/COV-000002.md", doc("COV-000002")]] },
      { put: [["findings/coverage/COV-000001.md", doc("COV-000001", "Changed.")]] },
      { remove: ["findings/coverage/COV-000001.md"] },
    ],
  },
  {
    name: "people",
    steps: [
      { put: [["people/u2.md", doc("u2")]] },
      { put: [["people/u1.md", doc("u1", "Changed.")]] },
      { remove: ["people/u1.md"] },
    ],
  },
  {
    name: "governance",
    steps: [
      { put: [["governance/unranked.yaml", "unranked: []\n"]] },
      { put: [["governance/maintainers.yaml", "maintainers:\n  - id: 5\n    login: five\n    since: '2026-01-01'\n    reason: r\n    granted_by: x\n"]] },
      { remove: ["governance/unranked.yaml"] },
    ],
  },
  {
    name: "campaigns",
    steps: [
      { put: [["campaigns/other/campaign.yaml", "id: other\ntitle: Other\n"]] },
      { put: [["campaigns/demo/campaign.yaml", "id: demo\ntitle: Demo changed\n"]] },
      { remove: ["campaigns/other/campaign.yaml"] },
    ],
  },
];

describe("RepoSnapshot incremental patching equivalence", () => {
  it("builds the exact same repo and issue order as a fresh loadRepo", () => {
    const checkout = new MemoryCheckout(ROOT, BASE_TREE);
    const issues: Issue[] = [];
    const fresh = loadRepo(ROOT, issues, undefined, undefined, checkout);
    const snapshot = buildRepoSnapshot(ROOT, checkout);
    expect(snapshot.repo).toEqual(fresh);
    expect(snapshot.issues).toEqual(issues);
    expect(snapshot.nodeSubBuckets.flat()).toEqual(fresh.nodes);
  });

  for (const bucket of BUCKET_CASES) {
    it(`patches ${bucket.name} bucket: add, modify, delete`, () => {
      let tree = { ...BASE_TREE };
      let snapshot = buildRepoSnapshot(ROOT, new MemoryCheckout(ROOT, tree));
      for (const step of bucket.steps) {
        const next = applyOps(tree, step);
        const res = assertPatchEquivalent(tree, next, { baseSnapshot: snapshot });
        snapshot = res.patched;
        tree = next;
      }
    });
  }

  it("reuses untouched buckets by reference without mutating the base snapshot", () => {
    const checkout = new MemoryCheckout(ROOT, BASE_TREE);
    const base = buildRepoSnapshot(ROOT, checkout);
    const next = applyOps(BASE_TREE, { put: [["tasks/TASK-000004.md", doc("TASK-000004")]] });
    const patched = patchRepoSnapshot(base, new MemoryCheckout(ROOT, next), diffTrees(BASE_TREE, next));
    expect(patched.repo.tasks).not.toBe(base.repo.tasks);
    expect(patched.repo.tasks.map((t) => t.path)).toContain("tasks/TASK-000004.md");
    expect(patched.repo.graveyard).toBe(base.repo.graveyard);
    expect(patched.repo.pins).toBe(base.repo.pins);
    expect(patched.repo.findings).toBe(base.repo.findings);
    expect(patched.nodeSubBuckets[0]).toBe(base.nodeSubBuckets[0]);
    expect(patched.bucketIssues.get(14)).toBe(base.bucketIssues.get(14));
    expect(base.repo.tasks.map((t) => t.path)).toEqual([
      "tasks/TASK-000001.md",
      "tasks/a/TASK-000002.md",
      "tasks/a-b/TASK-000003.md",
    ]);
  });

  it("preserves tricky walk-order ordering across add/modify/delete", () => {
    let tree = { ...BASE_TREE };
    let snapshot = buildRepoSnapshot(ROOT, new MemoryCheckout(ROOT, tree));
    const steps: BucketStep[] = [
      {
        put: [
          ["tasks/a/TASK-000004.md", doc("TASK-000004")],
          ["tasks/a-b/TASK-000000.md", doc("TASK-000000")],
          ["tasks/aa/TASK-000005.md", doc("TASK-000005")],
          ["findings/FND-000003/finding.md", doc("FND-000003")],
          ["findings/FND-000020/finding.md", doc("FND-000020")],
          ["baseline/R1/PIN-R1-x.md", doc("PIN-R1-x")],
          ["baseline/R0/PIN-R0-aaa.md", doc("PIN-R0-aaa")],
        ],
      },
      { remove: ["tasks/a/TASK-000002.md", "findings/FND-000003/finding.md"] },
    ];
    for (const step of steps) {
      const next = applyOps(tree, step);
      const res = assertPatchEquivalent(tree, next, { baseSnapshot: snapshot });
      snapshot = res.patched;
      tree = next;
    }
    expect(snapshot.repo.tasks.map((t) => t.path)).toEqual([
      "tasks/TASK-000001.md",
      "tasks/a/TASK-000004.md",
      "tasks/a-b/TASK-000000.md",
      "tasks/a-b/TASK-000003.md",
      "tasks/aa/TASK-000005.md",
    ]);
    expect(snapshot.repo.findings.map((f) => f.dir)).toEqual([
      "findings/FND-000001",
      "findings/FND-000002",
      "findings/FND-000010",
      "findings/FND-000020",
    ]);
    expect(snapshot.repo.pins.map((p) => p.path)).toEqual([
      "baseline/R0/PIN-R0-aaa.md",
      "baseline/R0/PIN-R0-bip.md",
      "baseline/R1/PIN-R1-x.md",
    ]);
  });

  it("patches every file inside a finding bundle (finding, reviews, decisions, withdrawal, evidence, witness)", () => {
    let tree = { ...BASE_TREE };
    let snapshot = buildRepoSnapshot(ROOT, new MemoryCheckout(ROOT, tree));
    const steps: BucketStep[] = [
      { put: [["findings/FND-000001/reviews/REV-000102.md", doc("REV-000102")]] },
      { put: [["findings/FND-000001/decisions/DEC-000102.md", doc("DEC-000102")]] },
      { put: [["findings/FND-000001/withdrawal.md", doc("FND-000001", "Withdrawn later.")]] },
      { put: [["findings/FND-000001/evidence/sub/trace.txt", "trace\n"]] },
      { put: [["findings/FND-000001/evidence/witness.json", "{bad json"]] },
      {
        put: [
          ["findings/FND-000002/withdrawal.md", doc("FND-000002")],
          ["findings/FND-000002/reviews/REV-000201.md", doc("REV-000201")],
        ],
      },
      { remove: ["findings/FND-000001/withdrawal.md", "findings/FND-000001/evidence/sub/trace.txt"] },
      { remove: ["findings/FND-000002/finding.md"] },
    ];
    for (const step of steps) {
      const next = applyOps(tree, step);
      const res = assertPatchEquivalent(tree, next, { baseSnapshot: snapshot });
      snapshot = res.patched;
      tree = next;
    }
    const bundle = snapshot.repo.findings.find((b) => b.dir === "findings/FND-000001")!;
    expect(bundle.reviews.map((r) => r.path)).toEqual([
      "findings/FND-000001/reviews/REV-000101.md",
      "findings/FND-000001/reviews/REV-000102.md",
    ]);
    expect(bundle.decisions.map((d) => d.path)).toEqual([
      "findings/FND-000001/decisions/DEC-000101.md",
      "findings/FND-000001/decisions/DEC-000102.md",
    ]);
    expect(bundle.withdrawal).toBeUndefined();
    expect(bundle.evidence).toEqual([
      "findings/FND-000001/evidence/repro.py",
      "findings/FND-000001/evidence/witness.json",
    ]);
    expect(bundle.witnessRaw).toBe("{bad json");
    expect(snapshot.repo.findings.map((b) => b.dir)).not.toContain("findings/FND-000002");
  });

  it("orders malformed front-matter issues exactly, and fixes/deletes them cleanly", () => {
    let tree = { ...BASE_TREE };
    let snapshot = buildRepoSnapshot(ROOT, new MemoryCheckout(ROOT, tree));
    const addMalformed = applyOps(tree, {
      put: [
        ["tasks/TASK-000099.md", "no front matter\n"],
        ["tasks/a/TASK-000050.md", "---\nid: [\n---\nbad\n"],
        ["findings/FND-000001/reviews/REV-000100.md", "missing fm\n"],
        ["findings/FND-000001/reviews/REV-000102.md", "missing fm\n"],
        ["findings/FND-000001/decisions/DEC-000102.md", "missing fm\n"],
        ["findings/FND-000001/withdrawal.md", "missing fm\n"],
        ["findings/FND-000005/finding.md", "missing fm\n"],
        ["findings/FND-000005/reviews/REV-000001.md", "missing fm\n"],
        ["graph/concepts/CON-bad.md", "missing fm\n"],
        ["findings/coverage/COV-000099.md", "missing fm\n"],
      ],
    });
   let res = assertPatchEquivalent(tree, addMalformed, { baseSnapshot: snapshot });
    snapshot = res.patched;
    tree = addMalformed;

    expect(snapshot.issues.filter((i) => i.path.startsWith("tasks/")).map((i) => i.path)).toEqual([
      "tasks/TASK-000099.md",
      "tasks/a/TASK-000050.md",
    ]);
    expect(snapshot.issues.filter((i) => i.path.startsWith("findings/FND-")).map((i) => i.path)).toEqual([
      "findings/FND-000001/reviews/REV-000100.md",
      "findings/FND-000001/reviews/REV-000102.md",
      "findings/FND-000001/decisions/DEC-000102.md",
      "findings/FND-000001/withdrawal.md",
      "findings/FND-000005/finding.md",
    ]);
    expect(snapshot.issues.filter((i) => i.path.startsWith("graph/")).map((i) => i.path)).toEqual([
      "graph/concepts/CON-bad.md",
    ]);
    expect(snapshot.issues.filter((i) => i.rule === "schema.front-matter")).toHaveLength(9);

    const fixed = applyOps(tree, {
      put: [
        ["tasks/TASK-000099.md", doc("TASK-000099")],
        ["tasks/a/TASK-000050.md", doc("TASK-000050")],
        ["findings/FND-000001/withdrawal.md", doc("FND-000001")],
        ["findings/FND-000005/finding.md", doc("FND-000005")],
      ],
    });
    res = assertPatchEquivalent(tree, fixed, { baseSnapshot: snapshot });
    snapshot = res.patched;
    tree = fixed;
    expect(snapshot.repo.tasks.map((t) => t.path)).toContain("tasks/TASK-000099.md");
    expect(snapshot.repo.findings.map((b) => b.dir)).toContain("findings/FND-000005");
    // FND-000005's review was previously skipped while finding.md was malformed; now it reports.
    expect(snapshot.issues.filter((i) => i.path.startsWith("findings/FND-")).map((i) => i.path)).toEqual([
      "findings/FND-000001/reviews/REV-000100.md",
      "findings/FND-000001/reviews/REV-000102.md",
      "findings/FND-000001/decisions/DEC-000102.md",
      "findings/FND-000005/reviews/REV-000001.md",
    ]);

    const cleaned = applyOps(tree, {
      remove: [
        "tasks/a/TASK-000050.md",
        "findings/FND-000001/reviews/REV-000100.md",
        "findings/FND-000001/reviews/REV-000102.md",
        "findings/FND-000001/decisions/DEC-000102.md",
        "findings/FND-000005/reviews/REV-000001.md",
        "graph/concepts/CON-bad.md",
        "findings/coverage/COV-000099.md",
      ],
    });
    res = assertPatchEquivalent(tree, cleaned, { baseSnapshot: snapshot });
    snapshot = res.patched;
    expect(snapshot.issues).toEqual([]);
  });

  it("handles governance/campaign malformed YAML and repair with exact issue ordering", () => {
    let tree = { ...BASE_TREE };
    let snapshot = buildRepoSnapshot(ROOT, new MemoryCheckout(ROOT, tree));
    const broken = applyOps(tree, {
      put: [
        ["governance/unranked.yaml", "unranked: [\n"],
        ["governance/badges.yaml", "badges: []\n"], // valid YAML, wrong key ignored by parseGovernance
        ["campaigns/demo/campaign.yaml", "id: [\n"],
        ["campaigns/other/campaign.yaml", "id: other\n"],
      ],
    });
    let res = assertPatchEquivalent(tree, broken, { baseSnapshot: snapshot });
    expect(res.patched.issues.some((i) => i.rule === "schema.yaml")).toBe(true);
    expect(res.patched.issues.some((i) => i.rule === "campaign.yaml")).toBe(true);
    snapshot = res.patched;
    tree = broken;
    const repaired = applyOps(tree, {
      put: [
        ["governance/unranked.yaml", "unranked: []\n"],
        ["campaigns/demo/campaign.yaml", "id: demo\ntitle: Demo fixed\n"],
      ],
      remove: ["campaigns/other/campaign.yaml"],
    });
    res = assertPatchEquivalent(tree, repaired, { baseSnapshot: snapshot });
    expect(res.patched.issues).toEqual([]);
  });
});

describe("RepoSnapshot sequential base advances and ephemeral overlays", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("advances B0 -> B1 -> B2 -> B3 incrementally with LeanRecordCache and evicts deleted paths", () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "repo-snapshot-cache-"));
    dirs.push(cacheDir);
    const cache = new LeanRecordCache(cacheDir);
    try {
      let files = { ...BASE_TREE };
      let snapshot = buildRepoSnapshot(ROOT, new MemoryCheckout(ROOT, files), cache);
      const initialFiles = cache.stats.files;
      expect(initialFiles).toBeGreaterThan(10);

      // B1: deletions + modifications only (so cache.stats.files changes only from deletes).
      const b1 = applyOps(files, {
        put: [
          ["tasks/TASK-000001.md", doc("TASK-000001", "B1 changed.")],
          ["findings/FND-000001/finding.md", doc("FND-000001", "B1 changed.")],
        ],
        remove: ["tasks/a-b/TASK-000003.md", "graveyard/GRV-000001.md"],
      });
      const missesBeforeB1 = cache.stats.misses;
      const r1 = assertPatchEquivalent(files, b1, { baseSnapshot: snapshot, patchCache: cache, evictDeleted: true });
      expect(cache.stats.files).toBe(initialFiles - 2);
      expect(cache.stats.misses - missesBeforeB1).toBe(2);
      snapshot = r1.patched;
      files = b1;

      // B2: re-add an evicted deleted path with identical bytes (must miss, proving eviction), plus add/delete.
      const b2 = applyOps(files, {
        put: [
          ["tasks/a-b/TASK-000003.md", BASE_TREE["tasks/a-b/TASK-000003.md"]!],
          ["leads/LEAD-000002.md", doc("LEAD-000002")],
        ],
        remove: ["decisions/DEC-000001.md"],
      });
      const missesBeforeB2 = cache.stats.misses;
      const r2 = assertPatchEquivalent(files, b2, { baseSnapshot: snapshot, patchCache: cache, evictDeleted: true });
      expect(cache.stats.misses - missesBeforeB2).toBe(2);
      snapshot = r2.patched;
      files = b2;

      const snapshotB2 = snapshot;
      const b2TasksRef = snapshotB2.repo.tasks;
      const b2Json = JSON.stringify(snapshotB2.repo);
      const b2Issues = snapshotB2.issues;

      // Concurrent ephemeral overlays on B2 must not touch the base snapshot, base cache, or base cache stats.
      const statsBeforeOverlays = { ...cache.stats };
      const overlayAFiles = applyOps(b2, {
        put: [
          ["findings/FND-000003/finding.md", doc("FND-000003")],
          ["findings/FND-000003/evidence/witness.json", "{\"schema\":\"shrincs-witness/1\"}"],
          ["tasks/TASK-000004.md", doc("TASK-000004")],
        ],
        remove: ["leads/LEAD-000002.md"],
      });
      const overlayBFiles = applyOps(b2, {
        put: [
          ["findings/FND-000001/reviews/REV-000199.md", doc("REV-000199")],
          ["findings/FND-000001/evidence/witness.json", "{broken"],
          ["reviews/REV-000001.md", doc("REV-000001", "Overlay B.")],
        ],
        remove: ["findings/FND-000002/finding.md"],
      });
      assertPatchEquivalent(b2, overlayAFiles, { baseSnapshot: snapshotB2 });
      assertPatchEquivalent(b2, overlayBFiles, { baseSnapshot: snapshotB2 });
      expect(cache.stats).toEqual(statsBeforeOverlays);
      expect(snapshotB2.repo.tasks).toBe(b2TasksRef);
      expect(snapshotB2.issues).toBe(b2Issues);
      expect(JSON.stringify(snapshotB2.repo)).toBe(b2Json);
      const freshB2Issues: Issue[] = [];
      const freshB2 = loadRepo(ROOT, freshB2Issues, undefined, undefined, new MemoryCheckout(ROOT, b2));
      expect(snapshotB2.repo).toEqual(freshB2);
      expect(snapshotB2.issues).toEqual(freshB2Issues);

      // B3: add a node sub-bucket record, delete a top-level review, modify governance, modify a finding + add review.
      const b3 = applyOps(b2, {
        put: [
          ["web/digests/DIG-000002.md", doc("DIG-000002")],
          ["governance/maintainers.yaml", "maintainers:\n  - id: 7\n    login: seven\n    since: '2026-01-01'\n    reason: r\n    granted_by: x\n"],
          ["findings/FND-000002/finding.md", doc("FND-000002", "B3 changed.")],
          ["findings/FND-000002/reviews/REV-000201.md", doc("REV-000201")],
        ],
        remove: ["reviews/REV-000001.md", "findings/FND-000001/evidence/repro.py"],
      });
      const missesBeforeB3 = cache.stats.misses;
      const r3 = assertPatchEquivalent(b2, b3, { baseSnapshot: snapshotB2, patchCache: cache, evictDeleted: true });
      // Cached record files changed: DIG-000002, FND-000002/finding.md, FND-000002/reviews/REV-000201.md.
      expect(cache.stats.misses - missesBeforeB3).toBe(3);
      snapshot = r3.patched;
      files = b3;
      expect(snapshot.repo.baselineCurrent).toBe("R0");
      expect(snapshot.repo.governance.maintainers.map((m) => m.id)).toEqual([7]);

      // The previous B2 snapshot remains unmutated after the B3 advance.
      expect(snapshotB2.repo.tasks).toBe(b2TasksRef);
      expect(JSON.stringify(snapshotB2.repo)).toBe(b2Json);
      expect(snapshotB2.issues).toBe(b2Issues);
      expect(snapshotB2.repo).toEqual(freshB2);
      expect(files["tasks/a-b/TASK-000003.md"]).toBe(BASE_TREE["tasks/a-b/TASK-000003.md"]);
    } finally {
      cache.close();
    }
  });

  it("handles collapse/restore of a full finding bundle whose finding.md is malformed or missing", () => {
    let tree = { ...BASE_TREE };
    let snapshot = buildRepoSnapshot(ROOT, new MemoryCheckout(ROOT, tree));
    // Replace FND-000002's finding.md with malformed content plus accompanying files.
    const malformed = applyOps(tree, {
      put: [
        ["findings/FND-000002/finding.md", "not front matter\n"],
        ["findings/FND-000002/reviews/REV-000200.md", "also malformed\n"],
      ],
    });
    let res = assertPatchEquivalent(tree, malformed, { baseSnapshot: snapshot });
    snapshot = res.patched;
    tree = malformed;
    expect(snapshot.repo.findings.map((b) => b.dir)).not.toContain("findings/FND-000002");
    expect(snapshot.issues.filter((i) => i.path.startsWith("findings/FND-000002/")).map((i) => i.path)).toEqual([
      "findings/FND-000002/finding.md",
    ]);
    const fixed = applyOps(tree, {
      put: [["findings/FND-000002/finding.md", doc("FND-000002", "Restored.")]],
    });
    res = assertPatchEquivalent(tree, fixed, { baseSnapshot: snapshot });
    expect(res.patched.repo.findings.map((b) => b.dir)).toContain("findings/FND-000002");
    expect(res.patched.issues.filter((i) => i.path.startsWith("findings/FND-000002/")).map((i) => i.path)).toEqual([
      "findings/FND-000002/reviews/REV-000200.md",
    ]);
  });
});

describe("compareWalkPath and compareGraphOrder", () => {
  it("matches DFS segment ordering", () => {
    expect(compareWalkPath("tasks/a/x.md", "tasks/a-b.md")).toBeLessThan(0);
    expect(compareWalkPath("tasks/a/x.md", "tasks/a.md")).toBeLessThan(0);
    expect(compareWalkPath("tasks/a/TASK-2.md", "tasks/a/TASK-2.md")).toBe(0);
    expect(compareWalkPath("tasks/a-b/TASK-2.md", "tasks/aa/TASK-3.md")).toBeLessThan(0);
    expect(compareWalkPath("tasks/TASK-000001.md", "tasks/a/TASK-000002.md")).toBeLessThan(0);
  });

  it("matches graph.ts/indexRepo traversal order", () => {
    const paths = [
      "findings/coverage/COV-1.md",
      "findings/FND-000001/decisions/DEC-1.md",
      "findings/FND-000001/reviews/REV-1.md",
      "findings/FND-000001/finding.md",
      "reviews/REV-9.md",
      "tasks/TASK-1.md",
      "baseline/R0/PIN-R0-a.md",
      "graveyard/GRV-1.md",
      "leads/LEAD-1.md",
      "decisions/DEC-9.md",
      "graph/concepts/CON-a.md",
      "web/digests/DIG-1.md",
    ];
    const sorted = [...paths].sort(compareGraphOrder);
    expect(sorted).toEqual([
      "baseline/R0/PIN-R0-a.md",
      "tasks/TASK-1.md",
      "findings/FND-000001/finding.md",
      "findings/FND-000001/reviews/REV-1.md",
      "findings/FND-000001/decisions/DEC-1.md",
      "reviews/REV-9.md",
      "decisions/DEC-9.md",
      "leads/LEAD-1.md",
      "graveyard/GRV-1.md",
      "graph/concepts/CON-a.md",
      "web/digests/DIG-1.md",
      "findings/coverage/COV-1.md",
    ]);
  });
});

function witnessFiles(witnessContent: string | undefined): Tree {
  const pin = pinRec();
  const finding = findingData("FND-000001", {
    evidence_receipts: [{
      claim: "Reproducer demonstrates the issue",
      pin_index: 0,
      method: "runner",
      result: "supports",
      limitations: "Single local run",
      evidence_path: "findings/FND-000001/evidence/repro.py",
    }],
  });
  const review = reviewRec("FND-000001", 2, "valid");
  const files: Tree = {
    [pin.path]: `---\n${stringify(pin.data)}---\nPin body.\n`,
    "findings/FND-000001/finding.md": `---\n${stringify(finding)}---\nFinding body.\n`,
    [review.path]: `---\n${stringify(review.data)}---\nReview body.\n`,
    "findings/FND-000001/evidence/repro.py": "print('ok')\n",
  };
  if (witnessContent !== undefined) files["findings/FND-000001/evidence/witness.json"] = witnessContent;
  return files;
}

function stripRoot(repo: RepoContent): Omit<RepoContent, "root"> {
  const { root: _root, ...rest } = repo;
  return rest;
}

function writeDiskTree(files: Tree): string {
  const dir = mkdtempSync(join(tmpdir(), "repo-snapshot-disk-"));
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  return dir;
}

describe("witness.json parity across disk and in-memory checkouts", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  const VALID_WITNESS = JSON.stringify({
    schema: "shrincs-witness/1",
    kind: "python",
    entry: "repro.py",
    pins: ["PIN-R0-bip"],
    expected_exit: 0,
    timeout_sec: 10,
  });

  for (const [name, witness] of [
    ["valid", VALID_WITNESS],
    ["malformed JSON", "{not valid json"],
    ["invalid entry", JSON.stringify({
      schema: "shrincs-witness/1",
      kind: "python",
      entry: "missing.py",
      pins: ["PIN-R0-bip"],
      expected_exit: 0,
      timeout_sec: 10,
    })],
  ] as const) {
    it(`loads ${name} witness identically from disk and in-memory checkout and validates without disk probe`, () => {
      const files = witnessFiles(witness);
      const dir = writeDiskTree(files);
      dirs.push(dir);
      const diskIssues: Issue[] = [];
      const diskRepo = loadRepo(dir, diskIssues);
      const memCheckout = new MemoryCheckout(ROOT, files);
      const memIssues: Issue[] = [];
      const memRepo = loadRepo(ROOT, memIssues, undefined, undefined, memCheckout);

      expect(memIssues).toEqual(diskIssues);
      expect(stripRoot(memRepo)).toEqual(stripRoot(diskRepo));
      const diskBundle = diskRepo.findings[0]!;
      const memBundle = memRepo.findings[0]!;
      expect(diskBundle.witnessRaw).toBe(witness);
      expect(memBundle.witnessRaw).toBe(witness);
      expect(diskBundle.witnessReadError).toBeUndefined();
      expect(memBundle.witnessReadError).toBeUndefined();
      // Non-enumerable: JSON serialization must match rust-api/src/checker's FindingBundle shape.
      expect(Object.prototype.hasOwnProperty.call(JSON.parse(JSON.stringify(diskBundle)), "witnessRaw")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(JSON.parse(JSON.stringify(memBundle)), "witnessRaw")).toBe(false);

      const diskValidation = validateContent(diskRepo, policy);
      const memValidation = validateContent(memRepo, policy);
      expect(memValidation).toEqual(diskValidation);
      if (name === "valid") expect(memValidation.filter((i) => i.rule.startsWith("witness."))).toEqual([]);
      if (name === "malformed JSON") {
        expect(memValidation.filter((i) => i.path.endsWith("/evidence/witness.json")).map((i) => i.rule)).toEqual(["witness.json"]);
      }
      if (name === "invalid entry") {
        expect(memValidation.filter((i) => i.path.endsWith("/evidence/witness.json")).map((i) => i.rule)).toContain("witness.entry-missing");
      }

      // Remove the disk file after loading: validation must still use the loaded witnessRaw (not an fs probe).
      rmSync(join(dir, "findings/FND-000001/evidence/witness.json"));
      expect(validateContent(diskRepo, policy)).toEqual(diskValidation);
    });
  }

  it("patches witness.json additions/modifications/deletions and witnessReadError identically to fresh loadRepo", () => {
    let tree = witnessFiles(VALID_WITNESS);
    let snapshot = buildRepoSnapshot(ROOT, new MemoryCheckout(ROOT, tree));
    const withoutWitness = applyOps(tree, { remove: ["findings/FND-000001/evidence/witness.json"] });
    let res = assertPatchEquivalent(tree, withoutWitness, { baseSnapshot: snapshot });
    expect(res.patched.repo.findings[0]!.witnessRaw).toBeUndefined();
    expect("witnessRaw" in res.patched.repo.findings[0]!).toBe(false);
    // Removing witness.json from disk after loading still produces no witness issues.
    expect(validateContent(res.patched.repo, policy).filter((i) => i.rule.startsWith("witness."))).toEqual([]);
    snapshot = res.patched;
    tree = withoutWitness;

    const readded = applyOps(tree, { put: [["findings/FND-000001/evidence/witness.json", "{bad json"]] });
    res = assertPatchEquivalent(tree, readded, { baseSnapshot: snapshot });
    expect(res.patched.repo.findings[0]!.witnessRaw).toBe("{bad json");
    expect(validateContent(res.patched.repo, policy).some((i) => i.rule === "witness.json")).toBe(true);
    snapshot = res.patched;
    tree = readded;

    // A read failure during overlay patch is recorded as witnessReadError and matches fresh loadRepo.
    const failure = "EACCES: simulated witness read failure";
    const nextTree = applyOps(tree, { put: [["findings/FND-000001/reviews/REV-000102.md", doc("REV-000102")]] });
    res = assertPatchEquivalent(tree, nextTree, {
      baseSnapshot: snapshot,
      nextCheckoutOptions: { failRead: { "findings/FND-000001/evidence/witness.json": failure } },
    });
    const bundle = res.patched.repo.findings[0]!;
    expect(bundle.witnessRaw).toBeUndefined();
    expect("witnessRaw" in bundle).toBe(false);
    expect(bundle.witnessReadError).toBe(failure);
    expect(validateContent(res.patched.repo, policy).some((i) => i.rule === "witness.read")).toBe(true);
  });
});
