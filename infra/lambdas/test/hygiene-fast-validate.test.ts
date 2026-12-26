// WS4: end-to-end hygiene fast validation — warm BaseArchiveCache advance, RepoSnapshot overlay,
// BaseValidationIndex scoped validateContent, witness.json parity, follow-up tree rules, concurrency, merge groups, fallbacks.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vitest";
import type { Issue } from "../../../checker/src/issues.ts";
import { loadGovernance, loadRepo } from "../../../checker/src/loader.ts";
import { loadPolicy, type Policy } from "../../../checker/src/policy.ts";
import { SimilarTexts, followUpPolicy, similar } from "../../../checker/src/follow-ups.ts";
import { validateContent } from "../../../checker/src/validate.ts";
import {
  HeadTrees,
  StepTimes,
  TreeValidation,
  keepTreeIssues,
  scopeKeyFor,
  validateMergeTreeEffect,
  type TrustedConfig,
} from "../hygiene/adapters.ts";
import type { GitHubClient } from "../lib/github.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;
const FIXTURE = join(ROOT, "tests", "fixtures", "content");
const REPO = "shrincsnet/shrincs.review";
const DATE = "2026-12-20";

const sha = (c: string) => c.repeat(40);
const BASE1 = sha("1");
const BASE2 = sha("2");
const BASE3 = sha("3");
const MERGE1 = sha("a");
const MERGE2 = sha("b");
const MERGE3 = sha("c");
const MERGE4 = sha("d");
const GROUP = sha("9");
const HEAD1 = sha("4");
const HEAD2 = sha("5");
const HEAD3 = sha("6");
const HEAD4 = sha("7");

const scratchDirs: string[] = [];
function makeScratch(prefix = "hygiene-fast-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (scratchDirs.length) rmSync(scratchDirs.pop()!, { recursive: true, force: true });
});

function walkFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walkFiles(p) : [p];
  });
}

function fixtureFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const abs of walkFiles(FIXTURE)) out[relative(FIXTURE, abs).replaceAll("\\", "/")] = readFileSync(abs, "utf8");
  return out;
}

function applyDelta(base: Record<string, string>, changes: Record<string, string | null>): Record<string, string> {
  const out = { ...base };
  for (const [path, value] of Object.entries(changes)) {
    if (value === null) delete out[path];
    else out[path] = value;
  }
  return out;
}

function makeTarGz(files: Record<string, string>): ReadableStream<Uint8Array> {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const header = Buffer.alloc(512);
    header.write(`repo/${name}`, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  const gz = gzipSync(Buffer.concat(blocks));
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(gz));
      controller.close();
    },
  });
}

let realPolicyCache: Policy | undefined;
let realGovernanceCache: TrustedConfig["governance"] | undefined;
function makeTrusted(policy?: Policy): TrustedConfig {
  realPolicyCache ??= loadPolicy(ROOT);
  realGovernanceCache ??= loadGovernance(ROOT);
  return { sha: sha("f"), policy: policy ?? realPolicyCache, governance: realGovernanceCache };
}

