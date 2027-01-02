import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_STEP_TIMEOUT_MS,
  failingRecordPaths,
  failureLine,
  nextSeedOkCommits,
  recordGroupSteps,
  SEED_OK_COMMITS,
  seedBaselineMode,
  runStep,
  runStepsInOrder,
  sanitizeCheckEnv,
  tailUtf8,
  TIMEOUT_TAIL_BYTES,
  timedOutStep,
} from "../src/checks.ts";

describe("failingRecordPaths", () => {
  const added = ["graveyard/GRV-000001.md", "graveyard/GRV-000002.md", "graveyard/GRV-000003.md", "findings/FND-000001/finding.md"];

  it("blames the path of a validate error, not records its message or a warning names", () => {
    const tail = [
      "error graveyard/GRV-000002.md: [prior-work.citation-required] already has prior swarm records (GRV-000001); a finding's sections",
      "flag  graveyard/GRV-000003.md: [content.imperative] follow_ups[0]",
      "FAIL: 1 error(s), 1 flag(s)",
    ].join("\n");
    const named = failingRecordPaths({ name: "validate", tail }, added);
    expect([...named.keys()]).toEqual(["graveyard/GRV-000002.md"]);
    expect(named.get("graveyard/GRV-000002.md")).toContain("[prior-work.citation-required]");
    expect(failureLine({ tail })).toMatch(/^error graveyard\/GRV-000002\.md: /);
  });

  it("names nothing when the error is on a record the batch did not add", () => {
    expect(failingRecordPaths({ name: "validate", tail: "error graveyard/GRV-000009.md: bad" }, added).size).toBe(0);
  });

  it("attributes reverse-order cross-record errors on an existing main path back to the batch's added record", () => {
    const tail = [
      "error graveyard/GRV-082242.md: [follow-up.duplicate] follow_ups[1] (LEAD-auto-GRV-082242-2) duplicates LEAD-auto-GRV-000001-1; link to it in your notes instead",
      "error findings/FND-130000/finding.md: [prior-work.citation-required] target IMP-ext-fiat already has prior swarm records (GRV-000003, FND-000001); cite at least one in front-matter links (type cites or refines) or prior_art and state how your check extends or differs from it (keep project IDs out of a finding's first four plain-writing sections)",
      "error leads/LEAD-000500.md: [follow-up.promoted-twice] from_follow_ups: LEAD-auto-GRV-010000-1 is already promoted by LEAD-000400",
    ].join("\n");
    const named = failingRecordPaths({ name: "validate", tail }, [...added, "leads/LEAD-000400.md", "findings/FND-000001/evidence/repro.txt"]);
    expect(named.get("graveyard/GRV-000001.md")).toBe(
      "conflicts with graveyard/GRV-082242.md: [follow-up.duplicate] follow_ups[1] (LEAD-auto-GRV-082242-2) duplicates LEAD-auto-GRV-000001-1; link to it in your notes instead",
    );
    expect(named.get("graveyard/GRV-000003.md")).toContain("findings/FND-130000/finding.md: [prior-work.citation-required]");
    expect(named.get("findings/FND-000001/finding.md")).toContain("findings/FND-130000/finding.md: [prior-work.citation-required]");
    expect(named.get("leads/LEAD-000400.md")).toBe(
      "conflicts with leads/LEAD-000500.md: [follow-up.promoted-twice] from_follow_ups: LEAD-auto-GRV-010000-1 is already promoted by LEAD-000400",
    );
    expect(named.has("graveyard/GRV-000002.md")).toBe(false);
  });

  it("attributes whole-tree cross-record errors on an already-merged main path back to the batch-added culprit record", () => {
    const dupTail =
      "error findings/FND-131469/finding.md: [follow-up.duplicate] follow_ups[1] (LEAD-auto-FND-131469-2) duplicates LEAD-auto-GRV-000002-2; link to it in your notes instead";
    const dupNamed = failingRecordPaths({ name: "validate", tail: dupTail }, added);
    expect([...dupNamed.keys()]).toEqual(["graveyard/GRV-000002.md"]);
    expect(dupNamed.get("graveyard/GRV-000002.md")).toContain("conflicts with findings/FND-131469/finding.md:");
    expect(dupNamed.get("graveyard/GRV-000002.md")).toContain("[follow-up.duplicate]");

    const promoTail =
      "error leads/LEAD-009999.md: [follow-up.promoted-twice] from_follow_ups: LEAD-auto-FND-1-1 is already promoted by FND-000001";
    const promoNamed = failingRecordPaths({ name: "validate", tail: promoTail }, added);
    expect([...promoNamed.keys()]).toEqual(["findings/FND-000001/finding.md"]);

    const citeTail =
      "error findings/FND-131469/finding.md: [prior-work.citation-required] target SPC-1 already has prior swarm records (GRV-000001); cite at least one in front-matter links (type cites or refines) or prior_art and state how your check extends or differs from it (keep project IDs out of a finding's first four plain-writing sections)";
    const citeNamed = failingRecordPaths({ name: "validate", tail: citeTail }, added);
    expect([...citeNamed.keys()]).toEqual(["graveyard/GRV-000001.md"]);

    // Main-only duplicate referencing another record already on main (not in added) still names nothing.
    const mainOnlyTail =
      "error findings/FND-131469/finding.md: [follow-up.duplicate] follow_ups[1] (LEAD-auto-FND-131469-2) duplicates LEAD-auto-GRV-999999-2; link to it in your notes instead";
    expect(failingRecordPaths({ name: "validate", tail: mainOnlyTail }, added).size).toBe(0);
  });

  it("takes a full path from the output of a step without error lines", () => {
    const named = failingRecordPaths({ name: "seed-baseline", tail: "FAIL findings/FND-000001/finding.md\na finding" }, added);
    expect([...named.keys()]).toEqual(["findings/FND-000001/finding.md"]);
  });

  it("runs validate without its warnings and loads vitest config natively for read-only worktrees", () => {
    const steps = recordGroupSteps("/w/ic.json");
    expect(steps[0]!.argv).toEqual(["bun", "run", "validate", "--quiet-flags", "--implementer-context=/w/ic.json"]);
    expect(steps[1]!.argv).toEqual([
      "bun", "x", "vitest", "run", "--configLoader", "native",
      "scripts/test/seed.test.ts", "scripts/test/baseline-r1.test.ts",
      "scripts/test/baseline-r3.test.ts", "scripts/test/baseline-r4.test.ts",
    ]);
  });
});

