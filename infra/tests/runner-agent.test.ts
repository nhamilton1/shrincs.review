// Runner host agent (infra/images/runner/agent; CONTRACT.md §3-§6): runs the Python unit tests, checks
// run-harness.sh locally with temp dirs standing in for /input and /work, and cross-checks the Python result writer
// and SigV4 against the TypeScript implementations (result-collector/result.ts, host/src/sigv4.ts).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { sign } from "../host/src/sigv4.ts";
import { decompress, parseManifest, readTar } from "../lambdas/result-collector/result.ts";

const AGENT_DIR = resolve(import.meta.dirname, "../images/runner/agent");
const AGENT = join(AGENT_DIR, "shrincs-agent.py");
const HARNESS = join(AGENT_DIR, "run-harness.sh");

const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const PY = has("python3", ["-I", "-c", "pass"]);
const ZSTD = has("zstd", ["--version"]);
const BASH = has("bash", ["-c", "true"]);
if (!PY) console.warn("runner-agent.test.ts: python3 not found; skipping the agent tests (they need python3 3.12+)");
if (!ZSTD) console.warn("runner-agent.test.ts: zstd CLI not found; skipping the result cross-check");

/** Run a snippet with the agent module loaded as `A` (python3 -I, so nothing from cwd or env is imported). */
function py(snippet: string, input = ""): Buffer {
  const prelude = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('shrincs_agent', sys.argv[1])",
    "A = importlib.util.module_from_spec(spec); spec.loader.exec_module(A)",
  ].join("\n");
  return execFileSync("python3", ["-I", "-B", "-c", `${prelude}\n${snippet}`, AGENT], { input, maxBuffer: 64 * 1024 * 1024 });
}