function writeTree(tree: Record<string, string>): string {
  const root = makeScratch("hygiene-ref-");
  for (const [path, content] of Object.entries(tree)) {
    const abs = join(root, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

/** Reference: full disk loadRepo + unscoped validateContent, filtered by keepTreeIssues (same memo clock/semantics). */
function referenceIssues(tree: Record<string, string>, trusted: TrustedConfig, paths: readonly string[]): Issue[] {
  const root = writeTree(tree);
  const issues: Issue[] = [];
  const repo = loadRepo(root, issues);
  repo.governance = trusted.governance;
  const now = new Date(`${DATE}T00:00:00Z`);
  issues.push(...validateContent(repo, trusted.policy, { submissionDate: DATE, now }));
  return keepTreeIssues(issues, [...paths]);
}

type Entry =
  | { mode: number; object: { byteSize: number; isBinary: boolean; isTruncated: boolean; text: string | null } | { __typename: string } | null }
  | null;

function blobEntry(text: string): Entry {
  return {
    mode: 0o100644,
    object: { byteSize: Buffer.byteLength(text, "utf8"), isBinary: false, isTruncated: false, text },
  };
}

interface Hooks {
  compareError?: (base: string, head: string) => Error | undefined;
  graphqlError?: (oid: string, paths: readonly string[]) => Error | undefined;
  graphqlEntry?: (oid: string, path: string, text: string) => Entry | undefined;
}

function diffFiles(from: Record<string, string>, to: Record<string, string>): {
  status: string;
  filename: string;
  previous_filename?: string;
}[] {
  const out: { status: string; filename: string; previous_filename?: string }[] = [];
  const removed: string[] = [];
  const added: string[] = [];
  for (const p of Object.keys(from)) if (!(p in to)) removed.push(p);
  for (const p of Object.keys(to)) if (!(p in from)) added.push(p);
  for (const p of Object.keys(from)) if (p in to && from[p] !== to[p]) out.push({ status: "modified", filename: p });
  // Content-identical remove/add pairs are reported as renames (as GitHub's compare does).
  const addedUsed = new Set<string>();
  for (const prev of removed) {
    const match = added.find((p) => !addedUsed.has(p) && from[prev] === to[p]);
    if (match) {
      addedUsed.add(match);
      out.push({ status: "renamed", filename: match, previous_filename: prev });
    } else {
      out.push({ status: "removed", filename: prev });
    }
  }
  for (const p of added) if (!addedUsed.has(p)) out.push({ status: "added", filename: p });
  return out;
}

function createGitHub(opts: {
  trees: Record<string, Record<string, string>>;
  order?: readonly string[];
}) {
  const commits = new Map<string, Record<string, string>>(Object.entries(opts.trees));
  const orderIndex = new Map<string, number>();
  (opts.order ?? []).forEach((s, i) => orderIndex.set(s, i));
  const merges = new Map<number, { mergeSha: string; headSha: string; baseSha: string }>();
  const downloads: string[] = [];
  const compareCalls: { base: string; head: string }[] = [];
  const graphqlCalls: { oid: string; paths: string[]; query: string }[] = [];
  const hooks: Hooks = {};

  const gh = {
    repo: REPO,
    async getPr(number: number) {
      const m = merges.get(number);
      if (!m) throw new Error(`unknown PR ${number}`);
      return {
        number,
        state: "open",
        title: "t",
        body: "",
        changed_files: 1,
        user: { id: 42, login: "alice" },
        head: { sha: m.headSha, ref: "t/TASK-000001/5/FND-000005", repo: { full_name: REPO } },
        base: { sha: m.baseSha, ref: "main" },
        labels: [],
        mergeable: true,
        merge_commit_sha: m.mergeSha,
      };
    },
    async getCommitParents(mergeSha: string) {
      const m = [...merges.values()].find((x) => x.mergeSha === mergeSha);
      return m ? [m.baseSha, m.headSha] : [];
    },
    async compareCommits(base: string, head: string) {
      compareCalls.push({ base, head });
      const err = hooks.compareError?.(base, head);
      if (err) throw err;
      if (base === head) {
        return { status: "identical", ahead_by: 0, behind_by: 0, total_commits: 0, commits: [], files: [] };
      }
      const ib = orderIndex.get(base);
      const ih = orderIndex.get(head);
      const baseTree = commits.get(base);
      const headTree = commits.get(head);
      if (ib === undefined || ih === undefined || !baseTree || !headTree) {
        return { status: "diverged", ahead_by: 1, behind_by: 1, total_commits: 2, commits: [], files: [] };
      }
      const distance = Math.abs(ih - ib);
      if (ih > ib) {
        // Like GitHub: the file list stops at 300 for the whole comparison; the commits are listed oldest first,
        // each with its parent on the `order` line.
        const order = opts.order ?? [];
        const files = diffFiles(baseTree, headTree);
        return {
          status: "ahead", ahead_by: distance, behind_by: 0, total_commits: distance,
          commits: order.slice(ib + 1, ih + 1).map((c, k) => ({ sha: c, commit: { message: "m" }, parents: [{ sha: order[ib + k]! }] })),
          files: files.length > 300 ? files.slice(0, 300) : files,
        };
      }
      return {
        status: "behind", ahead_by: 0, behind_by: distance, total_commits: distance, commits: [],
        files: diffFiles(headTree, baseTree),
      };
    },
    graphqlEffect(query: string, variables: Record<string, unknown> = {}) {
      const oid = String(variables.oid);
      const paths: string[] = [];
      for (let i = 0; ; i++) {
        const p = variables[`p${i}`];
        if (typeof p !== "string") break;
        paths.push(p);
      }
      graphqlCalls.push({ oid, paths, query });
      const err = hooks.graphqlError?.(oid, paths);
      if (err) return Effect.fail(err);
      const tree = commits.get(oid);
      if (!tree) return Effect.succeed({ repository: { object: null } });
      const object: Record<string, Entry> = {};
      paths.forEach((p, i) => {
        const text = tree[p];
        if (text === undefined) object[`f${i}`] = null;
        else object[`f${i}`] = hooks.graphqlEntry?.(oid, p, text) ?? blobEntry(text);
      });
      return Effect.succeed({ repository: { object } });
    },
    async downloadArchive(targetSha: string) {
      downloads.push(targetSha);
      const tree = commits.get(targetSha);
      if (!tree) throw new Error(`unexpected archive download ${targetSha}`);
      return { body: makeTarGz(tree) };
    },
  } as unknown as GitHubClient;

  return { gh, commits, orderIndex, merges, downloads, compareCalls, graphqlCalls, hooks };
}

const baseFindingTemplate = readFileSync(join(FIXTURE, "findings", "FND-000002", "finding.md"), "utf8");
const baseTaskTemplate = readFileSync(join(FIXTURE, "tasks", "TASK-000002.md"), "utf8");

function findingRecord(
  id: string,
  opts: { created?: string; title?: string; author?: number; followUps?: { title: string; question: string }[] } = {},
): string {
  let text = baseFindingTemplate;
  text = text.replace("id: FND-000002", `id: ${id}`);
  text = text.replace("title: Two readings of the length check disagree", `title: ${JSON.stringify(opts.title ?? `Unique finding ${id}`)}`);
  text = text.replace("created: 2026-12-01", `created: ${opts.created ?? "2026-12-01"}`);
  text = text.replace("lease: LSE-000002", `lease: LSE-${id.slice(4)}`);
  if (opts.author !== undefined) {
    text = text.replace("authors:\n  - 9000005", `authors:\n  - ${opts.author}`);
  }
  if (opts.followUps?.length) {
    const block = opts.followUps.map((f) =>
      `  - title: ${JSON.stringify(f.title)}\n    question: ${JSON.stringify(f.question)}\n    why: Fixture follow-up.\n    targets:\n      - SPC-shrincs-overview`,
    ).join("\n");
    text = text.replace("task: unsolicited-finding", `task: unsolicited-finding\nfollow_ups:\n${block}`);
  }
  return text;
}

function taskRecord(id: string, opts: { created?: string; title?: string } = {}): string {
  let text = baseTaskTemplate;
  text = text.replace("id: TASK-000002", `id: ${id}`);
  text = text.replace("title: Write negative vectors for malformed signature lengths", `title: ${JSON.stringify(opts.title ?? `Unique task ${id}`)}`);
  text = text.replace("created: 2026-12-01", `created: ${opts.created ?? "2026-12-01"}`);
  return text;
}

const VALID_WITNESS = JSON.stringify({
  schema: "shrincs-witness/1",
  kind: "python",
  entry: "demo.py",
  pins: ["PIN-R0-bip"],
  expected_exit: 0,
  timeout_sec: 10,
});

describe("hygiene fast validation end-to-end", () => {
  it("SimilarTexts matches similar() when a query repeats an unseen token", () => {
    const p = followUpPolicy(makeTrusted().policy);
    const earlier = "Compute exact 521-bit SEA order #E(-b_191) for S_191 to test whether #E(-b_191) / 3 is prime (h = 3)";
    const later = "Compute exact 521-bit SEA order #E(-b_276) for S_276 to test whether #E(-b_276) / 2 is prime (h = 2)";
    const index = new SimilarTexts(p);
    index.add(0, earlier);
    const owners: number[] = [];
    index.forEachSimilarOwner(later, (owner) => owners.push(owner));
    expect(similar(earlier, later, p)).toBe(true);
    expect(owners).toEqual([0]);
  });

  it("cold base load, warm PRs, ahead base advance with rename/delete and one tarball total", async () => {
    const base1 = fixtureFiles();
    const trusted = makeTrusted();
    const base2 = applyDelta(base1, {
      "tasks/TASK-000010.md": taskRecord("TASK-000010", { title: "Base advance task ten" }),
      "tasks/TASK-000005.md": null,
      "tasks/TASK-000078.md": base1["tasks/TASK-000005.md"]!,
      "graveyard/GRV-000001.md": null,
    });
    const h = createGitHub({ trees: { [BASE1]: base1, [BASE2]: base2 }, order: [BASE1, BASE2] });

    const pr1Changes = { "findings/FND-000010/finding.md": findingRecord("FND-000010") };
    h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE1 });
    h.commits.set(MERGE1, applyDelta(base1, pr1Changes));

    const pr2Changes = {
      "findings/FND-000011/finding.md": findingRecord("FND-000011"),
      "tasks/TASK-000010.md": null,
      "tasks/TASK-000011.md": taskRecord("TASK-000011", { title: "PR renamed task eleven" }),
    };
    h.merges.set(2, { mergeSha: MERGE2, headSha: HEAD2, baseSha: BASE2 });
    h.commits.set(MERGE2, applyDelta(base2, pr2Changes));

    const scratch = makeScratch();
    const times = new StepTimes(() => 0);
    const trees = new HeadTrees(h.gh, scratch, undefined, times);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      const paths1 = ["findings/FND-000010/finding.md"];
      const got1 = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, paths1, { memo }),
      );
      expect(got1).toEqual(referenceIssues(applyDelta(base1, pr1Changes), trusted, paths1));
      expect(h.downloads).toEqual([BASE1]);

      const paths2 = ["findings/FND-000011/finding.md", "tasks/TASK-000011.md"];
      const got2 = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 2, head_sha: HEAD2 }, paths2, {
          memo,
          overlayPaths: ["findings/FND-000011/finding.md", "tasks/TASK-000010.md", "tasks/TASK-000011.md"],
        }),
      );
      expect(got2).toEqual(referenceIssues(applyDelta(base2, pr2Changes), trusted, paths2));
      expect(h.downloads).toEqual([BASE1]);
      expect(memo.baseArchives.sha).toBe(BASE2);
      expect(times.report().base_archive_advance).toBe(1);
      expect(times.report().base_tree_overlay).toBe(2);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("behind PR on an older base uses the warm newer cache with zero extra downloads and exact parity", async () => {
    const base1 = fixtureFiles();
    const base2 = applyDelta(base1, {
      "tasks/TASK-000010.md": taskRecord("TASK-000010", { title: "Warm newer base task" }),
    });
    const trusted = makeTrusted();
    const h = createGitHub({ trees: { [BASE1]: base1, [BASE2]: base2 }, order: [BASE1, BASE2] });

    const warmChanges = { "findings/FND-000020/finding.md": findingRecord("FND-000020") };
    h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE2 });
    h.commits.set(MERGE1, applyDelta(base2, warmChanges));

    const behindChanges = { "findings/FND-000021/finding.md": findingRecord("FND-000021") };
    h.merges.set(2, { mergeSha: MERGE2, headSha: HEAD2, baseSha: BASE1 });
    h.commits.set(MERGE2, applyDelta(base1, behindChanges));

    const scratch = makeScratch();
    const times = new StepTimes(() => 0);
    const trees = new HeadTrees(h.gh, scratch, undefined, times);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      const warmPaths = ["findings/FND-000020/finding.md"];
      const warm = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, warmPaths, { memo }),
      );
      expect(warm).toEqual(referenceIssues(applyDelta(base2, warmChanges), trusted, warmPaths));
      expect(h.downloads).toEqual([BASE2]);
      expect(memo.baseArchives.sha).toBe(BASE2);

      const behindPaths = ["findings/FND-000021/finding.md"];
      const behind = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 2, head_sha: HEAD2 }, behindPaths, { memo }),
      );
      expect(behind).toEqual(referenceIssues(applyDelta(base1, behindChanges), trusted, behindPaths));
      expect(h.downloads).toEqual([BASE2]);
      expect(memo.baseArchives.sha).toBe(BASE2);
      expect(times.report().base_archive_behind).toBe(1);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("matches disk witness.json parity for valid and invalid manifests in PR overlays", async () => {
    const base = fixtureFiles();
    const trusted = makeTrusted();
    const h = createGitHub({ trees: { [BASE1]: base }, order: [BASE1] });

    const validChanges = {
      "findings/FND-000030/finding.md": findingRecord("FND-000030"),
      "findings/FND-000030/evidence/demo.py": "print('ok')\n",
      "findings/FND-000030/evidence/witness.json": VALID_WITNESS,
    };
    h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE1 });
    h.commits.set(MERGE1, applyDelta(base, validChanges));

    const invalidChanges = {
      "findings/FND-000031/finding.md": findingRecord("FND-000031"),
      "findings/FND-000031/evidence/witness.json": "{not json",
    };
    h.merges.set(2, { mergeSha: MERGE2, headSha: HEAD2, baseSha: BASE1 });
    h.commits.set(MERGE2, applyDelta(base, invalidChanges));

    const scratch = makeScratch();
    const trees = new HeadTrees(h.gh, scratch);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      const validPaths = Object.keys(validChanges);
      const validGot = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, validPaths, { memo }),
      );
      expect(validGot).toEqual(referenceIssues(applyDelta(base, validChanges), trusted, validPaths));
      expect(validGot.filter((i) => i.path.endsWith("/evidence/witness.json"))).toEqual([]);

      const invalidPaths = Object.keys(invalidChanges);
      const invalidGot = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 2, head_sha: HEAD2 }, invalidPaths, { memo }),
      );
      expect(invalidGot).toEqual(referenceIssues(applyDelta(base, invalidChanges), trusted, invalidPaths));
      expect(invalidGot.some((i) => i.path === "findings/FND-000031/evidence/witness.json" && i.rule === "witness.json")).toBe(true);
      expect(h.downloads).toEqual([BASE1]);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("matches back-dated follow-up duplicate and rate-limit overflow landing on unchanged files", async () => {
    const base = fixtureFiles();
    const real = makeTrusted();
    const tightPolicy = {
      ...real.policy,
      rates: {
        ...real.policy.rates,
        follow_ups: {
          ...(real.policy.rates as unknown as Record<string, unknown>).follow_ups as object,
          per_person_window: 1,
        },
      },
    } as Policy;
    const trusted = makeTrusted(tightPolicy);
    const h = createGitHub({ trees: { [BASE1]: base }, order: [BASE1] });

    const changes = {
      "findings/FND-000000/finding.md": findingRecord("FND-000000", {
        created: "2026-11-20",
        author: 9000007,
        title: "Does the hot-backup path re-arm the stateless fallback after restore?",
        followUps: [{ title: "Unique extra follow-up nine", question: "Unique extra question nine?" }],
      }),
    };
    h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE1 });
    h.commits.set(MERGE1, applyDelta(base, changes));

    const scratch = makeScratch();
    const trees = new HeadTrees(h.gh, scratch);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      const paths = ["findings/FND-000000/finding.md"];
      const got = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, paths, { memo }),
      );
      const ref = referenceIssues(applyDelta(base, changes), trusted, paths);
      expect(got).toEqual(ref);
      expect(ref.some((i) => i.rule === "follow-up.duplicate" && i.path === "findings/FND-000001/finding.md")).toBe(true);
      expect(ref.some((i) => i.rule === "follow-up.rate-limit" && !paths.includes(i.path))).toBe(true);
      expect(h.downloads).toEqual([BASE1]);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("matches FOLLOW_UP_TREE_RULES parity for a task-deletion PR with empty output paths", async () => {
    const base = fixtureFiles();
    const withTask = applyDelta(base, {
      "tasks/TASK-000099.md": taskRecord("TASK-000099", {
        created: "2026-11-28",
        title: "Does the hot-backup path re-arm the stateless fallback after restore?",
      }),
    });
    const trusted = makeTrusted();
    const h = createGitHub({ trees: { [BASE1]: withTask }, order: [BASE1] });
    const changes = { "tasks/TASK-000099.md": null };
    h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE1 });
    h.commits.set(MERGE1, applyDelta(withTask, changes));

    const scratch = makeScratch();
    const trees = new HeadTrees(h.gh, scratch);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      const baseRef = referenceIssues(withTask, trusted, []);
      expect(baseRef.some((i) => i.rule === "follow-up.duplicate" && i.path === "findings/FND-000001/finding.md")).toBe(true);
      const got = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, [], {
          memo,
          overlayPaths: ["tasks/TASK-000099.md"],
        }),
      );
      expect(got).toEqual(referenceIssues(applyDelta(withTask, changes), trusted, []));
      expect(got.some((i) => i.rule === "follow-up.duplicate" && i.path === "findings/FND-000001/finding.md")).toBe(false);
      expect(h.downloads).toEqual([BASE1]);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("serializes concurrent validateMergeTreeEffect calls across BASE1/BASE2/BASE3 with exact results", async () => {
    const base1 = fixtureFiles();
    const base2 = applyDelta(base1, { "tasks/TASK-000010.md": taskRecord("TASK-000010", { title: "Base2 task" }) });
    const base3 = applyDelta(base2, { "tasks/TASK-000011.md": taskRecord("TASK-000011", { title: "Base3 task" }) });
    const trusted = makeTrusted();
    const h = createGitHub({
      trees: { [BASE1]: base1, [BASE2]: base2, [BASE3]: base3 },
      order: [BASE1, BASE2, BASE3],
    });
    const specs = [
      { n: 1, head: HEAD1, merge: MERGE1, base: BASE1, baseTree: base1, path: "findings/FND-000040/finding.md", id: "FND-000040" },
      { n: 2, head: HEAD2, merge: MERGE2, base: BASE2, baseTree: base2, path: "findings/FND-000041/finding.md", id: "FND-000041" },
      { n: 3, head: HEAD3, merge: MERGE3, base: BASE3, baseTree: base3, path: "findings/FND-000042/finding.md", id: "FND-000042" },
    ];
    for (const s of specs) {
      h.merges.set(s.n, { mergeSha: s.merge, headSha: s.head, baseSha: s.base });
      h.commits.set(s.merge, applyDelta(s.baseTree, { [s.path]: findingRecord(s.id) }));
    }
    const scratch = makeScratch();
    const times = new StepTimes(() => 0);
    const trees = new HeadTrees(h.gh, scratch, undefined, times);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      const results = await Promise.all(
        specs.map((s) =>
          Effect.runPromise(
            validateMergeTreeEffect(h.gh, trees, trusted, { number: s.n, head_sha: s.head }, [s.path], { memo }),
          ),
        ),
      );
      for (let i = 0; i < specs.length; i++) {
        const s = specs[i]!;
        expect(results[i]).toEqual(referenceIssues(applyDelta(s.baseTree, { [s.path]: findingRecord(s.id) }), trusted, [s.path]));
      }
      expect(h.downloads).toHaveLength(1);
      expect(memo.baseArchives.sha).toBe(BASE3);
      const rep = times.report();
      expect((rep.base_archive_advance ?? 0) + (rep.base_archive_behind ?? 0) + (rep.base_archive_identical ?? 0)).toBe(2);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("merge_group groupSha advances from warm BASE2 without downloads or overwriting the warm main base", async () => {
    const base1 = fixtureFiles();
    const base2 = applyDelta(base1, { "tasks/TASK-000010.md": taskRecord("TASK-000010", { title: "Warm base2 task" }) });
    const groupTree = applyDelta(base2, {
      "findings/FND-000050/finding.md": findingRecord("FND-000050"),
    });
    const trusted = makeTrusted();
    const h = createGitHub({
      trees: { [BASE1]: base1, [BASE2]: base2, [GROUP]: groupTree },
      order: [BASE1, BASE2, GROUP],
    });
    const warmChanges = { "findings/FND-000051/finding.md": findingRecord("FND-000051") };
    h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE2 });
    h.commits.set(MERGE1, applyDelta(base2, warmChanges));

    const scratch = makeScratch();
    const times = new StepTimes(() => 0);
    const trees = new HeadTrees(h.gh, scratch, undefined, times);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      const warmPaths = ["findings/FND-000051/finding.md"];
      const warm = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, warmPaths, { memo }),
      );
      expect(warm).toEqual(referenceIssues(applyDelta(base2, warmChanges), trusted, warmPaths));
      expect(h.downloads).toEqual([BASE2]);

      const groupPaths = ["findings/FND-000050/finding.md"];
      const got = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, groupPaths, { memo, groupSha: GROUP }),
      );
      expect(got).toEqual(referenceIssues(groupTree, trusted, groupPaths));
      expect(h.downloads).toEqual([BASE2]);
      expect(memo.baseArchives.sha).toBe(BASE2);
      expect(times.report().base_tree_overlay).toBe(2);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("falls back to the full tarball on compare failure, GraphQL truncation/binary, and merge overlay failure", async () => {
    const base1 = fixtureFiles();
    const base2 = applyDelta(base1, { "tasks/TASK-000010.md": taskRecord("TASK-000010", { title: "Base2 fallback task" }) });
    const base3 = applyDelta(base2, { "tasks/TASK-000011.md": taskRecord("TASK-000011", { title: "Base3 fallback task" }) });
    const trusted = makeTrusted();
    const h = createGitHub({
      trees: { [BASE1]: base1, [BASE2]: base2, [BASE3]: base3 },
      order: [BASE1, BASE2, BASE3],
    });
    const pr1Changes = { "findings/FND-000060/finding.md": findingRecord("FND-000060") };
    const pr2Changes = { "findings/FND-000061/finding.md": findingRecord("FND-000061") };
    const pr3Changes = { "findings/FND-000062/finding.md": findingRecord("FND-000062") };
    const pr4Changes = { "findings/FND-000063/finding.md": findingRecord("FND-000063") };
    h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE1 });
    h.commits.set(MERGE1, applyDelta(base1, pr1Changes));
    h.merges.set(2, { mergeSha: MERGE2, headSha: HEAD2, baseSha: BASE2 });
    h.commits.set(MERGE2, applyDelta(base2, pr2Changes));
    h.merges.set(3, { mergeSha: MERGE3, headSha: HEAD3, baseSha: BASE3 });
    h.commits.set(MERGE3, applyDelta(base3, pr3Changes));
    h.merges.set(4, { mergeSha: MERGE4, headSha: HEAD4, baseSha: BASE3 });
    h.commits.set(MERGE4, applyDelta(base3, pr4Changes));

    const scratch = makeScratch();
    const trees = new HeadTrees(h.gh, scratch);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      const p1 = ["findings/FND-000060/finding.md"];
      const got1 = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, p1, { memo }),
      );
      expect(got1).toEqual(referenceIssues(applyDelta(base1, pr1Changes), trusted, p1));
      expect(h.downloads).toEqual([BASE1]);

      // Base advance compare fails -> full tarball BASE2.
      h.hooks.compareError = (base, head) => (base === BASE1 && head === BASE2 ? new Error("compare failed") : undefined);
      const p2 = ["findings/FND-000061/finding.md"];
      const got2 = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 2, head_sha: HEAD2 }, p2, { memo }),
      );
      expect(got2).toEqual(referenceIssues(applyDelta(base2, pr2Changes), trusted, p2));
      expect(h.downloads).toEqual([BASE1, BASE2]);
      expect(memo.baseArchives.sha).toBe(BASE2);
      h.hooks.compareError = undefined;

      // Base advance GraphQL returns a binary entry -> fail closed to full tarball BASE3.
      h.hooks.graphqlEntry = (oid, _path, text) =>
        oid === BASE3 ? { mode: 0o100644, object: { byteSize: text.length, isBinary: true, isTruncated: false, text: null } } : undefined;
      const p3 = ["findings/FND-000062/finding.md"];
      const got3 = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 3, head_sha: HEAD3 }, p3, { memo }),
      );
      expect(got3).toEqual(referenceIssues(applyDelta(base3, pr3Changes), trusted, p3));
      expect(h.downloads).toEqual([BASE1, BASE2, BASE3]);
      expect(memo.baseArchives.sha).toBe(BASE3);
      h.hooks.graphqlEntry = undefined;

      // Merge overlay GraphQL returns a binary entry -> fail closed to the merge tarball.
      h.hooks.graphqlEntry = (oid) =>
        oid === MERGE4 ? { mode: 0o100644, object: { byteSize: 3, isBinary: true, isTruncated: false, text: null } } : undefined;
      const p4 = ["findings/FND-000063/finding.md"];
      const got4 = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 4, head_sha: HEAD4 }, p4, { memo }),
      );
      expect(got4).toEqual(referenceIssues(applyDelta(base3, pr4Changes), trusted, p4));
      expect(h.downloads).toEqual([BASE1, BASE2, BASE3, MERGE4]);
      // The warm base is dropped before the whole merge tree loads, so the two never share the 10 GB.
      expect(memo.baseArchives.sha).toBeUndefined();
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  describe("deltas over GitHub's 300-file compare listing", () => {
    // BASE1 -> BASE2 adds 200 tasks; BASE2 -> BASE3 adds 200 more, deletes one BASE2 task again, deletes a fixture
    // task and modifies another. BASE1 -> BASE3 is over 300 files, so one compare cannot list it.
    function bigBases() {
      const base1 = fixtureFiles();
      const step1: Record<string, string | null> = {};
      for (let i = 0; i < 200; i++) step1[`tasks/TASK-2${String(i).padStart(5, "0")}.md`] = taskRecord(`TASK-2${String(i).padStart(5, "0")}`);
      const base2 = applyDelta(base1, step1);
      const step2: Record<string, string | null> = {
        "tasks/TASK-200007.md": null,
        "tasks/TASK-000005.md": null,
        "tasks/TASK-000002.md": taskRecord("TASK-000002", { title: "Modified in the second burst" }),
      };
      for (let i = 0; i < 200; i++) step2[`tasks/TASK-3${String(i).padStart(5, "0")}.md`] = taskRecord(`TASK-3${String(i).padStart(5, "0")}`);
      const base3 = applyDelta(base2, step2);
      return { base1, base2, base3 };
    }

    it("advances the warm base in hops and serves an older base ephemerally, with exact parity and one tarball", async () => {
      const { base1, base2, base3 } = bigBases();
      const trusted = makeTrusted();
      const h = createGitHub({ trees: { [BASE1]: base1, [BASE2]: base2, [BASE3]: base3 }, order: [BASE1, BASE2, BASE3] });
      const pr1Changes = { "findings/FND-000070/finding.md": findingRecord("FND-000070") };
      const pr2Changes = { "findings/FND-000071/finding.md": findingRecord("FND-000071") };
      const pr3Changes = { "findings/FND-000072/finding.md": findingRecord("FND-000072") };
      h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE1 });
      h.commits.set(MERGE1, applyDelta(base1, pr1Changes));
      h.merges.set(2, { mergeSha: MERGE2, headSha: HEAD2, baseSha: BASE3 });
      h.commits.set(MERGE2, applyDelta(base3, pr2Changes));
      h.merges.set(3, { mergeSha: MERGE3, headSha: HEAD3, baseSha: BASE1 });
      h.commits.set(MERGE3, applyDelta(base1, pr3Changes));

      const scratch = makeScratch();
      const times = new StepTimes(() => 0);
      const trees = new HeadTrees(h.gh, scratch, undefined, times);
      const memo = new TreeValidation(32, () => DATE, scratch);
      try {
        const p1 = ["findings/FND-000070/finding.md"];
        const got1 = await Effect.runPromise(validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, p1, { memo }));
        expect(got1).toEqual(referenceIssues(applyDelta(base1, pr1Changes), trusted, p1));
        expect(h.downloads).toEqual([BASE1]);

        // Ahead by more than one compare can list: walked in two hops, no tarball.
        h.compareCalls.length = 0;
        const p2 = ["findings/FND-000071/finding.md"];
        const got2 = await Effect.runPromise(validateMergeTreeEffect(h.gh, trees, trusted, { number: 2, head_sha: HEAD2 }, p2, { memo }));
        expect(got2).toEqual(referenceIssues(applyDelta(base3, pr2Changes), trusted, p2));
        expect(h.downloads).toEqual([BASE1]);
        expect(memo.baseArchives.sha).toBe(BASE3);
        // Walked back from the head: the hop BASE2..BASE3, then the range left (BASE1..BASE2) lists in full.
        expect(h.compareCalls).toEqual([
          { base: BASE1, head: BASE3 },
          { base: BASE2, head: BASE3 },
          { base: BASE1, head: BASE2 },
        ]);
        // The re-deleted task was read at BASE3 and found absent; the deleted fixture task too.
        const advanceReads = h.graphqlCalls.filter((c) => c.oid === BASE3).flatMap((c) => c.paths);
        expect(advanceReads).toContain("tasks/TASK-200007.md");
        expect(advanceReads).toContain("tasks/TASK-000005.md");

        // An older base, also beyond one compare: an ephemeral overlay on the warm entry, which stays at BASE3.
        const p3 = ["findings/FND-000072/finding.md"];
        const got3 = await Effect.runPromise(validateMergeTreeEffect(h.gh, trees, trusted, { number: 3, head_sha: HEAD3 }, p3, { memo }));
        expect(got3).toEqual(referenceIssues(applyDelta(base1, pr3Changes), trusted, p3));
        expect(h.downloads).toEqual([BASE1]);
        expect(memo.baseArchives.sha).toBe(BASE3);
        expect(times.noted("base_sha")).toBe([BASE1, BASE3].join(","));
        expect(times.noted("advance_outcome")).toBe("full-reload:cold,advanced:hops=2,behind-ephemeral:hops=2");
      } finally {
        memo.close();
        trees.cleanup();
      }
    });

    it("fails closed to the full tarball when a hop compare fails, and says why", async () => {
      const { base1, base2, base3 } = bigBases();
      const trusted = makeTrusted();
      const h = createGitHub({ trees: { [BASE1]: base1, [BASE2]: base2, [BASE3]: base3 }, order: [BASE1, BASE2, BASE3] });
      const pr1Changes = { "findings/FND-000073/finding.md": findingRecord("FND-000073") };
      const pr2Changes = { "findings/FND-000074/finding.md": findingRecord("FND-000074") };
      h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE1 });
      h.commits.set(MERGE1, applyDelta(base1, pr1Changes));
      h.merges.set(2, { mergeSha: MERGE2, headSha: HEAD2, baseSha: BASE3 });
      h.commits.set(MERGE2, applyDelta(base3, pr2Changes));

      const scratch = makeScratch();
      const times = new StepTimes(() => 0);
      const trees = new HeadTrees(h.gh, scratch, undefined, times);
      const memo = new TreeValidation(32, () => DATE, scratch);
      try {
        const p1 = ["findings/FND-000073/finding.md"];
        await Effect.runPromise(validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, p1, { memo }));
        expect(h.downloads).toEqual([BASE1]);

        h.hooks.compareError = (base, head) => (base === BASE1 && head === BASE2 ? new Error("hop compare failed") : undefined);
        const p2 = ["findings/FND-000074/finding.md"];
        const got2 = await Effect.runPromise(validateMergeTreeEffect(h.gh, trees, trusted, { number: 2, head_sha: HEAD2 }, p2, { memo }));
        expect(got2).toEqual(referenceIssues(applyDelta(base3, pr2Changes), trusted, p2));
        expect(h.downloads).toEqual([BASE1, BASE3]);
        expect(memo.baseArchives.sha).toBe(BASE3);
        expect(h.graphqlCalls.filter((c) => c.oid === BASE3)).toHaveLength(0);
        expect(times.noted("advance_outcome")).toBe("full-reload:cold,full-reload:hop-gap");
      } finally {
        memo.close();
        trees.cleanup();
      }
    });
  });

  it("behind-base PR does not mutate warm FollowUpBaseIndex or pollute LeanRecordCache before a subsequent ahead advance", async () => {
    // BASE1 has TASK-999901 matching a follow-up phrase; BASE2 deletes TASK-999901; BASE3 adds an unrelated task.
    // Warm cache at BASE2 -> validate a behind PR on BASE1 -> advance to BASE3 -> PR on BASE3 with matching follow-up
    // must NOT see resurrected TASK-999901 from BASE1, and warm base arrays/record cache must stay unmutated by BASE1.
    const phrase = "verify stateful counter rollback across crash recovery";
    const base1 = applyDelta(fixtureFiles(), {
      "tasks/TASK-999901.md": taskRecord("TASK-999901", { created: "2026-12-01", title: phrase }),
    });
    const base2 = applyDelta(base1, { "tasks/TASK-999901.md": null });
    const base3 = applyDelta(base2, {
      "tasks/TASK-999902.md": taskRecord("TASK-999902", { created: "2026-12-02", title: "Unrelated base3 task" }),
    });
    const trusted = makeTrusted();
    const h = createGitHub({
      trees: { [BASE1]: base1, [BASE2]: base2, [BASE3]: base3 },
      order: [BASE1, BASE2, BASE3],
    });
    const prWarm = { "findings/FND-000070/finding.md": findingRecord("FND-000070") };
    const prBehind = { "findings/FND-000071/finding.md": findingRecord("FND-000071") };
    const prAhead = {
      "findings/FND-000072/finding.md": findingRecord("FND-000072", {
        created: "2026-12-05",
        followUps: [{ title: phrase, question: `${phrase}?` }],
      }),
    };
    h.merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE2 });
    h.commits.set(MERGE1, applyDelta(base2, prWarm));
    h.merges.set(2, { mergeSha: MERGE2, headSha: HEAD2, baseSha: BASE1 });
    h.commits.set(MERGE2, applyDelta(base1, prBehind));
    h.merges.set(3, { mergeSha: MERGE3, headSha: HEAD3, baseSha: BASE3 });
    h.commits.set(MERGE3, applyDelta(base3, prAhead));

    const scratch = makeScratch();
    const trees = new HeadTrees(h.gh, scratch);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 1, head_sha: HEAD1 }, ["findings/FND-000070/finding.md"], { memo }),
      );
      const warmEntry = memo.baseArchives.current()!;
      const taskOwnersBefore = warmEntry.baseIndex!.followUps.taskOwners.length;
      const cacheFilesBefore = memo.records.stats.files;

      // Behind PR against BASE1 (which had TASK-999901).
      const behindGot = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 2, head_sha: HEAD2 }, ["findings/FND-000071/finding.md"], { memo }),
      );
      expect(behindGot).toEqual(referenceIssues(applyDelta(base1, prBehind), trusted, ["findings/FND-000071/finding.md"]));
      expect(memo.baseArchives.sha).toBe(BASE2);
      // Warm base follow-up owner arrays and LeanRecordCache must not be mutated/polluted by ephemeral behind PR.
      expect(warmEntry.baseIndex!.followUps.taskOwners.length).toBe(taskOwnersBefore);
      expect(memo.records.stats.files).toBe(cacheFilesBefore);

      // Advance to BASE3 and validate PR with the phrase from deleted TASK-999901.
      const aheadGot = await Effect.runPromise(
        validateMergeTreeEffect(h.gh, trees, trusted, { number: 3, head_sha: HEAD3 }, ["findings/FND-000072/finding.md"], { memo }),
      );
      const aheadRef = referenceIssues(applyDelta(base3, prAhead), trusted, ["findings/FND-000072/finding.md"]);
      expect(aheadGot).toEqual(aheadRef);
      expect(aheadGot.some((i) => i.rule === "follow-up.duplicate")).toBe(false);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });

  it("scopeKeyFor avoids newline and empty-path collisions, and BaseArchiveCache never commits mismatched snapshot/baseIndex", async () => {
    expect(scopeKeyFor(["web/digests/DIG-a.md", "web/digests/DIG-b.md"])).not.toBe(
      scopeKeyFor(["web/digests/DIG-a.md\nweb/digests/DIG-b.md"]),
    );
    expect(scopeKeyFor([])).not.toBe(scopeKeyFor([""]));

    const base1 = fixtureFiles();
    const base2 = applyDelta(base1, { "tasks/TASK-000080.md": taskRecord("TASK-000080", { title: "Policy-less advance task" }) });
    const trusted = makeTrusted();
    const h = createGitHub({ trees: { [BASE1]: base1, [BASE2]: base2 }, order: [BASE1, BASE2] });
    const scratch = makeScratch();
    const trees = new HeadTrees(h.gh, scratch);
    const memo = new TreeValidation(32, () => DATE, scratch);
    try {
      // Load BASE1 with policy -> builds snapshot + baseIndex.
      const v1 = await Effect.runPromise(memo.baseArchives.loadEffect(trees, BASE1, h.gh, { policy: trusted.policy, records: memo.records }));
      expect(v1.baseIndex?.nodesById.has("TASK-000080")).toBe(false);
      // Advance to BASE2 WITHOUT policy -> must NOT keep BASE1's stale baseIndex.
      const v2NoPolicy = await Effect.runPromise(memo.baseArchives.loadEffect(trees, BASE2, h.gh));
      expect(v2NoPolicy.baseIndex).toBeUndefined();
      // Subsequent load of BASE2 WITH policy -> builds fresh baseIndex including TASK-000080.
      const v2WithPolicy = await Effect.runPromise(memo.baseArchives.loadEffect(trees, BASE2, h.gh, { policy: trusted.policy, records: memo.records }));
      expect(v2WithPolicy.baseIndex?.nodesById.has("TASK-000080")).toBe(true);
    } finally {
      memo.close();
      trees.cleanup();
    }
  });
});