describe("seed-baseline skip", () => {
  const base = "a".repeat(40);
  const tip = "b".repeat(40);
  const records = { records: true, graph: false };
  const batch = (paths: string[], scope: { records: boolean; graph: boolean } = records) => ({
    base,
    scope,
    entries: [{ paths }],
  });
  const ok = (seedOk: boolean) => ({
    ok: seedOk,
    steps: [
      { name: "validate" as const, ok: true, code: 0, ms: 1, tail: "" },
      { name: "seed-baseline" as const, ok: seedOk, code: seedOk ? 0 : 1, ms: 1, tail: "" },
    ],
  });

  it("drops only the seed-baseline step when skipped", () => {
    expect(recordGroupSteps(null, "skip").map((s) => s.name)).toEqual(["validate"]);
    expect(recordGroupSteps(null).map((s) => s.name)).toEqual(["validate", "seed-baseline"]);
  });

  it("skips only when the base passed and the batch adds no task or graph-type node", () => {
    const plain = ["graveyard/GRV-000001.md", "findings/FND-000001/finding.md", "findings/FND-000001/evidence/log.txt", "reviews/REV-000001.md"];
    expect(seedBaselineMode(batch(plain), [base])).toBe("skip");
    // Base check: no entries at all.
    expect(seedBaselineMode({ base, scope: records, entries: [] }, [base])).toBe("skip");
    // Unknown base (restart, maintainer commit, replay).
    expect(seedBaselineMode(batch(plain), [])).toBe("run");
    expect(seedBaselineMode(batch(plain), [tip])).toBe("run");
    // Tasks and graph-type nodes are what the suites read.
    for (const p of ["tasks/TASK-000001.md", "graph/code/COD-libshrincs-x.md", "explainer/modules/EXP-a.md", "proofs/registry/PRF-000001.md", "crosstest/vectors/TVS-000001.md"]) {
      expect(seedBaselineMode(batch([...plain, p]), [base]), p).toBe("run");
    }
    expect(seedBaselineMode(batch(plain, { records: true, graph: true }), [base])).toBe("run");
    expect(seedBaselineMode(batch(plain, { records: false, graph: false }), [base])).toBe("run");
  });

  it("remembers a tip when the suites passed or were skipped, keeps the list bounded, and forgets nothing on failure", () => {
    expect(nextSeedOkCommits([base], tip, "run", ok(true))).toEqual([tip, base]);
    expect(nextSeedOkCommits([base], tip, "skip", { ok: false, steps: [{ name: "validate", ok: false, code: 1, ms: 1, tail: "" }] })).toEqual([tip, base]);
    expect(nextSeedOkCommits([base], tip, "run", ok(false))).toEqual([base]);
    // A step that never started (validate timed out) proves nothing.
    expect(nextSeedOkCommits([base], tip, "run", { ok: false, steps: [{ name: "validate", ok: false, code: -1, ms: 1, tail: "", timedOut: true }] })).toEqual([base]);
    expect(nextSeedOkCommits([tip, base], tip, "run", ok(true))).toEqual([tip, base]);
    const many = Array.from({ length: SEED_OK_COMMITS }, (_, i) => i.toString(16).padStart(40, "0"));
    const next = nextSeedOkCommits(many, tip, "skip", ok(true));
    expect(next).toHaveLength(SEED_OK_COMMITS);
    expect(next[0]).toBe(tip);
  });
});

