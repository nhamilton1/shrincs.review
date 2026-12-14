import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { buildJob, enqueueFromImport } from "../src/autoreview.ts";
import { get, run } from "../src/db.ts";
import { deriveCtx } from "../src/tasks.ts";
import { makeEnv, REAL_ROOT } from "./helpers.ts";

it("selects candidates and builds finding payloads without reading prior designations", () => {
  const { ctx } = makeEnv({ root: resolve(REAL_ROOT, "tests", "fixtures", "content") });
  ctx.policy = structuredClone(ctx.policy);
  ctx.policy.quorum.auto_review_min_swarm_reviews = 2;
  ctx.autoReview = { functionName: "test", model: "test", invoke: async () => {} };
  run(ctx.db, `INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence,
    citations, reasoning, model, cost_micros, effect, at)
    VALUES ('FND-000001','finding','prior','old','valid','medium',0.9,'[]','checked','test',1,'decides',?)`, ctx.now().toISOString());

  const prepare = vi.spyOn(ctx.db, "prepare");
  const reads = () => prepare.mock.calls.filter(([sql]) => /\bdesignations\b/i.test(sql)).length;
  enqueueFromImport(ctx, ctx.repo!, "import");
  const candidateReads = reads();
  const job = get<Parameters<typeof buildJob>[1]>(ctx.db, "SELECT * FROM auto_review_jobs WHERE object = 'FND-000001'")!;
  expect(job.state).toBe("backlog");
  prepare.mockClear();
  const payload = buildJob(ctx, job, 2_000_000);
  expect(payload.reviews?.map((r) => r.id)).toEqual(["REV-000001", "REV-000002", "REV-000003"]);
  expect({ candidateReads, payloadReads: reads() }).toEqual({ candidateReads: 0, payloadReads: 0 });

  const snapshot = deriveCtx(ctx);
  expect(reads()).toBe(1);
  run(ctx.db, "DELETE FROM designations WHERE object = ?", job.object);
  expect(snapshot.designation?.(job.object)?.verdict).toBe("valid");
  expect(deriveCtx(ctx).designation?.(job.object)).toBeUndefined();
});
