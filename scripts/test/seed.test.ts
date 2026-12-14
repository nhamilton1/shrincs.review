import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isAdapterRecord } from "../../checker/src/loader.ts";
import { parseFrontMatter } from "../../checker/src/frontmatter.ts";
import { minisignKeyId, minisignVerify, minisignVerifyKeyring, parseKeyring, protocolDate } from "../../checker/src/minisign.ts";
import { TASK_KINDS, type CommonFrontMatter, type PinFrontMatter, type RecordFile, type TaskFrontMatter } from "../../checker/src/model.ts";
import { pinFile } from "../seed/generate-baseline.ts";
import { allNodes } from "../seed/generate-graph.ts";
import { isSeedTask, taskFiles } from "../seed/generate-tasks.ts";
import { seedTarget } from "../seed/guard.ts";
import { PINS } from "../seed/pins.ts";
import { record } from "../seed/yaml.ts";

const root = resolve(import.meta.dirname, "../..");

function walkFiles(dir: string, pred: (p: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const p = join(dir, ent.name);
    if (ent.isSymbolicLink() ? statSync(p).isDirectory() : ent.isDirectory()) walkFiles(p, pred, out);
    else if (pred(p)) out.push(p);
  }
  return out;
}

function parseDir<F>(dir: string, pred: (p: string) => boolean, prefilter?: (text: string) => boolean): RecordFile<F>[] {
  const out: RecordFile<F>[] = [];
  for (const abs of walkFiles(join(root, dir), pred)) {
    const text = readFileSync(abs, "utf8");
    if (prefilter && !prefilter(text)) continue;
    const rel = relative(root, abs).replaceAll("\\", "/");
    const { data, body } = parseFrontMatter(text, rel);
    out.push({ path: rel, data: data as F, body });
  }
  return out;
}

const byName = (re: RegExp) => (p: string) => re.test(basename(p));
const pins = parseDir<PinFrontMatter>("baseline", byName(/^PIN-R\d+-.+\.md$/));
const nodes = [
  ...parseDir<CommonFrontMatter>("graph", byName(/^(CON|SPC|COD|IMP|QST)-.+\.md$/)),
  ...parseDir<CommonFrontMatter>("explainer/modules", byName(/^EXP-.+\.md$/)),
  ...parseDir<CommonFrontMatter>("proofs/registry", byName(/^PRF-.+\.md$/)),
  ...parseDir<CommonFrontMatter>("crosstest/vectors", byName(/^TVS-.+\.md$/)),
  ...parseDir<CommonFrontMatter>("crosstest/adapters", isAdapterRecord),
];
const seedPackTasks = parseDir<TaskFrontMatter>("tasks", byName(/^TASK-\d+\.md$/), (t) => t.includes("seed-pack"));

// Every record ID in the live repo, not only graph nodes and pins: contributors link nodes to findings, leads and
// tasks as work merges. Collect non-parsed record IDs from their canonical filenames to avoid parsing 35k+ YAML files.
const nodeIds = new Set<string>([
  ...nodes.map((n) => n.data.id),
  ...pins.map((p) => p.data.id),
]);
for (const [dir, re] of [
  ["tasks", /^TASK-\d+\.md$/],
  ["reviews", /^REV-\d+\.md$/],
  ["decisions", /^DEC-\d+\.md$/],
  ["leads", /^LEAD-\d+\.md$/],
  ["graveyard", /^GRV-\d+\.md$/],
  ["findings/coverage", /^COV-.+\.md$/],
] as const) {
  for (const abs of walkFiles(join(root, dir), byName(re))) nodeIds.add(basename(abs, ".md"));
}
const findingsRoot = join(root, "findings");
if (existsSync(findingsRoot)) {
  for (const name of readdirSync(findingsRoot)) {
    if (!/^FND-\d{6,}$/.test(name)) continue;
    const dir = join(findingsRoot, name);
    if (!existsSync(join(dir, "finding.md"))) continue;
    nodeIds.add(name);
    for (const abs of walkFiles(join(dir, "reviews"), byName(/^REV-\d+\.md$/))) nodeIds.add(basename(abs, ".md"));
    for (const abs of walkFiles(join(dir, "decisions"), byName(/^DEC-\d+\.md$/))) nodeIds.add(basename(abs, ".md"));
  }
}
const repo = { pins, nodes, tasks: seedPackTasks };
const pinById = new Map(repo.pins.map((p) => [p.data.id, p.data]));
// ADR 0014: the generators are bootstrap tools. Their output is compared with the frozen digests of the R0 seed
// (scripts/seed/SEED-R0.sha256), not with the live files, which graph-curation, triage and baseline-update PRs edit.
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const SEED = new Map(readFileSync(join(root, "scripts/seed/SEED-R0.sha256"), "utf8").trim().split("\n").map((l) => [l.slice(66), l.slice(0, 64)] as const));
const seedMatches = (path: string, text: string) => expect(sha(text), `${path}: generator output differs from the frozen R0 seed`).toBe(SEED.get(path));

