import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { failingRecordPaths, failureLine, recordGroupSteps, runStep } from "../src/checks.ts";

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
      "error findings/FND-131469/finding.md: [prior-work.citation-required] target SPC-1 already has prior swarm records (GRV-000001); cite at least one";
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
