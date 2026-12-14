// Baseline R1 (ADR 0021): re-anchored on the current spec and the deployed code, cut from the operator's audit.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFrontMatter, type PinFrontMatter, type RecordFile, type TaskFrontMatter } from "../../checker/src/index.ts";

const root = join(import.meta.dirname, "..", "..");
function loadRecords<F>(base: string, re: RegExp): RecordFile<F>[] {
  const out: RecordFile<F>[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(dir, ent.name);
      if (ent.isSymbolicLink() ? statSync(p).isDirectory() : ent.isDirectory()) walk(p);
      else if (re.test(ent.name)) {
        const rel = relative(root, p).split("\\").join("/");
        const { data, body } = parseFrontMatter(readFileSync(p, "utf8"), rel);
        out.push({ path: rel, data: data as unknown as F, body });
      }
    }
  };
  walk(base);
  return out;
}
const SEED_TASK_IDS = new Set(["TASK-000301", "TASK-000302", "TASK-000303", "TASK-000304", "TASK-000305"]);
interface TaskSummary {
  path: string;
  raw: string;
  data: { id: string; baseline?: string; pins?: { pin: string }[]; targets?: string[] };
}

function fastParseTask(rel: string, raw: string): TaskSummary | undefined {
  const norm = raw.replace(/\r\n/g, "\n");
  if (!norm.startsWith("---\n")) return undefined;
  const end = norm.indexOf("\n---", 4);
  if (end < 0) return undefined;
  const fm = norm.slice(4, end);
  const idMatch = /^id:\s*"?(TASK-\d+)"?\s*$/m.exec(fm);
  if (!idMatch || SEED_TASK_IDS.has(idMatch[1]!)) return undefined;
  const baseMatch = /^baseline:\s*"?([A-Za-z0-9_-]+)"?\s*$/m.exec(fm);
  if (/^pins:\s*\[/m.test(fm) && !/^pins:\s*\[\s*\]\s*$/m.test(fm)) return undefined;
  const pins: { pin: string }[] = [];
  for (const m of fm.matchAll(/^\s*-\s*pin:\s*"?([^"\n]+?)"?\s*$/gm)) pins.push({ pin: m[1]! });
  return { path: rel, raw, data: { id: idMatch[1]!, baseline: baseMatch?.[1], pins } };
}

function loadTasks(base: string): TaskSummary[] {
  const out: TaskSummary[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(dir, ent.name);
      if (ent.isSymbolicLink() ? statSync(p).isDirectory() : ent.isDirectory()) walk(p);
      else if (/^TASK-\d+\.md$/.test(ent.name)) {
        const rel = relative(root, p).split("\\").join("/");
        const raw = readFileSync(p, "utf8");
        const fast = fastParseTask(rel, raw);
        if (fast) out.push(fast);
        else {
          const { data } = parseFrontMatter(raw, rel);
          out.push({ path: rel, raw, data: data as unknown as TaskFrontMatter });
        }
      }
    }
  };
  walk(base);
  return out;
}

const repo = {
  baselineCurrent: readFileSync(join(root, "baseline", "CURRENT"), "utf8").trim(),
  pins: loadRecords<PinFrontMatter>(join(root, "baseline"), /^PIN-R\d+-.+\.md$/),
  tasks: loadTasks(join(root, "tasks")),
};
const r1 = new Map(repo.pins.filter((p) => p.data.baseline === "R1").map((p) => [p.data.key, p]));
const r0Keys = repo.pins.filter((p) => p.data.baseline === "R0").map((p) => p.data.key);
const pin = (k: string) => r1.get(k)!.data;
const MAIN = "4a01ad55578d83931ffa4b29f6a8931691725a12";

