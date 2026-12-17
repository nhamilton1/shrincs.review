// Regression for issue 56691: a populated site-current release without site-current.json is a partial upload,
// not a first publish. Run the real workflow step with a fake gh so both asset lists are exercised.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = resolve(import.meta.dirname, "..", "..");
const WF = parse(readFileSync(join(ROOT, ".github", "workflows", "site.yml"), "utf8")) as {
  jobs?: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
};
const releaseStep = WF.jobs?.["site-publish"]?.steps?.find((step) => step.name === "update the site-current release")?.run;
if (!releaseStep) throw new Error("site-publish release step not found");
const SCRIPT = releaseStep;

const SHA = "b".repeat(40);
const PREV_SHA = "c".repeat(40);
const DIGEST = "d".repeat(64);

const GH_STUB = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GH_LOG"
cmd="$1"
sub="\${2:-}"
if [ "$cmd" = "release" ] && [ "$sub" = "view" ]; then
  if [ "\${GH_VIEW_FAIL:-0}" = 1 ]; then
    echo "release not found" >&2
    exit 1
  fi
  expr=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--jq" ]; then shift; expr="$1"; fi
    shift
  done
  printf '%s\\n' "$GH_ASSETS_JSON" | jq -r "$expr"
  exit 0
fi
if [ "$cmd" = "release" ] && [ "$sub" = "download" ]; then
  pattern=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--pattern" ]; then shift; pattern="$1"; fi
    shift
  done
  if [ -n "\${GH_POINTER_JSON:-}" ] && [ "$pattern" = "site-current.json" ]; then
    printf '%s\\n' "$GH_POINTER_JSON" > previous.json
    exit 0
  fi
  echo "no assets match the file pattern" >&2
  exit 1
fi
if [ "$cmd" = "api" ]; then
  printf '%s\\n' "\${GH_COMPARE_STATUS:-ahead}"
  exit 0
fi
exit 0
`;

function run(overrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pointer-diagnostic-"));
  const bin = join(dir, "bin");
  const log = join(dir, "gh.log");
  try {
    const gh = join(bin, "gh");
    spawnSync("mkdir", ["-p", bin]);
    writeFileSync(gh, GH_STUB);
    chmodSync(gh, 0o755);
    writeFileSync(join(dir, "bundle"), "bundle");
    writeFileSync(join(dir, "step.sh"), SCRIPT);
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      REPO: "shrincsnet/shrincs.review",
      BUNDLE: join(dir, "bundle"),
      GH_TOKEN: "x",
      DIGEST,
      GITHUB_SHA: SHA,
      GITHUB_RUN_ID: "500",
      GH_LOG: log,
      GH_ASSETS_JSON: JSON.stringify({ assets: [] }),
      ...overrides,
    };
    const result = spawnSync("bash", [join(dir, "step.sh")], { cwd: dir, env, encoding: "utf8" });
    let calls: string[] = [];
    try {
      calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    } catch {
      // The failure can happen before gh is called.
    }
    return { ...result, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const pointer = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ sha: PREV_SHA, run_id: 400, digest: `sha256:${"e".repeat(64)}`, ...overrides });

describe("site.yml pointer diagnostic", () => {
  it("reports a populated release with no pointer as a partial upload, not a first publish", () => {
    const r = run({ GH_ASSETS_JSON: JSON.stringify({ assets: [{ name: "site.tgz" }, { name: "site.tgz.sigstore.json" }] }) });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("::error::site-current release has assets (site.tgz,site.tgz.sigstore.json) but no site-current.json pointer");
    expect(r.stdout).toContain("restore the last verified pointer from the corresponding attested run");
    expect(r.stdout).toContain(".github/workflows/README.md");
    expect(`${r.stdout}\n${r.stderr}`).not.toContain("no assets match the file pattern");
    expect(r.calls.some((call) => call.startsWith("release download"))).toBe(false);
    expect(r.calls.some((call) => call.startsWith("release create"))).toBe(false);
    expect(r.calls.some((call) => call.startsWith("release upload"))).toBe(false);
  });

  it("treats an empty release asset list as bootstrap and uploads the pointer last", () => {
    const r = run({ GH_ASSETS_JSON: JSON.stringify({ assets: [] }) });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.some((call) => call.startsWith("release view site-current"))).toBe(true);
    expect(r.calls.some((call) => call.startsWith("release delete") || call.startsWith("release create"))).toBe(false);
    expect(r.calls.filter((call) => call.startsWith("release upload"))).toEqual([
      "release upload site-current site.tgz site.tgz.sigstore.json --repo shrincsnet/shrincs.review --clobber",
      "release upload site-current site-current.json --repo shrincsnet/shrincs.review --clobber",
    ]);
  });

  it("keeps release creation for the missing-release first publish", () => {
    const r = run({ GH_VIEW_FAIL: "1" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.some((call) => call.startsWith("release create site-current"))).toBe(true);
    expect(r.calls.filter((call) => call.startsWith("release upload"))).toHaveLength(2);
  });

  it("keeps the pointer validation and monotonic run and commit checks", () => {
    const populated = JSON.stringify({ assets: [{ name: "site-current.json" }, { name: "site.tgz" }] });
    const invalid = run({ GH_ASSETS_JSON: populated, GH_POINTER_JSON: "[]" });
    expect(invalid.status).toBe(1);
    expect(invalid.stdout).toContain("::error::site-current pointer is invalid");

    const older = run({ GH_ASSETS_JSON: populated, GH_POINTER_JSON: pointer({ run_id: 500 }) });
    expect(older.status, older.stderr).toBe(0);
    expect(older.stdout).toContain("run 500 is not newer than published run 500");
    expect(older.calls.some((call) => call.startsWith("release upload"))).toBe(false);

    const behind = run({ GH_ASSETS_JSON: populated, GH_POINTER_JSON: pointer(), GH_COMPARE_STATUS: "behind" });
    expect(behind.status, behind.stderr).toBe(0);
    expect(behind.stdout).toContain(`${SHA} is behind relative to published ${PREV_SHA}`);
    expect(behind.calls.some((call) => call.startsWith("release upload"))).toBe(false);

    const same = run({ GH_ASSETS_JSON: populated, GH_POINTER_JSON: pointer({ sha: SHA, digest: `sha256:${DIGEST}` }) });
    expect(same.status, same.stderr).toBe(0);
    expect(same.stdout).toContain("is unchanged; not publishing");
    expect(same.calls.some((call) => call.startsWith("release upload"))).toBe(false);
  });

  it("publishes a newer run whose commit is ahead", () => {
    const r = run({
      GH_ASSETS_JSON: JSON.stringify({ assets: [{ name: "site-current.json" }, { name: "site.tgz" }] }),
      GH_POINTER_JSON: pointer(),
      GH_COMPARE_STATUS: "ahead",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.some((call) => call.startsWith("release download site-current"))).toBe(true);
    expect(r.calls.filter((call) => call.startsWith("release upload"))).toHaveLength(2);
  });
});
