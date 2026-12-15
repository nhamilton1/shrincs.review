import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { deriveFinding, type RecordFile, type ReviewFrontMatter } from "@shrincs/checker";
import { tx } from "../src/db.ts";
import { deriveCtx, deriveCtxWithoutDesignations, importRepo } from "../src/tasks.ts";
import { makeEnv, REAL_ROOT } from "./helpers.ts";

it.each([
  ["standard", deriveCtx],
  ["automatic", deriveCtxWithoutDesignations],
] as const)("%s review reads one current person row per reviewer", (_, derive) => {
  const { ctx, clock } = makeEnv();
  const { db } = ctx;
  const date = "2026-12-10";
  ctx.governance.badges = [{ id: 9001, login: "reviewer", path: 1, reason: "test", granted_by: "admin", date }];
  ctx.governance.conflicts = [{ login: "OTHER", relationship: "author", source: "test", date }];
  ctx.governance.implementers = [{
    id: 9001, login: "reviewer", scope: ["bip"], affiliation: "test", granted_by: "admin", granted_at: date, expires: "2026-12-11",
  }];
  db.prepare("INSERT INTO people(id,login,created_at,tier,updated_at) VALUES (9001,'reviewer',?,'T2',?)").run(date, date);
  db.prepare("INSERT INTO implementer_accepted(person,scope,at) VALUES (9002,'[]',?)").run(date);
  const { people } = derive(ctx);
  const prepare = vi.spyOn(db, "prepare");
  try {
    expect(people(9001)).toEqual({ tier: "T2", badge: true, conflicted: true });
    expect(prepare.mock.calls.filter(([sql]) => /\bFROM people\b/i.test(sql))).toHaveLength(1);
    expect(people(9002)).toEqual({ tier: "T1", badge: false, conflicted: true });
    expect(people(9003)).toEqual({ tier: "T1", badge: false, conflicted: false });
    clock.advance(86_400_000);
    expect(people(9001).conflicted).toBe(false);
    expect(() => tx(db, () => {
      db.exec("UPDATE people SET tier='T3', login='other' WHERE id=9001");
      expect(people(9001)).toEqual({ tier: "T3", badge: true, conflicted: true });
      prepare.mockImplementationOnce(() => { throw new Error("reviewer read failed"); });
      people(9001);
    })).toThrow("reviewer read failed");
    expect(people(9001)).toEqual({ tier: "T2", badge: true, conflicted: false });
  } finally {
    prepare.mockRestore();
  }
});