describe("baseline R1", () => {
  it("is current, keeps R0, and carries every R0 key except the retired bip-snapshot", () => {
    expect(repo.baselineCurrent).toBe("R1");
    expect(r0Keys).toHaveLength(29);
    for (const k of r0Keys) if (k !== "bip-snapshot") expect(r1.has(k), k).toBe(true);
    expect(r1.has("bip-snapshot")).toBe(false);
    for (const k of ["bip-pr", "net-node", "net-wallet", "net-miniscript", "net-explorer"]) expect(r1.has(k), k).toBe(true);
    expect(r1.size).toBe(33);
    for (const p of r1.values()) {
      expect(p.path).toBe(`baseline/R1/${p.data.id}.md`);
      expect(p.data.commit).toMatch(p.data.object_format === "sha256" ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/);
      expect(p.data.date_pinned).toBe("2026-12-11");
      expect(p.data.changed_since_previous, p.data.id).toBeTruthy();
    }
  });
  it("pins the canonical spec at 4a01ad5 with no unverified path, and the BIP PR head byte-identical where it should be", () => {
    for (const k of ["bip", "bip-impl", "bip-vectors"]) {
      expect(pin(k).commit).toBe(MAIN);
      expect(pin(k).bip_window).toBe(MAIN);
      expect(Object.values(pin(k).paths)).not.toContain("unverified");
    }
    expect(Object.keys(pin("bip-vectors").paths)).toEqual(expect.arrayContaining(["tools/gen_test_vectors.py", "vectors/keygen.csv.fp", "vectors/signatures_valid.csv.fp"]));
    const pr = pin("bip-pr");
    expect(pr.commit).toBe("7bfbd444c4dd8b3899413509b4c0fec5a5c3a1de");
    expect(pr.upstream_pr).toBe("bitcoin/bips PR 2407");
    expect(pr.paths["bip-XXXX/impl/shrincs.py"]).toBe(pin("bip-impl").paths["impl/shrincs.py"]);
    expect(pr.paths["bip-XXXX/docs/state.md"]).toBe(pin("bip").paths["docs/state.md"]);
    expect(pr.paths["bip-XXXX.md"]).not.toBe(pin("bip").paths["SHRINCS.md"]);
  });
  it("adds the as-deployed lane with the spec commit each implements", () => {
    for (const k of ["net-node", "net-wallet", "net-miniscript", "net-explorer"]) {
      expect(pin(k).lane).toBe("as-deployed");
      expect(pin(k).repo.startsWith("shrincsnet/")).toBe(true);
      expect(pin(k).branch).toBeTruthy();
      expect(Object.values(pin(k).paths)).not.toContain("unverified");
    }
    expect(pin("net-node").bip_window).toBe("f6ec72bce4835a4b881a759c464c34c1aeb6d7a8");
    expect(pin("net-wallet").bip_window).toBe("ab78e53e09736576adc53a76a0e6aa0efbc8b6b7");
    for (const p of ["src/crypto/shrincs.cpp", "src/crypto/p521.cpp", "src/script/p2mr.cpp", "src/script/interpreter.cpp", "src/policy/policy.cpp", "doc/p2mr-pqc.md", "test/functional/feature_p2mr.py", "src/test/data/shrincs_vectors.json"]) {
      expect(pin("net-node").paths[p], p).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(Object.keys(pin("net-wallet").paths).some((p) => p.startsWith("crates/shrincs/src/"))).toBe(true);
  });
  it("fills in R0 unverified blobs, moves related work, and marks the Lean pins as on open PRs", () => {
    expect(Object.values(pin("csm").paths)).not.toContain("unverified");
    expect(pin("csm").paths["leaf-version-0xc2.mediawiki"]).toBe("701b3eb5335dc2b1be1ab1397e676b8cb4a7bc3aa54e2603c859f1963c4a8ebb");
    expect(Object.values(pin("libshrincs").paths)).not.toContain("unverified");
    expect(pin("rel-ff").commit).toBe("5d977118e6d6629b46dfd205d32a4c7fc0fc35d0");
    expect(pin("rel-golf").commit).toBe("248bc2094066e6566975fd8dfd486af571b9af6d");
    for (const k of ["sa-lean-1", "sa-lean-2"]) expect(pin(k).upstream_state).toBe("on open upstream PR, unmerged");
  });
  it("publishes a spec-version map whose chain matches the pins and counts", () => {
    const sv = JSON.parse(readFileSync(join(root, "baseline/R1/spec-versions.json"), "utf8")) as { chain: { commit: string; used_by: string[]; commits_to_next: number | null; commits_behind_r1: number }[] };
    expect(sv.chain.map((c) => c.commit.slice(0, 7))).toEqual(["ab78e53", "f6ec72b", "5a6878a", "4a01ad5"]);
    expect(sv.chain.map((c) => c.commits_to_next)).toEqual([39, 27, 50, null]);
    sv.chain.forEach((c, i) => expect(c.commits_behind_r1).toBe(sv.chain.slice(i, -1).reduce((n, x) => n + (x.commits_to_next ?? 0), 0)));
    const ids = new Set(repo.pins.map((p) => p.data.id));
    for (const c of sv.chain) for (const id of c.used_by) expect(ids.has(id), id).toBe(true);
  });
  it("never writes owner/repo#N references (protocol F5)", () => {
    for (const p of r1.values()) expect(readFileSync(join(root, p.path), "utf8"), p.path).not.toMatch(/(?<![\w/.-])[A-Za-z0-9][\w.-]*\/[\w.-]+#\d+(?!\w)/);
  });
});

describe("R1 seed tasks from the audit (LEAD-A..E and the re-pin)", () => {
  // Renumbered from TASK-000116..120 in session 10b (ADR 0026): the live API had issued those IDs to synthetic tasks.
  // TASK-000121 (the re-pin) was done by the R1 board and removed.
  const SEED_IDS = ["TASK-000301", "TASK-000302", "TASK-000303", "TASK-000304", "TASK-000305"];
  const seeds = repo.tasks.filter((t) => SEED_IDS.includes(t.data.id));
  it("are five approval-gated tasks on R1 that cite R1 pins only", () => {
    expect(seeds.map((t) => t.data.id).sort()).toEqual(SEED_IDS);
    for (const t of seeds) {
      expect(t.data.baseline).toBe("R1");
      for (const p of t.data.pins ?? []) expect(String(p.pin)).toMatch(/^PIN-R1-/);
    }
    expect(repo.tasks.find((t) => t.data.id === "TASK-000301")?.data.targets).toContain("PIN-R1-net-node");
  });
  it("never put contact with anyone upstream into a task", () => {
    for (const t of seeds) expect(readFileSync(join(root, t.path), "utf8"), t.path).not.toMatch(/\b(contact|reach out|notify|email|mailing list|comment on)\b/i);
  });
});

describe("R1 board (session 10b, ADR 0026)", () => {
  const n = (id: string) => Number(id.slice(5));
  it("uses no task ID the live API issued to synthetic tasks (TASK-000116..300)", () => {
    for (const t of repo.tasks) expect(n(t.data.id) <= 115 || n(t.data.id) >= 301, t.data.id).toBe(true);
  });
  it("re-pins or supersedes every R0 seed task, and R1 tasks cite R1 pins only", () => {
    const r1 = repo.tasks.filter((t) => t.data.baseline === "R1");
    for (const t of r1) for (const p of t.data.pins ?? []) expect(String(p.pin), t.data.id).toMatch(/^PIN-R1-/);
    expect(r1.length).toBeGreaterThanOrEqual(165);
  });
  it("opens every new task with a one-line question and keeps contact out", () => {
    for (const t of repo.tasks.filter((x) => n(x.data.id) >= 306)) {
      const body = t.raw;
      expect(body, t.path).toMatch(/\n\*\*Question:\*\* [^\n]+\?\n/);
      expect(body, t.path).not.toMatch(/\b(contact|reach out|notify|email|mailing list|comment on)\b/i);
    }
  });
});