describe("bootstrap generators (ADR 0014)", () => {
  it("accepts an optional output directory and only a final, explicit overwrite", () => {
    expect(seedTarget([])).toEqual({ root: resolve("."), force: false });
    expect(seedTarget(["test output"])).toEqual({ root: resolve("test output"), force: false });
    expect(seedTarget([".", "--force"])).toEqual({ root: resolve("."), force: true });
    for (const args of [["--force"], ["--force", "."], [".", "--force", "extra"], [".", "--typo"], [""]]) {
      expect(() => seedTarget(args)).toThrow("Expected [repoRoot [--force]]");
    }
  });

  it("limits stale task markers to the opening front matter", () => {
    const marker = 'source: "seed-pack"';
    expect(isSeedTask(`---\r\n${marker}\r\n---\r\n`)).toBe(true);
    expect(isSeedTask(marker)).toBe(false);
    expect(isSeedTask(`---\n${marker}\n`)).toBe(false);
    expect(isSeedTask(`---\nexample: |\n  ${marker}\n---\n`)).toBe(false);
    expect(isSeedTask(`---\n---\n${marker}\n---\n`)).toBe(false);
  });

  it("creates a fresh seed and preserves later edits and unlisted files on rerun", () => {
    const dest = mkdtempSync(join(tmpdir(), "shrincs-seed-"));
    const generate = (part: string, ...args: string[]) =>
      execFileSync("bun", [join(root, "scripts/seed", `generate-${part}.ts`), dest, ...args], { stdio: "pipe" });
    const parts = ["baseline", "graph", "tasks", "templates"];
    const read = (path: string) => readFileSync(join(dest, path), "utf8");
    try {
      for (const part of parts) generate(part);
      for (const [path, digest] of SEED) expect(sha(read(path)), path).toBe(digest);
      expect(read("baseline/CURRENT")).toBe("R0\n");
      expect(read("baseline/THIRD_PARTY.md")).toBeTruthy();
      for (const kind of TASK_KINDS) expect(read(`protocol/templates/${kind}.md`)).toBeTruthy();

      const originalTemplate = read("protocol/templates/area-review.md");
      const originalAttributions = read("baseline/THIRD_PARTY.md");
      const edited = {
        "baseline/CURRENT": "R1\n",
        "baseline/THIRD_PARTY.md": "Additional attributions\n",
        "baseline/R0/PIN-R0-bip.md": "Curated pin\n",
        "graph/spec/SPC-shrincs-md.md": "Curated node\n",
        "protocol/templates/area-review.md": "Updated template\n",
        "tasks/TASK-000001.md": "Re-pinned task\n",
        "tasks/TASK-999998.md": '---\nsource: "maintainer"\n---\nExample\nsource: "seed-pack"\n',
        "tasks/TASK-999999.md": '---\nsource: "seed-pack"\n---\nExtra task\n',
      };
      for (const [path, text] of Object.entries(edited)) writeFileSync(join(dest, path), text);
      expect(() => generate("baseline", "--force", "extra")).toThrow();
      for (const part of parts) generate(part);
      for (const [path, text] of Object.entries(edited)) expect(read(path), path).toBe(text);

      generate("baseline", "--force");
      expect(read("baseline/CURRENT")).toBe("R0\n");
      expect(read("baseline/THIRD_PARTY.md")).toBe(originalAttributions);
      expect(read("protocol/templates/area-review.md")).toBe(edited["protocol/templates/area-review.md"]);
      for (const part of ["graph", "templates", "tasks"]) generate(part, "--force");
      for (const [path, digest] of SEED) expect(sha(read(path)), path).toBe(digest);
      expect(read("protocol/templates/area-review.md")).toBe(originalTemplate);
      expect(existsSync(join(dest, "tasks/TASK-999999.md"))).toBe(false);
      expect(read("tasks/TASK-999998.md")).toBe(edited["tasks/TASK-999998.md"]);
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  });
});

describe("baseline R0", () => {
  it("has one pin per docs/02 key with full hex commits", () => {
    // R0 is immutable; R1 (ADR 0021) is current and lives beside it (scripts/test/baseline-r1.test.ts).
    const r0 = repo.pins.filter((p) => p.data.baseline === "R0");
    expect(r0).toHaveLength(29);
    for (const p of r0) {
      expect(p.path).toBe(`baseline/R0/${p.data.id}.md`);
      expect(p.data.commit).toMatch(p.data.object_format === "sha256" ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/);
      for (const v of Object.values(p.data.paths)) expect(v).toMatch(/^([0-9a-f]{40}|[0-9a-f]{64}|unverified)$/);
    }
    expect(pinById.get("PIN-R0-bip-impl")?.constant_time_claim).toBe(false);
    expect(pinById.get("PIN-R0-csm")?.object_format).toBe("sha256");
  });
  it("the generator still produces the frozen R0 seed pins", () => {
    for (const p of PINS) seedMatches(`baseline/R0/PIN-R0-${p.key}.md`, pinFile(p));
  });
});

describe("graph seed", () => {
  it("the generator still produces the frozen R0 seed nodes", () => {
    const nodes = allNodes();
    for (const n of nodes) seedMatches(`${n.dir}/${n.id}.md`, record(n.front, n.body));
    expect([...SEED.keys()].filter((k) => k.startsWith("graph/")).length).toBe(nodes.length);
  });
  it("live nodes (seed or curated) have their file names, links resolve, summaries short", () => {
    for (const n of repo.nodes) {
      expect(n.path.endsWith(`/${n.data.id}.md`)).toBe(true);
      expect(n.data.summary.length).toBeLessThanOrEqual(300);
      for (const l of n.data.links ?? []) expect(nodeIds.has(l.target), `${n.data.id} -> ${l.target}`).toBe(true);
      for (const ref of n.data.pins ?? []) {
        const pin = pinById.get(ref.pin);
        expect(pin, ref.pin).toBeDefined();
        // Same rule as the validator (checker/src/pins.ts): a path the pin records as `unverified` is only
        // flagged (pin.blob-unverified), not an error, so it must not fail this test either.
        const paths = pin?.paths ?? {};
        const dir = Object.keys(paths).find((k) => k.endsWith("/") && ref.path.startsWith(k));
        const recorded = paths[ref.path] ?? (dir ? paths[dir] : undefined);
        if (ref.blob && recorded !== "unverified") expect(recorded, `${n.data.id} ${ref.pin} ${ref.path}`).toBe(ref.blob);
        expect(ref.permalink).toContain(`/${pin?.commit}/`);
      }
    }
  });
  it("has no clickable upstream issue or PR links (REQ-1218)", () => {
    for (const n of repo.nodes) expect(n.body + JSON.stringify(n.data)).not.toMatch(/github\.com\/[^/\s]+\/[^/\s]+\/(issues|pull)\//);
  });
});

describe("Day-1 seed task pack", () => {
  const tasks = repo.tasks.filter((t) => t.data.source === "seed-pack");
  it("has at least 200 slots", () => {
    expect(tasks.reduce((a, t) => a + t.data.slots, 0)).toBeGreaterThanOrEqual(200);
  });
  it("IDs are sequential and file names equal IDs", () => {
    const ids = tasks.map((t) => t.data.id).sort();
    ids.forEach((id, i) => expect(id).toBe(`TASK-${String(i + 1).padStart(6, "0")}`));
    for (const t of tasks) expect(t.path).toBe(`tasks/${t.data.id}.md`);
  });
  // Session 10b (ADR 0026): unchanged seed tasks are re-pinned in place to R1; the rest stay on R0.
  it("targets exist, pins exist in their baseline, links are about the targets", () => {
    for (const t of tasks) {
      expect(t.data.targets.length).toBeGreaterThan(0);
      for (const target of t.data.targets) expect(nodeIds.has(target) || pinById.has(target), `${t.data.id} target ${target}`).toBe(true);
      expect(["R0", "R1"]).toContain(t.data.baseline);
      for (const ref of t.data.pins ?? []) expect(String(ref.pin).startsWith(`PIN-${t.data.baseline}-`), `${t.data.id} ${ref.pin}`).toBe(true);
      expect((t.data.pins ?? []).length).toBeGreaterThan(0);
      for (const ref of t.data.pins ?? []) expect(pinById.has(ref.pin), ref.pin).toBe(true);
      expect((t.data.links ?? []).map((l) => l.target).sort()).toEqual([...t.data.targets].sort());
      expect(TASK_KINDS).toContain(t.data.kind);
    }
  });
  it("covers the launch-scope areas and newcomer curation", () => {
    const all = tasks.flatMap((t) => t.data.targets).map((x) => x.replace(/^PIN-R1-/, "PIN-R0-"));
    for (const id of ["SPC-checksigmux-0xc2", "SPC-docs-state-md", "CON-qrom", "CON-buff-security", "IMP-bip-impl", "IMP-impl-appliedpqc", "IMP-impl-yuvadm", "IMP-libshrincs", "PIN-R0-sa-lean-1", "PIN-R0-sa-lean-2"]) expect(all).toContain(id);
    expect(tasks.filter((t) => t.data.skill_track === "general" && t.data.kind === "graph-curation").length).toBeGreaterThanOrEqual(30);
  });
  it("the generator still produces the frozen R0 seed tasks", () => {
    for (const f of taskFiles()) seedMatches(`tasks/${f.id}.md`, f.text);
  });
});

describe("protocol", () => {
  const VERSION = "0.3.6";
  const pubLine = readFileSync(join(root, "protocol/shrincs-protocol.pub"), "utf8").trim().split("\n")[1]!;
  const versionsDir = join(root, "protocol/versions");
  it("SHA256SUMS matches and the versioned copy is identical", () => {
    const text = readFileSync(join(root, "protocol/protocol.txt"));
    const sum = createHash("sha256").update(text).digest("hex");
    const sums = readFileSync(join(root, "protocol/SHA256SUMS"), "utf8");
    expect(sums).toContain(`${sum}  protocol.txt`);
    expect(readFileSync(join(versionsDir, `protocol-v${VERSION}.txt`)).equals(text)).toBe(true);
    // Every released version stays byte-identical and listed (REQ-504).
    for (const f of readdirSync(versionsDir).filter((f) => f.endsWith(".txt"))) {
      expect(sums, f).toContain(`${createHash("sha256").update(readFileSync(join(versionsDir, f))).digest("hex")}  versions/${f}`);
    }
    for (const v of ["0.1.0", "0.2.0", "0.3.0", "0.3.1", "0.3.2", "0.3.3", "0.3.4", "0.3.5"]) expect(existsSync(join(versionsDir, `protocol-v${v}.txt`)), v).toBe(true);
    expect(readFileSync(join(root, "README.md"), "utf8")).toContain(sum);
    const head = text.toString("utf8").split("\n").slice(0, 3).join("\n");
    expect(head).toContain(`Version: ${VERSION}\nDate: `);
  });
  it("the protocol states its own integrity checks and short mirror", () => {
    const head = readFileSync(join(root, "protocol/protocol.txt"), "utf8").split("PART 0.")[0]!;
    for (const s of [`git tag protocol-v${VERSION}`, "https://shrincs.review/protocol.txt", "protocol/SHA256SUMS", "README.md", "EB9481D5488883E6", "protocol/shrincs-protocol.pub", "protocol/protocol.txt.minisig", `git tag -v protocol-v${VERSION}`]) {
      expect(head, s).toContain(s);
    }
  });
  it("sign-up has a short consent with two modes (ADR 0019), keeps DCO, licence, agent declaration and how to stop", () => {
    const text = readFileSync(join(root, "protocol/protocol.txt"), "utf8");
    const p11 = text.slice(text.indexOf("1.1  "), text.indexOf("1.2  "));
    expect(p11).toMatch(/before any sign-in or other action, ask for consent in a few\s+sentences/);
    for (const s of ["open, public, agent-assisted security", "under the operator's GitHub", "pays for their own agent", "automatic", "review results", '"autopilot"', '"supervised"']) expect(p11, s).toContain(s);
    expect(p11).toMatch(/Say nothing more\s+about licences or disclosures/);
    // No long disclosure conversation and no employer / funder declaration.
    expect(text).not.toMatch(/until your operator says go|explicitly approves|"employers"|"funders"/i);
    // Order: consent (1.1), then sign-in and eligibility (Part 3), then setup only for eligible accounts (Part 4).
    expect(text.indexOf("PART 3. SIGN IN AND CHECK ELIGIBILITY")).toBeLessThan(text.indexOf("PART 4. ONE-TIME SETUP (ELIGIBLE ACCOUNTS ONLY)"));
    for (const line of ["Waiting for GitHub approval. Open <verification_uri> and enter", "GitHub approved. Checking your SHRINCS account.", "Signed in to SHRINCS as <login>. T0 observer. You can browse and\n       ask questions. Task access is unavailable.", "Signed in to SHRINCS as <login>. Eligible to claim tasks.", "Code expired. Start a new sign-in."]) expect(text, line).toContain(line);
    for (const f of ["tier_source", "missing_requirements", "recheck_after", "next_action", '"shrincs-review-login"']) expect(text, f).toContain(f);
    expect(text).toMatch(/Signed-off-by:/);
    expect(text).toMatch(/MIT license/);
    expect(text).toMatch(/protocol_version: /);
    expect(text).toMatch(/PART 12\. HOW TO STOP/);
    // Part structure stays stable (other changes merge into named parts).
    expect([...text.matchAll(/^PART (\d+)\./gm)].map((m) => Number(m[1]))).toEqual([...Array(14).keys()]);
  });
  it("the committed key is the current custodial key (key ID, README, config; ADR 0028)", () => {
    const pub = Buffer.from(pubLine, "base64");
    expect(pub.length).toBe(42);
    expect(pub.subarray(0, 2).toString("latin1")).toBe("Ed");
    expect(minisignKeyId(pubLine)).toBe("EB9481D5488883E6");
    // The same key is published in README.md and config/project.json (feeds /api/v1/status and the site).
    expect(readFileSync(join(root, "README.md"), "utf8")).toContain(pubLine);
    expect(JSON.parse(readFileSync(join(root, "config/project.json"), "utf8")).minisignPubkey).toBe(pubLine);
  });
  const retiredLine = readFileSync(join(root, "protocol/retired/shrincs-protocol-C1DA24EE77117EA2.pub"), "utf8").trim().split("\n")[1]!;
  const keyring = parseKeyring(readFileSync(join(root, "protocol/signing-keys.json"), "utf8"));
  it("protocol-v0.2.0's minisign signature verifies against its versioned file with the retired key", () => {
    const msg = readFileSync(join(versionsDir, "protocol-v0.2.0.txt"));
    const sig = readFileSync(join(versionsDir, "protocol-v0.2.0.txt.minisig"), "utf8");
    const r = minisignVerify(msg, sig, retiredLine);
    expect(r).toMatchObject({ ok: true, keyId: "C1DA24EE77117EA2" });
    expect(minisignVerify(msg, sig, pubLine)).toMatchObject({ ok: false, reason: "key-id-mismatch" }); // not the new key
    expect(r.trustedComment).toContain("file:protocol.txt");
    expect(minisignVerify(Buffer.concat([msg, Buffer.from("x")]), sig, retiredLine)).toMatchObject({ ok: false, reason: "signature-mismatch" });
    expect(minisignVerify(readFileSync(join(root, "protocol/protocol.txt")), sig, retiredLine).ok).toBe(false); // the current bytes differ
    const lines = sig.split("\n");
    expect(minisignVerify(msg, [lines[0], lines[1], `${lines[2]}x`, lines[3]].join("\n"), retiredLine)).toMatchObject({ ok: false, reason: "trusted-comment-mismatch" });
    expect(minisignVerify(msg, sig, null).ok).toBe(false);
    expect(minisignVerify(msg, sig, "RWfixtureFixtureFixtureFixtureFixtureFixtureFixture").ok).toBe(false);
  });
  it("every committed signature verifies against the bytes it sits next to (no stale signatures)", () => {
    const pairs: [string, string][] = readdirSync(versionsDir).filter((f) => f.endsWith(".txt.minisig")).map((f) => [join(versionsDir, f.slice(0, -".minisig".length)), join(versionsDir, f)]);
    const curSig = join(root, "protocol/protocol.txt.minisig");
    if (existsSync(curSig)) pairs.push([join(root, "protocol/protocol.txt"), curSig]);
    expect(pairs.length).toBeGreaterThanOrEqual(1);
    // Each against the key valid for its version (ADR 0028).
    for (const [file, sig] of pairs) {
      const bytes = readFileSync(file);
      expect(minisignVerifyKeyring(bytes, readFileSync(sig, "utf8"), keyring, protocolDate(bytes.toString("utf8"))).ok, sig).toBe(true);
    }
    // The current version's signature, once the owner publishes it, is the same file in both places.
    const cur = join(versionsDir, `protocol-v${VERSION}.txt.minisig`);
    if (existsSync(cur) || existsSync(curSig)) expect(readFileSync(cur).equals(readFileSync(curSig))).toBe(true);
  });
  it("the PR template's protocol_version matches protocol.txt and config", () => {
    const version = /^Version: (\S+)$/m.exec(readFileSync(join(root, "protocol/protocol.txt"), "utf8"))![1];
    const tpl = readFileSync(join(root, ".github/pull_request_template.md"), "utf8");
    expect([...tpl.matchAll(/protocol_version:\s*(\S+)/g)].map((m) => m[1])).toEqual([version]);
    expect(JSON.parse(readFileSync(join(root, "config/project.json"), "utf8")).protocolVersion).toBe(version);
  });
  it("no doc or page claims a signing state that can go stale (outside report, session 4)", () => {
    for (const f of ["README.md", "protocol/README.md", "site/src/pages/join.astro", "site/src/pages/status/index.astro"]) {
      expect(readFileSync(join(root, f), "utf8"), f).not.toMatch(/\bunsigned\b|\buntagged\b|not yet tagged|not yet signed/i);
    }
  });
  it("has one template per task kind", () => {
    const files = readdirSync(join(root, "protocol/templates")).sort();
    expect(files).toEqual([...TASK_KINDS].map((k) => `${k}.md`).sort());
  });
  it("warns every task kind about no-progress release and keeps the draft contract aligned", () => {
    for (const kind of TASK_KINDS) {
      const text = readFileSync(join(root, "protocol/templates", `${kind}.md`), "utf8");
      expect(text, kind).toContain("Heartbeats alone are not progress.");
      expect(text, kind).toContain("150 minutes");
      expect(text, kind).toContain("90 minutes");
      expect(text, kind).toContain("`no-progress`");
    }
    const draft = readFileSync(join(root, "docs/drafts/protocol-0.3.4-no-progress.md"), "utf8");
    for (const text of ["Heartbeats alone are not progress", "linked submission", "150 minutes", "90 minutes", "40 counted notes", "Progress notes are exempt"]) expect(draft).toContain(text);
  });
});