describe("failureLine", () => {
  it("reports the error header of a Vitest EACCES crash whose output ends in an error-object dump", () => {
    const path = "/var/lib/shrincs-train/work/batch-123/vitest.config.ts.timestamp-1780000000000-abc.mjs";
    const tail = [
      " RUN  v5.1.2 /var/lib/shrincs-train/work/batch-123",
      "",
      " ⎯⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯⎯",
      "",
      " FAIL  scripts/test/seed.test.ts [ scripts/test/seed.test.ts ]",
      ` Error: EACCES: permission denied, open '${path}'`,
      "  ❯ loadConfigFromFile node_modules/vite/dist/node/chunks/config.js:35458:11",
      "  ❯ loadConfigFromFile node_modules/vitest/dist/chunks/configLoader.js:12:5",
      "",
      " ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯",
      " {",
      "   errno: -13,",
      "   code: 'EACCES',",
      "   syscall: 'open',",
      `   path: '${path}'`,
      " }",
    ].join("\n");
    expect(failureLine({ tail })).toBe(`Error: EACCES: permission denied, open '${path}'`);
  });

  it("strips ANSI colors and reports the failing assertion of a normal Vitest FAIL", () => {
    const tail = [
      "\u001b[2m RUN \u001b[22m v5.1.2 /w",
      "\u001b[31m FAIL \u001b[39m scripts/test/seed.test.ts > seed > matches baseline",
      "\u001b[31mAssertionError: expected 2 to be 1\u001b[39m",
      " ❯ scripts/test/seed.test.ts:42:10",
      " 40|   expect(count).toBe(1)",
      "   |                ^",
      " 41| }",
      " ⎯⎯⎯⎯⎯⎯",
      " }",
    ].join("\n");
    expect(failureLine({ tail })).toBe("AssertionError: expected 2 to be 1");
  });

  it("falls back to the FAIL line when no assertion header follows it", () => {
    const tail = [
      " FAIL  scripts/test/seed.test.ts [ scripts/test/seed.test.ts ]",
      " Test Files  1 failed (1)",
      " }",
    ].join("\n");
    expect(failureLine({ tail })).toBe("FAIL scripts/test/seed.test.ts [ scripts/test/seed.test.ts ]");
  });

  it("handles single-line errors and skips stack frames and punctuation-only tails", () => {
    expect(failureLine({ tail: "TypeError: cannot read properties of undefined (reading 'x')" })).toBe(
      "TypeError: cannot read properties of undefined (reading 'x')",
    );
    expect(failureLine({ tail: "ENOENT: no such file or directory, open '/missing'" })).toBe(
      "ENOENT: no such file or directory, open '/missing'",
    );
    expect(failureLine({ tail: "something broke\n    at run (checks.ts:10:5)\n    at main (cli.ts:1:1)\n}" })).toBe(
      "something broke",
    );
    expect(failureLine({ tail: "" })).toBe("no output");
  });

  it("skips error-object property dumps when no error header is present", () => {
    const tail = ["the operation failed", "{", "  errno: -13,", "  code: 'EACCES',", "}"].join("\n");
    expect(failureLine({ tail })).toBe("the operation failed");
  });

  it("keeps CLI `error:` headers instead of treating them as error-object property dumps", () => {
    const tail = ["Checking files...", "error: failed to compile foo.ts", "Done in 1.2s"].join("\n");
    expect(failureLine({ tail })).toBe("error: failed to compile foo.ts");
  });

  it("bounds the reported line to 300 characters", () => {
    const tail = `Error: ${"x".repeat(400)}`;
    expect(failureLine({ tail })).toHaveLength(300);
  });
});

