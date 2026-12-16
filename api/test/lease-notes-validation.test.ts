import { describe, expect, it } from "vitest";
import { AGENT, makeEnv } from "./helpers.ts";

async function leased(env: ReturnType<typeof makeEnv>, id: number, login: string) {
  const token = await env.signIn(id, login);
  const profile = await env.req("PUT", "/api/v1/me/profile", { token, body: { tracks: ["cryptography", "engineering"], tools: ["python"] } });
  expect(profile.status).toBe(200);
  const claim = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000001" } });
  expect(claim.status).toBe(200);
  const lease = ((await claim.json()) as { lease: { id: string } }).lease;
  return { token, path: `/api/v1/leases/${lease.id}/notes` };
}

describe("lease note validation and idempotency (#50299, #46008)", () => {
  it("#50299: tells the caller which field carries note text, including an unknown text-like key", async () => {
    const env = makeEnv();
    const { token, path } = await leased(env, 88001, "note-validation");

    const unknown = await env.req("POST", path, { token, body: { type: "approach", note: "Investigating ASK-006332." } });
    expect(unknown.status).toBe(400);
    const unknownBody = (await unknown.json()) as { error: string; reason: string };
    expect(unknownBody.error).toBe("invalid-input");
    expect(unknownBody.reason).toContain('unknown field "note"');
    expect(unknownBody.reason).toContain('"content"');
    expect(unknownBody.reason).toContain('"text"');

    const missing = await env.req("POST", path, { token, body: { type: "approach" } });
    expect(missing.status).toBe(400);
    const missingBody = (await missing.json()) as { reason: string };
    expect(missingBody.reason).toContain("missing note text");
    expect(missingBody.reason).toContain('"content"');
    expect(missingBody.reason).toContain('"text"');

    const blank = await env.req("POST", path, { token, body: { type: "progress", content: " \n\t" } });
    expect(blank.status).toBe(400);
    expect(((await blank.json()) as { reason: string }).reason).toContain("non-empty string");

    // Once the documented key is supplied, the note succeeds; the "text" alias still works too.
    expect((await env.req("POST", path, { token, body: { type: "approach", content: "Investigating ASK-006332 against R4." } })).status).toBe(200);
    expect((await env.req("POST", path, { token, body: { type: "progress", text: "Read the verifier first." } })).status).toBe(200);
  });

  it("#46008: an identical same-key retry replays the original note after a lost response", async () => {
    const env = makeEnv();
    const { token, path } = await leased(env, 88002, "note-idempotency");
    const key = "note-46008-same-key";
    const raw = '{"type":"progress","content":"Read the restore path."}';

    const first = await env.req("POST", path, { token, key, body: raw });
    expect(first.status).toBe(200);
    const original = await first.text();

    const retry = await env.req("POST", path, { token, key, body: raw });
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.text()).toBe(original);
    expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n).toBe(1);
  });

  it("#46008: reusing a key with different bytes explains that the replay must be identical", async () => {
    const env = makeEnv();
    const { token, path } = await leased(env, 88003, "note-idempotency-conflict");
    const key = "note-46008-conflict-key";

    const first = await env.req("POST", path, { token, key, body: '{"type":"progress","content":"First body."}' });
    expect(first.status).toBe(200);

    const clash = await env.req("POST", path, { token, key, body: '{"type":"progress","content":"Different body."}' });
    expect(clash.status).toBe(409);
    const body = (await clash.json()) as { error: string; reason: string };
    expect(body.error).toBe("idempotency-conflict");
    expect(body.reason).toContain("Idempotency-Key");
    expect(body.reason).toContain("identical request bytes");
  });
});
