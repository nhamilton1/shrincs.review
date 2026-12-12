import { expect, it } from "vitest";
import { appendAudit, listAudit } from "../src/audit.ts";
import { get } from "../src/db.ts";
import { canonical, sha256 } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

it("scrubs nested audit data before storage and exposes the verified head at GET /api/v1/audit/verify", async () => {
  const env = makeEnv();
  const entry = appendAudit(env.ctx.db, {
    at: env.clock.now().toISOString(), actor: "public", op: "test.scrub", object: "batch", request_id: "audit-test",
    data: { token: "dummy", items: [{ id: 1, Email: "test@example.invalid", details: { access_token: "dummy", active: false } }, null] },
  });
  expect(listAudit(env.ctx.db, { object: "batch" })[0]?.data).toEqual({ items: [{ id: 1, details: { active: false } }, null] });
  const response = await env.req("GET", "/api/v1/audit/verify");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, bad_seq: null, head: entry.hash });
});

it.each(["pr.closed", "pr.merged"])("keeps intake redacted through pr.synchronized and %s", async (type) => {
  const env = makeEnv();
  const m = await env.browserSignIn(1, "maint");
  const content = { title: "Sample", claim: "Private claim", body: "Private body" };
  const finding = { id: "FND-000091", ...content, finding_type: "docs", claimed_severity: "low" };
  const submission = { pr: 91, author: 460, finding, submission_gate: "passed" };
  const opened = await env.internal("/internal/events", { type: "pr.opened", ...submission });
  expect(await opened.json()).toMatchObject({ result: { intake: finding.id } });
  const control = await env.req("POST", "/api/v1/admin/control", {
    headers: { cookie: m.cookie, origin: "https://shrincs.review", "x-csrf-token": m.csrf },
    body: { action: "redact", object: finding.id, category: "pii", reason: "Contains personal data" },
  });
  expect(control.status).toBe(200);
  const intake = () => get<{ redaction: string }>(env.ctx.db, "SELECT state, title, claim, body, redaction FROM intake WHERE id = ?", finding.id);
  const redacted = intake();
  expect(redacted).toMatchObject({ state: "redacted", title: "[redacted]", claim: "", body: "" });
  expect(JSON.parse(redacted!.redaction)).toMatchObject({
    category: "pii", reason: "Contains personal data", content_sha256: sha256(canonical(content)),
  });
  const synced = await env.internal("/internal/events", { type: "pr.synchronized", ...submission });
  expect(await synced.json()).toMatchObject({ result: { pr: 91, recorded: true } });
  expect(intake()).toEqual(redacted);
  const terminal = await env.internal("/internal/events", { type, pr: submission.pr });
  expect(await terminal.json()).toMatchObject({ result: { pr: 91, state: type === "pr.closed" ? "closed" : "merged" } });
  expect(intake()).toEqual(redacted);
  const page = await env.req("GET", `/findings/${finding.id}`);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain(`${finding.id}: redacted`);
  for (const value of Object.values(content)) expect(html).not.toContain(value);
});