describe("runStep process group cleanup", () => {
  it("defaults the per-step timeout to 25 minutes for full-corpus validation on m9g.large", () => {
    expect(DEFAULT_STEP_TIMEOUT_MS).toBe(25 * 60_000);
  });

  it("kills the entire detached process group (including grandchildren) on timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "train-checks-pg-"));
    const pidFile = join(dir, "grandchild.pid");
    try {
      const res = await Effect.runPromise(
        runStep(
          {
            name: "validate",
            argv: ["sh", "-c", `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`],
          },
          dir,
          { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          300,
        ),
      );
      expect(res.ok).toBe(false);
      expect(res.tail).toBe("step timed out");
      expect(res.timedOut).toBe(true);

      const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
      // Give the OS a moment to reap the SIGKILLed grandchild, then verify ESRCH.
      let alive = true;
      for (let i = 0; i < 20; i++) {
        try {
          process.kill(grandchildPid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") {
            alive = false;
            break;
          }
        }
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("check timeouts (2027-01-01)", () => {
  it("keeps the last 4 KiB of what a timed-out step printed, and never sets timedOut on a normal exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "train-checks-timeout-"));
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
    try {
      const slow = await Effect.runPromise(
        runStep(
          { name: "validate", argv: ["sh", "-c", "i=0; while [ $i -lt 300 ]; do echo line-$i-xxxxxxxxxxxxxxxxxxxx; i=$((i+1)); done; sleep 30"] },
          dir,
          env,
          2_000,
        ),
      );
      expect(slow.timedOut).toBe(true);
      expect(slow.code).toBe(-1);
      expect(Buffer.byteLength(slow.tail)).toBeLessThanOrEqual(TIMEOUT_TAIL_BYTES);
      expect(slow.tail).toContain("line-299-");
      expect(slow.tail).not.toContain("line-0-");

      const failed = await Effect.runPromise(runStep({ name: "validate", argv: ["sh", "-c", "echo boom; exit 3"] }, dir, env, 5_000));
      expect(failed).toMatchObject({ ok: false, code: 3 });
      expect(failed.timedOut).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not start seed-baseline after validate timed out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "train-checks-group-"));
    const marker = join(dir, "seed-ran");
    try {
      const steps = await Effect.runPromise(
        runStepsInOrder(
          [
            { name: "validate", argv: ["sh", "-c", "sleep 30"] },
            { name: "seed-baseline", argv: ["sh", "-c", `touch ${JSON.stringify(marker)}`] },
          ],
          dir,
          { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          300,
        ),
      );
      expect(steps.map((s) => [s.name, s.timedOut])).toEqual([["validate", true]]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps running later steps after a step fails for real", async () => {
    const dir = mkdtempSync(join(tmpdir(), "train-checks-group-"));
    const marker = join(dir, "seed-ran");
    try {
      const steps = await Effect.runPromise(
        runStepsInOrder(
          [
            { name: "validate", argv: ["sh", "-c", "exit 1"] },
            { name: "seed-baseline", argv: ["sh", "-c", `touch ${JSON.stringify(marker)}`] },
          ],
          dir,
          { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          10_000,
        ),
      );
      expect(steps.map((s) => [s.name, s.ok, s.timedOut])).toEqual([["validate", false, undefined], ["seed-baseline", true, undefined]]);
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives all steps one time budget, so a slow validate leaves seed-baseline only the rest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "train-checks-group-"));
    try {
      const steps = await Effect.runPromise(
        runStepsInOrder(
          [
            { name: "validate", argv: ["sh", "-c", "sleep 0.6"] },
            { name: "seed-baseline", argv: ["sh", "-c", "sleep 30"] },
          ],
          dir,
          { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          1_500,
        ),
      );
      expect(steps.map((s) => [s.name, s.ok, s.timedOut])).toEqual([["validate", true, undefined], ["seed-baseline", false, true]]);
      expect(steps.reduce((n, s) => n + s.ms, 0)).toBeLessThan(5_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies a run as timed out only when no step failed for real, and reads an older checker's timeout", () => {
    const timedOut = { name: "seed-baseline" as const, ok: false, code: -1, ms: 9, tail: "partial", timedOut: true };
    const real = { name: "validate" as const, ok: false, code: 1, ms: 1, tail: "error reviews/REV-000001.md: bad" };
    const legacy = { name: "validate" as const, ok: false, code: -1, ms: 600_000, tail: "step timed out" };
    const pass = { name: "validate" as const, ok: true, code: 0, ms: 1, tail: "" };
    expect(timedOutStep([pass, timedOut])).toBe(timedOut);
    expect(timedOutStep([real, timedOut])).toBeUndefined();
    expect(timedOutStep([legacy])).toBe(legacy);
    expect(timedOutStep([real])).toBeUndefined();
    expect(timedOutStep([pass])).toBeUndefined();
  });

  it("blames no record from a timed-out step's partial output", () => {
    const tail = "error reviews/REV-000001.md: [schema.missing] missing field";
    expect(failingRecordPaths({ name: "validate", tail, timedOut: true }, ["reviews/REV-000001.md"]).size).toBe(0);
    expect(failingRecordPaths({ name: "validate", tail }, ["reviews/REV-000001.md"]).size).toBe(1);
  });

  it("trims to a byte budget without splitting a multi-byte character", () => {
    expect(tailUtf8("abc", 10)).toBe("abc");
    expect(tailUtf8("aéé", 3)).toBe("é");
    expect(tailUtf8("a€", 2)).toBe("");
  });
});

describe("sanitizeCheckEnv", () => {
  it("allows checker validate and Vitest cache/worker env vars while stripping secrets and unlisted vars", () => {
    const allowedCacheEnv = {
      PATH: "/opt/shrincs-train/current/bin:/usr/bin:/bin",
      HOME: "/var/lib/shrincs-validate",
      NODE_ENV: "test",
      XDG_CACHE_HOME: "/var/lib/shrincs-validate/.cache",
      SHRINCS_VALIDATE_CACHE: "1",
      SHRINCS_VALIDATE_CACHE_DIR: "/var/lib/shrincs-validate/validate-cache",
      SHRINCS_VALIDATE_WORKERS: "4",
      SHRINCS_VALIDATE_BATCH_DIR: "/var/lib/shrincs-validate/validate-batches",
      SHRINCS_VITEST_CACHE_DIR: "/var/lib/shrincs-validate/vitest-cache",
      SHRINCS_VITEST_MAX_WORKERS: "4",
      VITEST_FS_MODULE_CACHE_PATH: "/var/lib/shrincs-validate/vitest-cache/fs-module-cache",
    };

    const sanitized = sanitizeCheckEnv({
      ...allowedCacheEnv,
      CHECKER_SOCKET: "/run/shrincs-train/checker.sock",
      WORK_DIR: "/var/lib/shrincs-train/work",
      CONTEXT_DIR: "/var/lib/shrincs-train/context",
      GH_TOKEN: "ghs_secret",
      GITHUB_TOKEN: "ghp_secret",
      AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "super-secret",
      AWS_SESSION_TOKEN: "session-secret",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      UNLISTED_VAR: "drop-me",
      UNDEF_VAR: undefined,
    });

    expect(sanitized).toEqual(allowedCacheEnv);
  });

  it("keeps every non-daemon Environment= entry configured in shrincs-train-checker.service", () => {
    const unitPath = join(import.meta.dirname, "../../train-host/systemd/shrincs-train-checker.service");
    const unit = readFileSync(unitPath, "utf8");
    const daemonOnly = new Set(["CHECKER_SOCKET", "WORK_DIR", "CONTEXT_DIR"]);
    const unitEnv: Record<string, string> = {};
    for (const m of unit.matchAll(/^Environment=([A-Z0-9_]+)=(.+)$/gm)) {
      unitEnv[m[1]!] = m[2]!;
    }

    const sanitized = sanitizeCheckEnv(unitEnv);
    for (const [key, value] of Object.entries(unitEnv)) {
      if (daemonOnly.has(key)) {
        expect(sanitized[key], key).toBeUndefined();
      } else {
        expect(sanitized[key], key).toBe(value);
      }
    }
  });

  it("forwards allowed cache env vars to spawned check steps while withholding secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "train-checks-env-"));
    try {
      const res = await Effect.runPromise(
        runStep(
          {
            name: "validate",
            argv: [
              "sh",
              "-c",
              "printf '%s|%s|%s|%s' \"$SHRINCS_VALIDATE_CACHE\" \"$SHRINCS_VALIDATE_CACHE_DIR\" \"$VITEST_FS_MODULE_CACHE_PATH\" \"$GH_TOKEN\"",
            ],
          },
          dir,
          {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            SHRINCS_VALIDATE_CACHE: "1",
            SHRINCS_VALIDATE_CACHE_DIR: "/var/lib/shrincs-validate/validate-cache",
            VITEST_FS_MODULE_CACHE_PATH: "/var/lib/shrincs-validate/vitest-cache/fs-module-cache",
            GH_TOKEN: "ghs_must_not_leak",
          },
          5_000,
        ),
      );
      expect(res.ok).toBe(true);
      expect(res.tail).toBe("1|/var/lib/shrincs-validate/validate-cache|/var/lib/shrincs-validate/vitest-cache/fs-module-cache|");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
