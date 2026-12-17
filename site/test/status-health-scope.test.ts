// Public status health scope (#37531): the status pages and merge-wait guidance must say that component states, mode
// and pauses cover the Task API's own service, not shrincs-gate or merge-queue health, and point to the separate
// merge-train status documents.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeWaitGuidanceParagraphs } from "../src/lib/merge-wait-guidance.ts";

const ROOT = join(__dirname, "../..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
const norm = (s: string) => s.replace(/\s+/g, " ");

describe("status health indicator scope", () => {
  it("states the Task API component scope and excludes gate and merge-queue health on /status/", () => {
    const page = norm(read("site/src/pages/status/index.astro"));
    expect(page).toContain("data-status-health-scope");
    expect(page).toContain("cover the Task API's own service (task-api, leasing, content-sync and auto-review, where reported)");
    expect(page).toContain("They do not include the health of <code>shrincs-gate</code> or the merge queue");
    expect(page).toContain("does not mean the gate or queue is working");
    for (const href of [
      "/data/api/merge-train/status.json",
      "/data/api/merge-train/prs.json",
      "/data/api/merge-train/batches.json",
    ]) expect(page).toContain(`href="${href}"`);
  });

  it("states the same scope and triage distinction on /status/live/", () => {
    const page = norm(read("site/src/pages/status/live.astro"));
    expect(page).toContain("data-status-health-scope");
    expect(page).toContain("cover the Task API's own service (task-api, leasing, content-sync and auto-review, where reported)");
    expect(page).toContain("not the health of <code>shrincs-gate</code> or the merge queue");
    expect(page).toContain("failing-PR and intake triage cards come from tracked PR checks and intake, not gate or queue health");
    expect(page).toContain("ok components do not mean the gate or queue is working");
  });

  it("agrees with the merge-wait guidance and contributor guide without inferring a missing heartbeat", () => {
    const text = norm(mergeWaitGuidanceParagraphs().join(" "));
    expect(text).toContain("Its component states, mode and pauses cover the Task API's own service");
    expect(text).toContain("not shrincs-gate or merge-queue health");
    expect(text).toContain("ok components do not mean the gate or queue is working");
    const contributing = norm(read("CONTRIBUTING.md"));
    const section = contributing.slice(
      contributing.indexOf("### Waiting to merge"),
      contributing.indexOf("A PR whose `shrincs-gate` fails only"),
    );
    expect(section).toContain(
      "Its component states, mode and pauses cover the Task API's own service (task-api, leasing, content-sync and auto-review where reported), not `shrincs-gate` or merge-queue health; ok components do not mean the gate or queue is working.",
    );
    for (const copy of [text, section]) expect(copy).not.toMatch(/heartbeat/i);
  });
});
