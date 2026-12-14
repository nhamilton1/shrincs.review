import { resolve } from "node:path";
import { expect, it } from "@effect/vitest";
import { backfill } from "../src/autoreview.ts";
import { makeEnv, REAL_ROOT } from "./helpers.ts";

it("backfill reads unrelated subjects once per pass and keeps draft nodes in repository order", () => {
  const { ctx } = makeEnv({ root: resolve(REAL_ROOT, "tests/fixtures/content") });
  const repo = ctx.repo!;
  const ids = ["SPC-state-management", "CON-one-time-signature", "CON-merkle-tree"];
  const nodes = ids.map((id) => repo.nodes.find((n) => n.data.id === id)!);
  const first = repo.reviews.find((r) => r.data.id === "REV-000100")!;
  const second = { ...first, data: { ...first.data, id: "REV-000101", authors: [9000099] } };
  let reads = 0;
  const unrelated = {
    ...first,
    data: { ...first.data, get subject() { reads++; return "CON-one-time-signature-extra"; } },
  };
  const reviews = [first, unrelated, second];
  ctx.repo = { ...repo, findings: [], nodes, reviews };
  const drafts = () => backfill(ctx, { kind: "object", dryRun: true }, "operator:test", "dry").would_queue;
  expect(drafts()).toEqual(["SPC-state-management", "CON-merkle-tree"]);
  expect(reads).toBe(1);
  reviews.pop();
  expect(drafts()).toEqual(ids);
  expect(reads).toBe(2);
});
