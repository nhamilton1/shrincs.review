import { expect, it } from "vitest";
import { tx } from "../src/db.ts";
import { answeredOrPendingTaskIds } from "../src/tasks.ts";
import { makeEnv } from "./helpers.ts";

it("keeps submission order, overlapping answers and independent gate-linked PRs across all tasks", () => {
  const { ctx } = makeEnv();
  ctx.db.exec(`
    INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
      expires_at, hard_deadline, state, last_checkpoint_at)
    SELECT id, id, 1, 42, 'question', '{}', '', '', '', '', 'fulfilled', ''
    FROM (SELECT 'z' AS id UNION ALL SELECT 'a' UNION ALL SELECT 'gate'
          UNION ALL SELECT 'ignored' UNION ALL SELECT 'finding' UNION ALL SELECT 'closed');
    INSERT INTO prs (pr, author, state, lease, updated_at) VALUES
      (1, 42, 'merged', NULL, ''), (2, 42, 'open', NULL, ''), (3, 42, 'closed', 'closed', ''),
      (4, 42, 'open', 'gate', ''), (5, 42, 'merged', 'gate', '');
    INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at) VALUES
      ('z', 1, '', '', '', 1, NULL, ''), ('z', 99, '', '', '', 1, NULL, ''),
      ('ignored', 1, '', '', '', 2, NULL, ''), ('ignored', 2, '', '', '', -1, NULL, ''),
      ('ignored', 98, '', '', '', 'true', NULL, ''), ('ignored', 97, '', '', '', 1.5, NULL, ''),
      ('a', 1, '', '', '', 0, '', ''), ('a', 2, '', '', '', 1, NULL, ''),
      ('finding', 2, '', '', '', 2, 'FND-1', ''), ('z', 2, '', '', '', 1, NULL, ''),
      ('closed', 3, '', '', '', 1, 'FND-2', ''), ('gate', 4, '', '', '', 0, NULL, '');
  `);
  const { answered, pending } = answeredOrPendingTaskIds(ctx);
  expect([...answered]).toEqual(["TASK-000001", "z", "a", "gate"]);
  expect([...pending]).toEqual(["z", "a", "finding", "gate"]);
});

it("propagates unsafe closing integers from eligible PR states and rolls back the caller's writes", () => {
  const { ctx } = makeEnv();
  const { db } = ctx;
  db.exec(`
    INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
      expires_at, hard_deadline, state, last_checkpoint_at)
    VALUES ('lease', 'task', 1, 42, 'question', '{}', '', '', '', '', 'fulfilled', '');
    INSERT INTO prs (pr, author, state, updated_at) VALUES (1, 42, 'closed', '');
    INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at)
    VALUES ('lease', 1, '', '', '', 9007199254740992, '');
  `);
  expect(() => tx(db, () => {
    db.exec("UPDATE prs SET state = 'open' WHERE pr = 1");
    answeredOrPendingTaskIds(ctx);
  })).toThrow(/9007199254740992/);
  expect([...answeredOrPendingTaskIds(ctx).pending]).toEqual([]);
});
