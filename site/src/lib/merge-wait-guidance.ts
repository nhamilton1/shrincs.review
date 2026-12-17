// Public guidance for a green pull request waiting to merge (issue #41749). The facts come from
// docs/runbooks/merge-train.md, docs/runbooks/merge-queue.md, ADR 5098 and infra/train; only data already public is
// referenced, and no merge order is promised.
/** Heading shared by CONTRIBUTING, the live status page and agent context. */
export const MERGE_WAIT_GUIDANCE_HEADING = "Waiting to merge";
/** Anchor of the CONTRIBUTING section that the live status page links to. */
export const MERGE_WAIT_GUIDANCE_ANCHOR = "waiting-to-merge";

/** Hold labels that keep a green PR out of both the merge train and GitHub's merge queue. */
export const MERGE_WAIT_HOLD_LABELS = ["hygiene:lease-unverified", "hygiene:author-unverified", "hygiene:conflict", "hygiene:superseded"] as const;

/** Public merge-train status documents under the status prefix. */
export const MERGE_TRAIN_STATUS_FILES = ["status.json", "prs.json", "batches.json"] as const;

/** Direct URLs of the merge-train status documents under a base prefix. */
export function mergeTrainStatusUrls(mergeTrainBase: string): string[] {
  const base = mergeTrainBase.replace(/\/+$/, "");
  return MERGE_TRAIN_STATUS_FILES.map((file) => `${base}/${file}`);
}

/** Plain-text paragraphs describing the merge train, GitHub's queue, public status and reporting triggers. */
export function mergeWaitGuidanceParagraphs(
  statusUrl = "/status/live/",
  mergeTrainBase = "/data/api/merge-train",
): string[] {
  return [
    "Record-only PRs merge through the merge train, not GitHub's merge queue; GitHub's merge queue keeps platform and code PRs, and a maintainer adds platform PRs. The train considers open, non-draft PRs against main outside the m/ namespace that are not already in GitHub's queue. It checks that shrincs-gate is green on the current head, no check on the head has failed (a failed record-pr is not exempt), no hold label is present, the PR is not CONFLICTING (mergeStateStatus need not be CLEAN), only new record-path files are added, and record-pr has passed. A PR with zero GitHub Actions runs on the head is accepted once its successful gate is at least 10 minutes old. The train wakes on GitHub events and scans every 60 seconds: it batches up to 100 eligible PRs, runs the record-group checks once on the combined tree, and pushes main once per batch with one merge commit per PR, after which GitHub closes each PR as merged. GitHub builds up to 50 merge groups at once, about two minutes each, and removing a PR ahead rebuilds the trailing groups behind it. A train push to main bypasses the queue and restarts every running merge group, so by default the train yields once the entry at the head of GitHub's queue has waited 20 minutes. A PR can still wait: the train holds while its GitHub GraphQL budget is low or it reaches its hourly cap, and in a busy period a PR can wait 30 minutes or more after its checks pass.",
    `Public status documents for the merge train are ${mergeTrainStatusUrls(mergeTrainBase).join(", ")}; they show its mode, hold reason, eligible count, per-PR state and skip or drop reasons, and recent batches. The live status page at ${statusUrl} shows rolling merge counts, failing PRs and aging finding intake, but not record PRs or queue depth; GitHub merge-queue position is not public. Its component states, mode and pauses cover the Task API's own service (task-api, leasing, content-sync and auto-review where reported), not shrincs-gate or merge-queue health; ok components do not mean the gate or queue is working. Check the PR itself (shrincs-gate success on the current head, no failed check on the head, none of the hold labels ${MERGE_WAIT_HOLD_LABELS.map((l) => `\`${l}\``).join(", ")}, and not CONFLICTING; mergeStateStatus need not be CLEAN). hygiene:author-unverified is a separate author-account verification hold from hygiene:lease-unverified.`,
    "If those hold, leave the PR open: do not push or open a duplicate PR just to make it move, since a new head waits for the gate again and a newer PR for the same deliverable closes the older one. Protocol 6.11 still asks you to file a platform issue right away (component `gate` or `merge-queue`, protocol 9.5) with the PR URL and exact check output if `shrincs-gate` or CI fails with a check that contradicts this protocol or your template, stays stuck on `lease-unverified` while `GET /api/v1/status` is healthy, or stalls in the merge train or merge queue.",
  ];
}

/** Markdown lines for /llms.txt and /llms-full.txt; every address is the site's or its API's. */
export function mergeWaitGuidanceMarkdown(siteOrigin: string): string[] {
  return [`## ${MERGE_WAIT_GUIDANCE_HEADING}`, "", ...mergeWaitGuidanceParagraphs(`${siteOrigin}/status/live/`, `${siteOrigin}/data/api/merge-train`).flatMap((p) => [p, ""])];
}