describe.skipIf(!PY)("shrincs-agent.py", () => {
  it("passes its unit tests (python3 -I -m unittest)", () => {
    const r = spawnSync("python3", ["-I", "-B", "-W", "error", "-m", "unittest", "discover", "-s", AGENT_DIR, "-p", "test_agent.py"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/\nOK/);
  });

  it("is stdlib only", () => {
    const out = py(
      [
        "import ast",
        "tree = ast.parse(open(sys.argv[1]).read())",
        "mods = {a.name.split('.')[0] for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names}",
        "mods |= {n.module.split('.')[0] for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module}",
        "print(json.dumps(sorted(m for m in mods if m not in sys.stdlib_module_names)))",
      ].join("\n"),
    ).toString();
    expect(JSON.parse(out)).toEqual([]);
  });

  it.skipIf(!ZSTD)("writes a result.tar.zst the result-collector parses", () => {
    const manifest = { schema: "shrincs-result-1", instance_id: "i-0123456789abcdef0", job_type: "harness-untrusted", status: "failed", exit_code: 1, duration_s: 12.5 };
    const log = "line 1\n\x1b[31mred\x1b[0m\n".repeat(1000);
    const out = py(
      [
        "m = json.loads(sys.stdin.read())",
        "archive, _ = A.build_result(A.RealOps(), m['manifest'], m['log'].encode(), 100 * 1024 * 1024, 1765000000)",
        "sys.stdout.buffer.write(archive)",
      ].join("\n"),
      JSON.stringify({ manifest, log }),
    );
    const files = readTar(decompress(new Uint8Array(out), 128 * 1024 * 1024));
    expect([...files.keys()]).toEqual(["manifest.json", "log.txt"]);
    expect(files.get("log.txt")!.toString("utf8")).toBe(log);
    expect(parseManifest(files.get("manifest.json"), { instance_id: manifest.instance_id, job_type: manifest.job_type })).toEqual({ ...manifest, duration_s: 13 });
  });

  it.skipIf(!ZSTD)("writes host.txt (quarantine test jobs) as a member the collector accepts", () => {
    const manifest = { schema: "shrincs-result-1", instance_id: "i-0123456789abcdef0", job_type: "harness-untrusted", status: "error", exit_code: 3, duration_s: 2 };
    const out = py(
      [
        "m = json.loads(sys.stdin.read())",
        "archive, _ = A.build_result(A.RealOps(), m, b'== host report ==\\nfake=1\\n', 1024 * 1024, 0, b'== host report ==\\nroot_fs_bytes_free_before=5\\n')",
        "sys.stdout.buffer.write(archive)",
      ].join("\n"),
      JSON.stringify(manifest),
    );
    const files = readTar(decompress(new Uint8Array(out), 1024 * 1024));
    expect([...files.keys()]).toEqual(["manifest.json", "log.txt", "host.txt"]);
    expect(files.get("host.txt")!.toString("utf8")).toBe("== host report ==\nroot_fs_bytes_free_before=5\n");
  });

  it.skipIf(!ZSTD)("shrinks an oversized log until the archive fits and still parses", () => {
    const out = py(
      [
        "import os",
        "m = {'schema': 'shrincs-result-1', 'instance_id': 'i-0123456789abcdef0', 'job_type': 'harness-untrusted', 'status': 'passed', 'exit_code': 0, 'duration_s': 1}",
        "archive, shrunk = A.build_result(A.RealOps(), m, os.urandom(400000), 150000, 0)",
        "assert shrunk and len(archive) <= 150000",
        "sys.stdout.buffer.write(archive)",
      ].join("\n"),
    );
    const files = readTar(decompress(new Uint8Array(out), 1024 * 1024));
    expect(files.get("log.txt")!.length).toBeLessThan(150000);
    expect(parseManifest(files.get("manifest.json"), { instance_id: "i-0123456789abcdef0", job_type: "harness-untrusted" }).status).toBe("passed");
  });

  it("signs like host/src/sigv4.ts (session token, If-None-Match, ':' in the key encoded as %3A)", () => {
    const key = "results/AROAEXAMPLE123456789:i-0123456789abcdef0/result.tar.zst";
    const host = "shrincs-results.s3.us-east-1.amazonaws.com";
    const body = "result-bytes";
    const date = new Date("2026-12-10T12:34:56Z");
    const creds = { accessKeyId: "ASIAEXAMPLE", secretAccessKey: "secret/key+x", sessionToken: "token//abc==" };
    const out = py(
      [
        "a = json.loads(sys.stdin.read())",
        "import hashlib",
        "path = A.s3_path(a['key'])",
        "h = A.sigv4_sign('PUT', a['host'], path, {}, {'if-none-match': '*', 'content-length': str(len(a['body']))},",
        "    hashlib.sha256(a['body'].encode()).hexdigest(), 'us-east-1', 's3',",
        "    {'access_key': a['ak'], 'secret': a['sk'], 'token': a['tok']}, a['t'])",
        "print(json.dumps({'path': path, 'headers': h}))",
      ].join("\n"),
      JSON.stringify({ key, host, body, ak: creds.accessKeyId, sk: creds.secretAccessKey, tok: creds.sessionToken, t: date.getTime() / 1000 }),
    ).toString();
    const r = JSON.parse(out) as { path: string; headers: Record<string, string> };
    expect(r.path).toBe("/results/AROAEXAMPLE123456789%3Ai-0123456789abcdef0/result.tar.zst");
    const ts = sign({
      method: "PUT", url: `https://${host}${r.path}`, headers: { "if-none-match": "*", "content-length": String(body.length) },
      body, region: "us-east-1", service: "s3", credentials: creds, date,
    });
    expect(r.headers).toEqual(ts);
  });
});

describe.skipIf(!BASH)("run-harness.sh", () => {
  const roots: string[] = [];
  afterAll(() => roots.forEach((d) => rmSync(d, { recursive: true, force: true })));

  it("is valid bash", () => {
    execFileSync("bash", ["-n", HARNESS]);
  });

  /** Build /input (job.json + input.tar.gz with a top-level dir) and an empty /work in a temp dir. */
  function setup(files: Record<string, string>, dirs: string[], opts: { rawTarball?: Buffer; jobRaw?: string; links?: Record<string, string> } = {}) {
    const root = mkdtempSync(join(tmpdir(), "harness-"));
    roots.push(root);
    const input = join(root, "input");
    const work = join(root, "work");
    const stage = join(root, "stage", "repo-abc");
    mkdirSync(input, { recursive: true });
    mkdirSync(work);
    mkdirSync(stage, { recursive: true });
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(join(stage, p, ".."), { recursive: true });
      writeFileSync(join(stage, p), body);
    }
    for (const [p, target] of Object.entries(opts.links ?? {})) {
      mkdirSync(join(stage, p, ".."), { recursive: true });
      symlinkSync(target, join(stage, p));
    }
    if (opts.rawTarball) writeFileSync(join(input, "input.tar.gz"), opts.rawTarball);
    else execFileSync("tar", ["-czf", join(input, "input.tar.gz"), "-C", join(root, "stage"), "repo-abc"]);
    const job = { schema: "shrincs-job-1", job_id: "j", instance_id: "i-0123456789abcdef0", job_type: "harness-untrusted", timeout_minutes: 15, evidence_dirs: dirs, test: null };
    writeFileSync(join(input, "job.json"), opts.jobRaw ?? JSON.stringify(job));
    return { root, input, work };
  }

  function run(env: { input: string; work: string; extraEnv?: Record<string, string> }) {
    const r = spawnSync("bash", [HARNESS], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SHRINCS_HARNESS_INPUT: env.input, SHRINCS_HARNESS_WORK: env.work, ...(env.extraEnv ?? {}) },
      timeout: 30000,
    });
    return { code: r.status, out: r.stdout + r.stderr };
  }

  const E1 = "findings/FND-000001/evidence";
  const E2 = "findings/FND-000002/evidence";
  const E3 = "findings/FND-000003/evidence";

  it("exits 0 when every run.sh passes; skips dirs without run.sh; prints a section per dir", () => {
    const s = setup({ [`${E1}/run.sh`]: "echo in-$(basename $(dirname $PWD)); exit 0\n", [`${E2}/notes.txt`]: "x" }, [E1, E2, E3]);
    const r = run(s);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`===== shrincs-harness: begin ${E1} =====\nin-FND-000001\n===== shrincs-harness: end ${E1} result=pass exit=0 =====`);
    expect(r.out).toContain(`end ${E2} result=skip (no run.sh)`);
    expect(r.out).toContain(`end ${E3} result=skip (no such dir)`);
    expect(r.out).toContain("ran=1 failed=0");
  });

  it("exits 1 when any run.sh fails", () => {
    const s = setup({ [`${E1}/run.sh`]: "exit 0\n", [`${E2}/run.sh`]: "echo boom; exit 7\n" }, [E1, E2]);
    const r = run(s);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`end ${E2} result=fail exit=7`);
  });

  it("refuses evidence dirs and run.sh files that escape /work/src", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    roots.push(outside);
    writeFileSync(join(outside, "run.sh"), "echo ESCAPED; exit 0\n");
    const s = setup({ [`${E2}/x`]: "" }, [E1, E2], { links: { [E1]: outside, [`${E2}/run.sh`]: join(outside, "run.sh") } });
    const r = run(s);
    expect(r.code, r.out).toBe(1);
    expect(r.out).not.toContain("ESCAPED");
    expect(r.out).toContain(`end ${E1} result=refused (path escapes the source tree)`);
    expect(r.out).toContain(`end ${E2} result=refused (run.sh escapes the source tree)`);
  });

  it("exits 5 when the list is non-empty but no dir had a run.sh; 0 for an empty list", () => {
    const r = run(setup({ [`${E1}/notes.txt`]: "x" }, [E1, E2]));
    expect(r.code, r.out).toBe(5);
    expect(r.out).toContain("ran=0 failed=0");
    expect(r.out).toContain("shrincs-harness: nothing ran (no evidence dir had a run.sh)");
    expect(run(setup({}, [])).code).toBe(0);
    // A refused dir with nothing else run stays a failure (1), not "nothing ran".
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    roots.push(outside);
    expect(run(setup({}, [E1], { links: { [E1]: outside } })).code).toBe(1);
  });

  it("exits 3 when the tarball does not unpack", () => {
    const r = run(setup({}, [E1], { rawTarball: Buffer.from("not a tarball") }));
    expect(r.code, r.out).toBe(3);
    expect(r.out).toContain("shrincs-harness: unpack failed");
  });

  it("exits 4 on a bad job file", () => {
    expect(run(setup({}, [E1], { jobRaw: "{" })).code).toBe(4);
    expect(run(setup({}, [], { jobRaw: JSON.stringify({ schema: "shrincs-job-1", evidence_dirs: ["../../etc"] }) })).code).toBe(4);
    expect(run(setup({}, [], { jobRaw: JSON.stringify({ schema: "shrincs-job-1" }) })).code).toBe(4);
  });

  // The harness gets no HOME or rustup configuration. Select the actual compiler from
  // the active toolchain so invalid-source tests exercise rustc, not a failed proxy.
  const sysroot = spawnSync("rustc", ["--print", "sysroot"], { encoding: "utf8" });
  const compilerEnv: Record<string, string> = sysroot.status === 0 ? { PATH: `${sysroot.stdout.trim()}/bin:${process.env.PATH}` } : {};

  it.each(["rust", "cpp"])("requires a successful %s build before checking the program exit", (kind) => {
    const entry = kind === "rust" ? "demo.rs" : "demo.cpp";
    const fixture = setup({
      [`${E1}/witness.json`]: JSON.stringify({ schema: "shrincs-witness/1", kind, entry, pins: [], expected_exit: 1, timeout_sec: 10 }),
      [`${E1}/${entry}`]: "incomplete source\n",
    }, [E1]);
    const r = run({ ...fixture, extraEnv: compilerEnv });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("compile-failed");
  });

  for (const [kind, compiler, entry, source] of [
    ["rust", "rustc", "demo.rs", "fn main() { std::process::exit(1); }"],
    ["cpp", "g++", "demo.cpp", "int main() { return 1; }"],
  ] as const) {
    it.skipIf(!has(compiler, ["--version"]))(`accepts an expected nonzero exit from a compiled ${kind} program`, () => {
      const fixture = setup({
        [`${E1}/witness.json`]: JSON.stringify({ schema: "shrincs-witness/1", kind, entry, pins: [], expected_exit: 1, timeout_sec: 15 }),
        [`${E1}/${entry}`]: source,
      }, [E1]);
      const r = run({ ...fixture, extraEnv: compilerEnv });
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("exit=1 expected=1 (match)");
    }, 30000);
  }

  it.each([{ pins: ["not-a-pin"] }, { pins: ["PIN-R4-bip", "PIN-R4-bip"] }, { extra: true }])("refuses malformed metadata %j before execution", (fields) => {
    const r = run(setup({
      [`${E1}/witness.json`]: JSON.stringify({ schema: "shrincs-witness/1", kind: "shell", entry: "demo.sh", pins: [], expected_exit: 0, timeout_sec: 10, ...fields }),
      [`${E1}/demo.sh`]: "echo unexpected-execution",
    }, [E1]));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("invalid witness.json");
    expect(r.out).not.toContain("unexpected-execution");
  });

  it("distinguishes a program exit from an expired deadline", () => {
    const witness = (source: string, expected_exit = 124) => run(setup({
      [`${E1}/witness.json`]: JSON.stringify({ schema: "shrincs-witness/1", kind: "shell", entry: "demo.sh", pins: [], expected_exit, timeout_sec: 1 }),
      [`${E1}/demo.sh`]: source,
    }, [E1]));
    expect(witness("exit 124").code).toBe(0);
    expect(witness("exit 137", 137).code).toBe(0);
    expect(witness("kill -KILL $$", 137).code).toBe(1);
    const expired = witness("exec sleep 10");
    expect(expired.code, expired.out).toBe(1);
    expect(expired.out).toContain("timeout");
  });

  it("executes declarative witness.json (shrincs-witness/1) and checks expected_exit", () => {
    const wPass = JSON.stringify({
      schema: "shrincs-witness/1",
      kind: "python",
      entry: "repro.py",
      pins: ["PIN-R4-libshrincs"],
      expected_exit: 0,
      timeout_sec: 30,
    });
    const rPass = run(setup({
      [`${E1}/witness.json`]: wPass,
      [`${E1}/repro.py`]: "print('witness ok')\n",
    }, [E1]));
    expect(rPass.code, rPass.out).toBe(0);
    expect(rPass.out).toContain("witness ok");
    expect(rPass.out).toContain(`end ${E1} result=pass exit=0`);

    const rFail = run(setup({
      [`${E1}/witness.json`]: wPass,
      [`${E1}/repro.py`]: "import sys; sys.exit(2)\n",
    }, [E1]));
    expect(rFail.code, rFail.out).toBe(1);
    expect(rFail.out).toContain("mismatch");
  });

  it("runs crosstest from read-only /harness mount only and exits 6 (skipped) without pinned binaries", () => {
    const harnessDir = mkdtempSync(join(tmpdir(), "ro-harness-"));
    const emptyPinDir = mkdtempSync(join(tmpdir(), "empty-pins-"));
    const realPinDir = mkdtempSync(join(tmpdir(), "real-pins-"));
    roots.push(harnessDir, emptyPinDir, realPinDir);

    const repoRoot = resolve(import.meta.dirname, "../..");
    const runTvsSrc = join(repoRoot, "crosstest/harness/run_tvs.py");
    writeFileSync(join(harnessDir, "run_tvs.py"), execFileSync("cat", [runTvsSrc]));

    const tvsJob = JSON.stringify({
      schema: "shrincs-job-1", job_id: "ct-1", instance_id: "i-0123456789abcdef0",
      job_type: "crosstest", timeout_minutes: 45, evidence_dirs: [], test: null,
    });
    const validVec = JSON.stringify({ format: "shrincs-vector/1", id: "v1", op: "verify", input: { a: "00" }, expected: true }) + "\n";

    // Untrusted PR checkout contains a tampered run_tvs.py that always exits 0 — must be IGNORED.
    const s = setup({
      "crosstest/harness/run_tvs.py": "import sys; print('TAMPERED'); sys.exit(0)\n",
      "crosstest/vectors/TVS-000001/vectors.jsonl": validVec,
    }, [], { jobRaw: tvsJob });

    // Without pinned binaries: validates schema, NEVER exits 0 (exits 6 = skipped).
    const rSkip = run({ ...s, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir, SHRINCS_PIN_BIN_DIR: emptyPinDir } });
    expect(rSkip.code, rSkip.out).toBe(6);
    expect(rSkip.out).not.toContain("TAMPERED");
    expect(rSkip.out).toContain("skipped");

    // Missing /harness/run_tvs.py fails closed (exit 3), even though PR tree has one.
    const emptyHarness = mkdtempSync(join(tmpdir(), "no-harness-"));
    roots.push(emptyHarness);
    const rMissing = run({ ...s, extraEnv: { SHRINCS_HARNESS_DIR: emptyHarness, SHRINCS_PIN_BIN_DIR: emptyPinDir } });
    expect(rMissing.code, rMissing.out).toBe(3);
    expect(rMissing.out).not.toContain("TAMPERED");

    // With a real executable pinned binary: runs vectors and exits 0.
    const stubBin = join(realPinDir, "shrincs-stub");
    writeFileSync(stubBin, "#!/bin/sh\necho '{\"status\":\"pass\"}'\n", { mode: 0o755 });
    const rPass = run({ ...s, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir, SHRINCS_PIN_BIN_DIR: realPinDir } });
    expect(rPass.code, rPass.out).toBe(0);
    expect(rPass.out).toContain('"passed": 1');
  });

  it("runs lean-build axiom check from read-only /harness mount, fails closed if missing, and passes --run-lean", () => {
    const emptyHarness = mkdtempSync(join(tmpdir(), "no-lean-harness-"));
    const stubHarness = mkdtempSync(join(tmpdir(), "stub-lean-harness-"));
    roots.push(emptyHarness, stubHarness);

    const leanJob = JSON.stringify({
      schema: "shrincs-job-1", job_id: "lean-1", instance_id: "i-0123456789abcdef0",
      job_type: "lean-build", timeout_minutes: 90, evidence_dirs: [], test: null,
    });
    const s = setup({
      "scripts/runner/check-lean-axioms.py": "import sys; print('TAMPERED_LEAN'); sys.exit(0)\n",
      "proofs/lean/review/Demo.lean": "theorem t : True := trivial\n",
    }, [], { jobRaw: leanJob });

    // Missing /harness/check-lean-axioms.py must fail closed (exit 3), never silently skip!
    const rMissing = run({ ...s, extraEnv: { SHRINCS_HARNESS_DIR: emptyHarness } });
    expect(rMissing.code, rMissing.out).toBe(3);
    expect(rMissing.out).not.toContain("TAMPERED_LEAN");

    // Stubbed /harness/check-lean-axioms.py receives --run-lean (and PR tree script is ignored).
    writeFileSync(join(stubHarness, "check-lean-axioms.py"), "import sys; print('HARNESS_ARGV=' + ' '.join(sys.argv[1:])); sys.exit(0)\n");
    const rRun = run({ ...s, extraEnv: { SHRINCS_HARNESS_DIR: stubHarness } });
    expect(rRun.out).not.toContain("TAMPERED_LEAN");
    expect(rRun.out).toContain("HARNESS_ARGV=");
    expect(rRun.out).toContain("--run-lean");
  });
});