it("uses review submission/completion timestamp instead of lease claim time for same-day appeal reviews (#38125)", () => {
  const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
  const { ctx } = makeEnv({ root: CONTENT });
  const { db } = ctx;
  ctx.policy = structuredClone(ctx.policy);
  ctx.policy.quorum.auto_review_min_swarm_reviews = 2;
  ctx.autoReviewGate = true;
  importRepo(ctx, "init");

  const desAt = "2026-12-15T12:00:00Z";
  const claimedAt = "2026-12-15T10:00:00Z";
  const submittedAt = "2026-12-15T14:00:00Z";
  const endedAt = "2026-12-15T15:00:00Z";
  const day = "2026-12-15";

  // Pre-existing invalid designation on FND-000004 at 12:00 UTC.
  db.prepare(
    `INSERT INTO designations(object,kind,job,content_hash,verdict,severity,confidence,duplicate_of,citations,reasoning,model,cost_micros,effect,confirmed_by,confirmed_at,at)
     VALUES ('FND-000004','finding','job-1','hash-1','invalid',NULL,0.8,NULL,'[]','refuted','test-model',100,'decides',NULL,NULL,?)`,
  ).run(desAt);

  // Give badge to three independent appeal reviewers so 3 valid appeal reviews overturn the invalid designation.
  for (const [id, login] of [[9000001, "rev1"], [9000003, "rev3"], [9000004, "rev4"]] as const) {
    ctx.governance.badges.push({ id, login, path: 1, reason: "test", granted_by: "admin", date: day });
  }

  // Insert 3 appeal leases claimed BEFORE desAt (10:00Z) and submitted AFTER desAt (14:00Z) on the same UTC day.
  const appeals = [
    { revId: "REV-000901", leaseId: "LSE-000901", person: 9000001, pr: 901 },
    { revId: "REV-000902", leaseId: "LSE-000902", person: 9000003, pr: 902 },
    { revId: "REV-000903", leaseId: "LSE-000903", person: 9000004, pr: 903 },
  ];
  for (const [idx, a] of appeals.entries()) {
    db.prepare(
      `INSERT INTO leases(id,task,slot,holder,kind,agent,issued_at,last_heartbeat_at,expires_at,hard_deadline,state,ended_at,last_checkpoint_at)
       VALUES (?,'TASK-APPEAL',?,?,'finding-review','test',?,?,?,?,'submitted',NULL,?)`,
    ).run(a.leaseId, idx + 1, a.person, claimedAt, claimedAt, submittedAt, submittedAt, claimedAt);
    db.prepare(
      `INSERT INTO lease_ids(id,lease,prefix,person,at) VALUES (?,?,'REV',?,?)`,
    ).run(a.revId, a.leaseId, a.person, claimedAt);
    db.prepare(
      `INSERT INTO submissions(lease,pr,pr_url,claim_hash,receipt_time,closing,finding_id,at)
       VALUES (?,?,'https://github.com/shrincsnet/shrincs.review/pull/1','h',?,1,NULL,?)`,
    ).run(a.leaseId, a.pr, submittedAt, submittedAt);
  }

  // Also check: active lease with no submission and no ended_at returns undefined (not issued_at);
  // ended lease with no submission falls back to ended_at.
  db.prepare(
    `INSERT INTO leases(id,task,slot,holder,kind,agent,issued_at,last_heartbeat_at,expires_at,hard_deadline,state,ended_at,last_checkpoint_at)
     VALUES ('LSE-000904','TASK-APPEAL',4,9000005,'finding-review','test',?,?,?,?,'active',NULL,?)`,
  ).run(claimedAt, claimedAt, endedAt, endedAt, claimedAt);
  db.prepare(`INSERT INTO lease_ids(id,lease,prefix,person,at) VALUES ('REV-000904','LSE-000904','REV',9000005,?)`).run(claimedAt);

  db.prepare(
    `INSERT INTO leases(id,task,slot,holder,kind,agent,issued_at,last_heartbeat_at,expires_at,hard_deadline,state,ended_at,last_checkpoint_at)
     VALUES ('LSE-000905','TASK-APPEAL',5,9000006,'finding-review','test',?,?,?,?,'submitted',?,?)`,
  ).run(claimedAt, claimedAt, endedAt, endedAt, endedAt, claimedAt);
  db.prepare(`INSERT INTO lease_ids(id,lease,prefix,person,at) VALUES ('REV-000905','LSE-000905','REV',9000006,?)`).run(claimedAt);

  const dctx = deriveCtx(ctx);
  expect(dctx.reviewRecordedAt?.("REV-000901", 9000001, "FND-000004")).toBe(submittedAt);
  expect(dctx.reviewRecordedAt?.("REV-000904", 9000005, "FND-000004")).toBeUndefined();
  expect(dctx.reviewRecordedAt?.("REV-000905", 9000006, "FND-000004")).toBe(endedAt);

  const bundle = ctx.repo!.findings.find((b) => b.finding.data.id === "FND-000004")!;
  const base = bundle.reviews[0]!;
  const appealReviews: RecordFile<ReviewFrontMatter>[] = appeals.map((a) => ({
    ...base,
    path: base.path.replace("REV-000007", a.revId),
    data: {
      ...base.data,
      id: a.revId,
      authors: [a.person],
      lease: a.leaseId,
      created: day,
      updated: day,
    },
  }));
  const updatedBundle = { ...bundle, reviews: [...bundle.reviews, ...appealReviews] };
  const outcome = deriveFinding(updatedBundle, dctx);
  expect(outcome.state).toBe("accepted");
  expect(outcome.designation?.overturned).toBe(true);
});
