import { resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createApp } from "../src/app.ts";
import { all, run } from "../src/db.ts";
import { makeEnv, REAL_ROOT } from "./helpers.ts";

it("gates settlement on the first startup import and queues changed findings on restart", async () => {
  const root = resolve(REAL_ROOT, "tests", "fixtures", "content");
  const ungated = makeEnv({ root });
  const ledger = "SELECT event FROM ledger WHERE subject = 'FND-000001'";
  expect(all(ungated.ctx.db, ledger)).toContainEqual({ event: "finding-accepted" });

  const { app, ctx } = makeEnv({
    root,
    autoReview: { functionName: "test-auto-reviewer", model: "test", invoke: async () => {} },
  });
  const jobs = "SELECT object, state FROM auto_review_jobs WHERE object IN ('FND-000001', 'FND-000004') ORDER BY state";
  // FND-000001 has quorum; FND-000004 has only one independent review.
  expect(all(ctx.db, ledger)).toEqual([]);
  expect(all(ctx.db, jobs)).toEqual([{ object: "FND-000001", state: "backlog" }]);
  await app.dispose();

  // Simulate a previous import of an older revision in the same database.
  run(ctx.db, "UPDATE auto_review_jobs SET content_hash = 'older-revision' WHERE object = 'FND-000001'");
  const restarted = createApp(ctx);
  onTestFinished(restarted.app.dispose);
  expect(all(ctx.db, ledger)).toEqual([]);
  expect(all(ctx.db, jobs)).toEqual([
    { object: "FND-000001", state: "backlog" },
    { object: "FND-000001", state: "queued" },
  ]);
});
