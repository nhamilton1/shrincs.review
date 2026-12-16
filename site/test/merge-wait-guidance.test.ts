// Public merge-wait guidance (issue #41749): docs, live status page and agent context agree on the merge train and
// GitHub's merge queue, and the guidance relies only on facts and public data already available.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MERGE_TRAIN_STATUS_FILES,
  MERGE_WAIT_GUIDANCE_ANCHOR,
  MERGE_WAIT_GUIDANCE_HEADING,
  MERGE_WAIT_HOLD_LABELS,
  mergeTrainStatusUrls,
  mergeWaitGuidanceMarkdown,
  mergeWaitGuidanceParagraphs,
} from "../src/lib/merge-wait-guidance.ts";

const ROOT = join(__dirname, "../..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
const MERGE_TRAIN_BASE = "https://shrincs.review/data/api/merge-train";

describe("public merge-wait guidance", () => {
  const paragraphs = mergeWaitGuidanceParagraphs("https://shrincs.review/status/live/", MERGE_TRAIN_BASE);

  it("describes the merge train for record-only PRs and GitHub's queue for platform and code PRs", () => {
    const text = paragraphs.join(" ");
    expect(text).toContain("Record-only PRs merge through the merge train, not GitHub's merge queue");
    expect(text).toContain("GitHub's merge queue keeps platform and code PRs");
    expect(text).toContain("no check on the head has failed (a failed record-pr is not exempt)");
    expect(text).toContain("the PR is not CONFLICTING (mergeStateStatus need not be CLEAN)");
    expect(text).toContain("record-pr has passed");
    expect(text).toContain("zero GitHub Actions runs on the head");
    expect(text).toContain("at least 10 minutes old");
    expect(text).toContain("scans every 60 seconds");
    expect(text).toContain("up to 100 eligible PRs");
    expect(text).toContain("runs the record-group checks once on the combined tree");
    expect(text).toContain("pushes main once per batch with one merge commit per PR");
    expect(text).toContain("closes each PR as merged");
    expect(text).toContain("up to 50 merge groups at once");
    expect(text).toContain("removing a PR ahead rebuilds the trailing groups behind it");
    expect(text).toContain("bypasses the queue and restarts every running merge group");
    expect(text).toContain("yields once the entry at the head of GitHub's queue has waited 20 minutes");
    expect(text).toContain("30 minutes or more");
  });

  it("names public train status, the live page, the PR signals and the author hold", () => {
    const text = paragraphs.join(" ");
    expect(MERGE_TRAIN_STATUS_FILES).toEqual(["status.json", "prs.json", "batches.json"]);
    const urls = mergeTrainStatusUrls(MERGE_TRAIN_BASE);
    expect(urls).toEqual([
      "https://shrincs.review/data/api/merge-train/status.json",
      "https://shrincs.review/data/api/merge-train/prs.json",
      "https://shrincs.review/data/api/merge-train/batches.json",
    ]);
    for (const url of urls) expect(text).toContain(url);
    expect(text).not.toContain("data/api/merge-train/ (");
    expect(text).toContain("mode, hold reason, eligible count, per-PR state and skip or drop reasons, and recent batches");
    expect(text).toContain("https://shrincs.review/status/live/");
    expect(text).toContain("not record PRs or queue depth");
    expect(text).toContain("merge-queue position is not public");
    expect(text).toContain("not CONFLICTING; mergeStateStatus need not be CLEAN");
    expect(text).not.toContain("mergeStateStatus CLEAN");
    for (const label of MERGE_WAIT_HOLD_LABELS) expect(text).toContain(label);
    expect(MERGE_WAIT_HOLD_LABELS).toContain("hygiene:author-unverified");
    expect(text).toContain("separate author-account verification hold");
    expect(text).toContain("Protocol 6.11");
  });

  it("preserves protocol 6.11's immediate, specific reporting triggers", () => {
    const text = paragraphs.join(" ");
    expect(text).toContain("file a platform issue right away");
    expect(text).toContain("component `gate` or `merge-queue`");
    expect(text).toContain("with the PR URL and exact check output");
    expect(text).toContain("contradicts this protocol or your template");
    expect(text).toContain("stays stuck on `lease-unverified` while `GET /api/v1/status` is healthy");
    expect(text).toContain("stalls in the merge train or merge queue");
    expect(text).not.toContain("well past what the queue load explains");
  });

  it("appears in CONTRIBUTING under the link target used by the status page", () => {
    const contributing = read("CONTRIBUTING.md");
    expect(contributing).toContain(`### ${MERGE_WAIT_GUIDANCE_HEADING}`);
    const sec = contributing.slice(contributing.indexOf(`### ${MERGE_WAIT_GUIDANCE_HEADING}`), contributing.indexOf("A PR whose `shrincs-gate` fails only")).replace(/\s+/g, " ");
    for (const phrase of [
      "Record-only PRs merge through the merge train, not GitHub's merge queue",
      "scans every 60 seconds",
      "up to 100 eligible PRs",
      "runs the record-group checks once on the combined tree",
      "pushes `main` once per batch with one merge commit per PR",
      "up to 50 merge groups at once",
      "removing a PR ahead rebuilds the trailing groups behind it",
      "bypasses the queue and restarts every running merge group",
      "waited 20 minutes",
      "30 minutes or more",
      "no check on the head has failed (a failed `record-pr` is not exempt)",
      "the PR is not `CONFLICTING`",
      "`mergeStateStatus`",
      "need not be `CLEAN`",
      "zero GitHub Actions runs on the head",
      "at least 10 minutes old",
      "https://shrincs.review/data/api/merge-train/status.json",
      "https://shrincs.review/data/api/merge-train/prs.json",
      "https://shrincs.review/data/api/merge-train/batches.json",
      "not record PRs or queue depth",
      "`hygiene:author-unverified`",
      "separate author-account verification hold",
      "file a platform issue right away",
      "component `gate` or `merge-queue`",
      "with the PR URL and exact check output",
      "contradicts this protocol or your template",
      "stays stuck on `lease-unverified` while `GET /api/v1/status` is healthy",
      "stalls in the merge train or merge queue",
      "Protocol 6.11",
      "/status/live/",
    ]) expect(sec).toContain(phrase);
    expect(sec).not.toContain("joins GitHub's merge queue on the merge-queue bot's scan");
    expect(sec).not.toMatch(/merge-train\/\s*\)/);
    expect(sec).not.toContain("`mergeStateStatus` `CLEAN`");
    expect(MERGE_WAIT_GUIDANCE_ANCHOR).toBe("waiting-to-merge");
    expect(MERGE_WAIT_GUIDANCE_HEADING.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-")).toBe(MERGE_WAIT_GUIDANCE_ANCHOR);
  });

  it("is rendered on /status/live/ and in llms.txt / llms-full.txt", () => {
    const live = read("site/src/pages/status/live.astro");
    expect(live).toContain("data-merge-wait-guidance");
    expect(live).toContain("mergeWaitGuidanceParagraphs()");
    const ctx = read("site/src/lib/agent-context.ts");
    expect(ctx.match(/mergeWaitGuidanceMarkdown\(/g)).toHaveLength(2);
    const md = mergeWaitGuidanceMarkdown("https://shrincs.review").join("\n");
    expect(md).toContain(`## ${MERGE_WAIT_GUIDANCE_HEADING}`);
    expect(md).toContain("https://shrincs.review/status/live/");
    for (const url of mergeTrainStatusUrls(MERGE_TRAIN_BASE)) expect(md).toContain(url);
    // Every address in it is the site's or its API's.
    for (const [url] of md.matchAll(/https?:\/\/[^\s`]+/g)) expect(url.startsWith("https://shrincs.review/") || url.startsWith("https://shrincs.review/api/"), url).toBe(true);
  });
});
