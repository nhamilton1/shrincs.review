// Regression for #56575: /llms.txt and /llms-full.txt must name the commit that distances in the
// spec-version map are measured to (the chain's zero-distance reference row), and must label the
// historical R0 row "canonical at R0" instead of the ambiguous "canonical pin".
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../..");
const FIXTURE_CONTENT = join(ROOT, "tests/fixtures/content");
const FIXTURE_SNAPSHOT = join(ROOT, "tests/fixtures/api-snapshot.json");
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function renderFeeds(contentRoot: string): { txt: string; full: string } {
  const script = `
    const m = await import("./site/src/lib/agent-context.ts");
    process.stdout.write(JSON.stringify({ txt: m.llmsTxt(), full: m.llmsFullTxt() }));
  `;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CONTENT_ROOT: contentRoot,
    API_SNAPSHOT: FIXTURE_SNAPSHOT,
    SITE_ORIGIN: "https://shrincs.review",
  };
  delete env.SHRINCS_PRELOADED_REPO_JSON;
  const run = spawnSync("bun", ["-e", script], { cwd: ROOT, env, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as { txt: string; full: string };
}

function contentWithR4Map(): string {
  const dir = mkdtempSync(join(tmpdir(), "shrincs-version-map-"));
  tempDirs.push(dir);
  const content = join(dir, "content");
  cpSync(FIXTURE_CONTENT, content, { recursive: true });
  writeFileSync(join(content, "baseline/CURRENT"), "R4\n");
  mkdirSync(join(content, "baseline/R4"), { recursive: true });
  cpSync(join(ROOT, "baseline/R4/spec-versions.json"), join(content, "baseline/R4/spec-versions.json"));
  return content;
}

function row(feed: string, shortCommit: string): string {
  const line = feed.split("\n").find((l) => l.startsWith(`- ${shortCommit}:`));
  expect(line, `row for ${shortCommit}`).toBeDefined();
  return line!;
}

describe("agent-context spec-version map (#56575)", () => {
  it("renders the R0 row as canonical at R0 with distance to the reference commit aba7b30", () => {
    const feeds = renderFeeds(contentWithR4Map());
    for (const feed of [feeds.txt, feeds.full]) {
      expect(row(feed, "5a6878a")).toBe(
        "- 5a6878a: baseline R0 (canonical at R0) (57 commits behind aba7b30); used by PIN-R0-bip, PIN-R0-bip-impl, PIN-R0-bip-vectors",
      );
      expect(row(feed, "4a01ad5")).toBe(
        "- 4a01ad5: BIP PR 2407 rendered content (PIN-R4-bip, primary spec); baseline R1/R2/R3 (7 commits behind aba7b30); used by PIN-R4-bip, PIN-R3-bip, PIN-R1-bip, PIN-R2-bip",
      );
      expect(row(feed, "aba7b30")).toBe(
        "- aba7b30: SHRINCS/shrincs-bip main head at R3/R4 (drafting repo, impl, vectors); used by PIN-R4-bip-src, PIN-R4-bip-impl, PIN-R4-bip-vectors",
      );
      expect(feed).not.toContain("canonical pin");
      expect(feed).not.toContain("behind the canonical");
    }
  });

  it("renders the current zero-distance row without a distance suffix and derives the reference from spec-versions.json", () => {
    const content = mkdtempSync(join(tmpdir(), "shrincs-version-map-fixture-"));
    tempDirs.push(content);
    cpSync(FIXTURE_CONTENT, content, { recursive: true });
    const feeds = renderFeeds(content);
    for (const feed of [feeds.txt, feeds.full]) {
      expect(row(feed, "f6ec72b")).toBe(
        "- f6ec72b: fixture node (27 commits behind 5a6878a); used by PIN-R0-impl-yuvadm",
      );
      expect(row(feed, "5a6878a")).toBe(
        "- 5a6878a: fixture canonical; used by PIN-R0-bip",
      );
    }
  });
});
