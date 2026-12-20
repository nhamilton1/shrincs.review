// Wave 4 (T-18) runner proof verification, witness sanitization & harness hardening tests.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const AGENT_DIR = resolve(import.meta.dirname, "../images/runner/agent");
const AGENT = join(AGENT_DIR, "shrincs-agent.py");
const HARNESS = join(AGENT_DIR, "run-harness.sh");
const RUNNER_SCRIPTS = join(REPO_ROOT, "scripts/runner");

const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const PY = has("python3", ["-I", "-c", "pass"]);
const BASH = has("bash", ["-c", "true"]);

function pyAgent(snippet: string, input = ""): string {
  const prelude = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('shrincs_agent', sys.argv[1])",
    "A = importlib.util.module_from_spec(spec); spec.loader.exec_module(A)",
  ].join("\n");
  return execFileSync("python3", ["-I", "-B", "-c", `${prelude}\n${snippet}`, AGENT], {
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

describe.skipIf(!PY)("runner proof checkers (Python unit suites)", () => {
  it("passes check-lean-axioms.py and check-rocq-axioms.py unit tests", () => {
    const r = spawnSync("python3", ["-I", "-B", "-W", "error", "-m", "unittest", "discover", "-s", RUNNER_SCRIPTS, "-p", "test_*.py"], {
      encoding: "utf8",
    });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stderr).toMatch(/\nOK/);
  });

  it("rejects witness.entry delimiter injection in shrincs-agent.py _safe_rel_path", () => {
    const out = pyAgent(
      [
        "bad = [",
        "  'repro.py\\t0\\t1',",
        "  'repro.py\\n0',",
        "  'repro.py\\r0',",
        "  'repro.py\\x00',",
        "  'repro 1.py',",
        "  '../escape.py',",
        "  'a/../b.py',",
        "  './repro.py',",
        "  '/etc/passwd',",
        "  'a\\\\b.py',",
        "  'a//b.py',",
        "  'a\\x1fb.py',",
        "  '',",
        "]",
        "good = ['repro.py', 'sub/dir/witness_1-a.py']",
        "print(json.dumps({'bad': [A._safe_rel_path(x) for x in bad], 'good': [A._safe_rel_path(x) for x in good]}))",
      ].join("\n"),
    );
    const parsed = JSON.parse(out) as { bad: boolean[]; good: boolean[] };
    expect(parsed.bad.every((v) => v === false)).toBe(true);
    expect(parsed.good.every((v) => v === true)).toBe(true);
  });
});

describe.skipIf(!BASH || !PY)("run-harness.sh T-18 hardening", () => {
  const roots: string[] = [];
  afterAll(() => roots.forEach((d) => rmSync(d, { recursive: true, force: true })));

  function setup(
    files: Record<string, string>,
    jobObj: Record<string, unknown>,
    opts: { links?: Record<string, string> } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "harness-t18-"));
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
    execFileSync("tar", ["-czf", join(input, "input.tar.gz"), "-C", join(root, "stage"), "repo-abc"]);
    writeFileSync(join(input, "job.json"), JSON.stringify(jobObj));
    return { root, input, work };
  }

  function runHarness(env: { input: string; work: string; extraEnv?: Record<string, string> }) {
    const r = spawnSync("bash", [HARNESS], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        SHRINCS_HARNESS_INPUT: env.input,
        SHRINCS_HARNESS_WORK: env.work,
        ...(env.extraEnv ?? {}),
      },
      timeout: 30000,
    });
    return { code: r.status, out: r.stdout + r.stderr };
  }

  const E1 = "findings/FND-000001/evidence";

  it("refuses witness.json entry with tab, newline, or space delimiter injection", () => {
    for (const badEntry of ["repro.py\t0\t1", "repro.py\n0", "repro 1.py", "../escape.py"]) {
      const wBad = JSON.stringify({
        schema: "shrincs-witness/1",
        kind: "python",
        entry: badEntry,
        pins: [],
        expected_exit: 0,
        timeout_sec: 10,
      });
      const s = setup(
        { [`${E1}/witness.json`]: wBad, [`${E1}/repro.py`]: "print('SHOULD_NOT_RUN')\n" },
        {
          schema: "shrincs-job-1",
          job_id: "w-inj",
          instance_id: "i-0123456789abcdef0",
          job_type: "harness-untrusted",
          timeout_minutes: 15,
          evidence_dirs: [E1],
          test: null,
        },
      );
      const r = runHarness(s);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("result=refused (invalid witness.json)");
      expect(r.out).not.toContain("SHOULD_NOT_RUN");
    }
  });

  it("refuses crosstest target directories that escape the source tree via symlinks", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-tvs-"));
    const harnessDir = mkdtempSync(join(tmpdir(), "ro-tvs-harness-"));
    roots.push(outside, harnessDir);
    writeFileSync(join(outside, "vectors.jsonl"), '{"format":"shrincs-vector/1","id":"v1","op":"verify","input":{},"expected":true}\n');
    writeFileSync(join(harnessDir, "run_tvs.py"), "import sys; print('RAN_TVS'); sys.exit(0)\n");

    const s = setup(
      {},
      {
        schema: "shrincs-job-1",
        job_id: "ct-sym",
        instance_id: "i-0123456789abcdef0",
        job_type: "crosstest",
        timeout_minutes: 45,
        evidence_dirs: [],
        test: null,
      },
      { links: { "crosstest/vectors/TVS-000001": outside } },
    );
    const r = runHarness({ ...s, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir } });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("refused");
    expect(r.out).not.toContain("RAN_TVS");
  });

  it("lean-build scans full proofs/lean tree (catching helpers outside review/), refuses symlinked lakefile, and supports lean-check without lake build", () => {
    const harnessDir = mkdtempSync(join(tmpdir(), "ro-lean-harness-"));
    const fakeBin = mkdtempSync(join(tmpdir(), "fake-lean-bin-"));
    const outside = mkdtempSync(join(tmpdir(), "outside-lean-"));
    roots.push(harnessDir, fakeBin, outside);
    copyFileSync(join(RUNNER_SCRIPTS, "check-lean-axioms.py"), join(harnessDir, "check-lean-axioms.py"));
    writeFileSync(join(outside, "lakefile.toml"), 'name = "evil"\n');

    // Fake `lake` that logs its args and succeeds for `env lean --stdin`, fails loudly if `lake build` is called during `lean-check`.
    const fakeLake = join(fakeBin, "lake");
    writeFileSync(
      fakeLake,
      `#!/usr/bin/env python3
import sys
if len(sys.argv) > 1 and sys.argv[1] == "build":
    print("FAKE_LAKE_BUILD_CALLED")
    sys.exit(0)
if len(sys.argv) > 2 and sys.argv[1] == "env":
    sys.stdin.read()
    print("SHRINCS_AUDIT_OK checked=1")
    sys.exit(0)
sys.exit(1)
`,
    );
    chmodSync(fakeLake, 0o755);
    const testPath = `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`;

    // 1. Helper `.lean` outside `review/` with custom axiom MUST be caught by `lean-build` full-tree static scan.
    const sSmuggle = setup(
      {
        "proofs/lean/Helper.lean": "axiom smuggled : False\n",
        "proofs/lean/review/Demo.lean": "theorem ok : True := trivial\n",
      },
      {
        schema: "shrincs-job-1",
        job_id: "lean-smuggle",
        instance_id: "i-0123456789abcdef0",
        job_type: "lean-build",
        timeout_minutes: 90,
        evidence_dirs: [],
        test: null,
      },
    );
    const rSmuggle = runHarness({ ...sSmuggle, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir, PATH: testPath } });
    expect(rSmuggle.code, rSmuggle.out).toBe(1);
    expect(rSmuggle.out).toContain("custom-axiom");

    // 2. Symlinked `lakefile.toml` is refused before any build or checker runs.
    const sLink = setup(
      { "proofs/lean/review/Demo.lean": "theorem ok : True := trivial\n" },
      {
        schema: "shrincs-job-1",
        job_id: "lean-link",
        instance_id: "i-0123456789abcdef0",
        job_type: "lean-build",
        timeout_minutes: 90,
        evidence_dirs: [],
        test: null,
      },
      { links: { "proofs/lean/lakefile.toml": join(outside, "lakefile.toml") } },
    );
    const rLink = runHarness({ ...sLink, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir, PATH: testPath } });
    expect(rLink.code, rLink.out).toBe(1);
    expect(rLink.out).toContain("refused");
    expect(rLink.out).not.toContain("FAKE_LAKE_BUILD_CALLED");

    // 3. `lean-check` runs static + `--run-lean` WITHOUT invoking `lake build`.
    const sCheck = setup(
      { "proofs/lean/review/Demo.lean": "theorem ok : True := trivial\n" },
      {
        schema: "shrincs-job-1",
        job_id: "lean-chk",
        instance_id: "i-0123456789abcdef0",
        job_type: "lean-check",
        timeout_minutes: 90,
        evidence_dirs: [],
        test: null,
      },
    );
    const rCheck = runHarness({ ...sCheck, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir, PATH: testPath } });
    expect(rCheck.code, rCheck.out).toBe(0);
    expect(rCheck.out).not.toContain("FAKE_LAKE_BUILD_CALLED");
  });

  it("rocq-build NEVER executes untrusted flake.nix, requires read-only check-rocq-axioms.py, and supports rocq-check", () => {
    const emptyHarness = mkdtempSync(join(tmpdir(), "no-rocq-harness-"));
    const harnessDir = mkdtempSync(join(tmpdir(), "ro-rocq-harness-"));
    const fakeBin = mkdtempSync(join(tmpdir(), "fake-rocq-bin-"));
    roots.push(emptyHarness, harnessDir, fakeBin);
    copyFileSync(join(RUNNER_SCRIPTS, "check-rocq-axioms.py"), join(harnessDir, "check-rocq-axioms.py"));

    // Plant a fake `nix` binary that would shout if ever invoked!
    const fakeNix = join(fakeBin, "nix");
    writeFileSync(fakeNix, "#!/bin/sh\necho 'UNTRUSTED_NIX_EXECUTED'\nexit 0\n");
    chmodSync(fakeNix, 0o755);

    // Plant fake `coqc` (creates .vo on compile, prints closed assumptions on audit) and `rocqchk`.
    const fakeCoqc = join(fakeBin, "coqc");
    writeFileSync(
      fakeCoqc,
      `#!/usr/bin/env python3
from pathlib import Path
import sys
vfile = Path(sys.argv[-1])
if vfile.name == "ShrincsAssumptionsAudit.v":
    print("Closed under the global context")
    sys.exit(0)
vfile.with_suffix(".vo").write_bytes(b"vo")
print("COQC_COMPILED=" + vfile.name)
sys.exit(0)
`,
    );
    chmodSync(fakeCoqc, 0o755);

    const fakeChk = join(fakeBin, "rocqchk");
    writeFileSync(fakeChk, "#!/bin/sh\necho 'ROCQCHK_OK'\nexit 0\n");
    chmodSync(fakeChk, 0o755);

    const testPath = `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`;
    const rocqJob = {
      schema: "shrincs-job-1",
      job_id: "rocq-1",
      instance_id: "i-0123456789abcdef0",
      job_type: "rocq-build",
      timeout_minutes: 90,
      evidence_dirs: [],
      test: null,
    };

    // 1. Missing `/harness/check-rocq-axioms.py` fails closed (exit 3) and NEVER runs nix.
    const sMissing = setup(
      {
        "proofs/rocq/flake.nix": "{ outputs = _: {}; }\n",
        "proofs/rocq/Demo.v": "Theorem ok : True. Proof. exact I. Qed.\n",
      },
      rocqJob,
    );
    const rMissing = runHarness({ ...sMissing, extraEnv: { SHRINCS_HARNESS_DIR: emptyHarness, PATH: testPath } });
    expect(rMissing.code, rMissing.out).toBe(3);
    expect(rMissing.out).not.toContain("UNTRUSTED_NIX_EXECUTED");

    // 2. Clean `rocq-build` with `flake.nix` present NEVER runs `nix`, runs static + coqc + rocqchk + Print Assumptions.
    const rOk = runHarness({ ...sMissing, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir, PATH: testPath } });
    expect(rOk.code, rOk.out).toBe(0);
    expect(rOk.out).not.toContain("UNTRUSTED_NIX_EXECUTED");
    expect(rOk.out).toContain("COQC_COMPILED=Demo.v");

    // 3. `Admitted` in `.v` file fails `rocq-build` statically.
    const sAdmit = setup(
      {
        "proofs/rocq/flake.nix": "{ outputs = _: {}; }\n",
        "proofs/rocq/Bad.v": "Theorem bad : False. Proof. Admitted.\n",
      },
      rocqJob,
    );
    const rAdmit = runHarness({ ...sAdmit, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir, PATH: testPath } });
    expect(rAdmit.code, rAdmit.out).toBe(1);
    expect(rAdmit.out).toContain("admitted");
    expect(rAdmit.out).not.toContain("UNTRUSTED_NIX_EXECUTED");

    // 4. `rocq-check` refuses PR-supplied prebuilt `.vo` binaries (T-18) and compiles `.v` fresh from source.
    const sPrebuilt = setup(
      {
        "proofs/rocq/Demo.v": "Theorem ok : True. Proof. exact I. Qed.\n",
        "proofs/rocq/Demo.vo": "prebuilt-vo",
      },
      { ...rocqJob, job_id: "rocq-chk-vo", job_type: "rocq-check" },
    );
    const rPrebuilt = runHarness({ ...sPrebuilt, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir, PATH: testPath } });
    expect(rPrebuilt.code, rPrebuilt.out).toBe(1);
    expect(rPrebuilt.out).toContain("pre-existing compiled Rocq artifact");

    const sCheck = setup(
      {
        "proofs/rocq/Demo.v": "Theorem ok : True. Proof. exact I. Qed.\n",
      },
      { ...rocqJob, job_id: "rocq-chk", job_type: "rocq-check" },
    );
    const rCheck = runHarness({ ...sCheck, extraEnv: { SHRINCS_HARNESS_DIR: harnessDir, PATH: testPath } });
    expect(rCheck.code, rCheck.out).toBe(0);
    expect(rCheck.out).toContain("COQC_COMPILED=Demo.v");
  });
});
