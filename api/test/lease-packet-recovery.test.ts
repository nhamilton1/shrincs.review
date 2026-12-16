// Regression coverage for lease work-packet recovery after a lost `/leases/next` response
// (issues #51930, #51776, #51501, #40184, #52198): same-key replay still returns the stored packet,
// and the authenticated holder of an active lease can opt in to recover the packet with include_packet=1.
import { expect, it } from "vitest";
import { AGENT, makeEnv, type TestEnv } from "./helpers.ts";

const json = async (response: Response) => (await response.json()) as any;

async function contributor(env: TestEnv, id: number, login: string): Promise<string> {
  const token = await env.signIn(id, login);
  const response = await env.req("PUT", "/api/v1/me/profile", {
    token,
    body: { capability: { tracks: ["cryptography"], tools: ["python"] } },
  });
  expect(response.status).toBe(200);
  return token;
}

it("keeps same-key replay and recovers the active work packet for its authenticated holder", async () => {
  const env = makeEnv();
  const owner = await contributor(env, 9_910_001, "packet-owner");
  const other = await contributor(env, 9_910_002, "packet-other");
  const body = { agent: AGENT };
  const key = "lost-next-response-key";
  const issued = await env.req("POST", "/api/v1/leases/next", { token: owner, key, body });
  expect(issued.status).toBe(200);
  const issuedText = await issued.text();
  const packet = JSON.parse(issuedText) as any;
  expect(issued.headers.get("idempotent-replayed")).toBeNull();
  const leaseId = packet.lease.id as string;

  // Existing replay: the same key returns the stored response and does not issue a second lease.
  const replay = await env.req("POST", "/api/v1/leases/next", { token: owner, key, body });
  expect(replay.status).toBe(200);
  expect(replay.headers.get("idempotent-replayed")).toBe("true");
  expect(await replay.text()).toBe(issuedText);
  expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM leases").get() as { n: number }).n).toBe(1);

  // The opt-in recovery read needs the owner and is excluded from public caches.
  const unauth = await env.req("GET", `/api/v1/leases/${leaseId}?include_packet=1`);
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("cache-control")).toBe("no-store");
  expect(await unauth.text()).toBe('{"error":"unauthenticated"}');
  const notOwner = await env.req("GET", `/api/v1/leases/${leaseId}?include_packet=1`, { token: other });
  expect(notOwner.status).toBe(404);
  expect(notOwner.headers.get("cache-control")).toBe("no-store");
  expect(await notOwner.text()).toBe('{"error":"invalid-input","reason":"not-found: lease"}');

  const counts = () => env.ctx.db.prepare(
    "SELECT (SELECT COUNT(*) FROM leases) AS leases, (SELECT COUNT(*) FROM notes) AS notes, (SELECT COUNT(*) FROM audit) AS audit, (SELECT COUNT(*) FROM idempotency) AS idempotency",
  ).get() as Record<string, number>;
  const before = counts();
  const recovered = await env.req("GET", `/api/v1/leases/${leaseId}?include_packet=1`, { token: owner });
  expect(recovered.status).toBe(200);
  expect(recovered.headers.get("cache-control")).toBe("no-store");
  expect(recovered.headers.get("x-frame-options")).toBe("DENY");
  const recoveredPacket = await json(recovered);
  expect(typeof recoveredPacket.boundary).toBe("string");
  expect(recoveredPacket.lease.id).toBe(leaseId);
  expect(recoveredPacket.lease.task).toBe(packet.lease.task);
  expect(recoveredPacket.task).toMatchObject({ id: packet.task.id, kind: packet.task.kind, template: packet.task.template });
  expect(recoveredPacket.knowledge_context).toBeDefined();
  expect(recoveredPacket.heartbeat).toEqual(packet.heartbeat);
  expect(recoveredPacket.reserved_ids).toEqual(packet.reserved_ids);
  expect(recoveredPacket.notes).toEqual(packet.notes);
  expect(counts()).toEqual(before);

  // Without the opt-in the public single-lease detail is unchanged and carries no work packet.
  const detail = await env.req("GET", `/api/v1/leases/${leaseId}`);
  expect(detail.status).toBe(200);
  const detailBody = await json(detail);
  expect(detailBody.id).toBe(leaseId);
  expect(detailBody.task).toBe(packet.lease.task);
  expect(detailBody.knowledge_context).toBeUndefined();
  expect(detailBody.subject).toBeUndefined();
  const zero = await env.req("GET", `/api/v1/leases/${leaseId}?include_packet=0`, { token: owner });
  expect(zero.status).toBe(200);
  expect((await json(zero)).knowledge_context).toBeUndefined();
});

it("does not recover a packet after the lease is no longer active", async () => {
  const env = makeEnv();
  const owner = await contributor(env, 9_910_003, "packet-released");
  const claim = await env.req("POST", "/api/v1/leases/claim", {
    token: owner, key: "claim-release-packet", body: { agent: AGENT, task: "TASK-000002" },
  });
  expect(claim.status).toBe(200);
  const packet = await json(claim);
  const leaseId = packet.lease.id as string;
  expect((await env.req("GET", `/api/v1/leases/${leaseId}?include_packet=1`, { token: owner })).status).toBe(200);
  expect((await env.req("POST", `/api/v1/leases/${leaseId}/release`, {
    token: owner, key: "release-packet", body: { reason: "other" },
  })).status).toBe(200);
  const after = await env.req("GET", `/api/v1/leases/${leaseId}?include_packet=1`, { token: owner });
  expect(after.status).toBe(404);
  expect(await after.json()).toEqual({ error: "invalid-input", reason: "not-found: lease" });
});

it("does not recover a packet after expiry or hard deadline while the lease is still active", async () => {
  const env = makeEnv();
  const owner = await contributor(env, 9_910_004, "packet-expired");
  const claim = await env.req("POST", "/api/v1/leases/claim", {
    token: owner, key: "claim-expiry-packet", body: { agent: AGENT, task: "TASK-000001" },
  });
  expect(claim.status).toBe(200);
  const leaseId = (await json(claim)).lease.id as string;
  const now = env.clock.now().getTime();
  const setDeadlines = (expiresAt: number, hardDeadline: number) =>
    env.ctx.db.prepare("UPDATE leases SET expires_at = ?, hard_deadline = ? WHERE id = ?")
      .run(new Date(expiresAt).toISOString(), new Date(hardDeadline).toISOString(), leaseId);

  // An unswept active lease at expiry: read-only recovery refuses without settling or sweeping it.
  setDeadlines(now + 1_000, now + 86_400_000);
  env.clock.advance(1_000);
  const atExpiry = await env.req("GET", `/api/v1/leases/${leaseId}?include_packet=1`, { token: owner });
  expect(atExpiry.status).toBe(404);
  expect(await atExpiry.json()).toEqual({ error: "invalid-input", reason: "not-found: lease" });
  expect(env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(leaseId)).toEqual({ state: "active" });

  // An unswept active lease at its hard deadline gets the same read-only 404.
  setDeadlines(now + 86_400_000, now + 2_000);
  env.clock.advance(1_000);
  const atHardDeadline = await env.req("GET", `/api/v1/leases/${leaseId}?include_packet=1`, { token: owner });
  expect(atHardDeadline.status).toBe(404);
  expect(await atHardDeadline.json()).toEqual({ error: "invalid-input", reason: "not-found: lease" });
  expect(env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(leaseId)).toEqual({ state: "active" });

  // Before both deadlines the holder still recovers the packet.
  setDeadlines(now + 10_000, now + 86_400_000);
  const recovered = await env.req("GET", `/api/v1/leases/${leaseId}?include_packet=1`, { token: owner });
  expect(recovered.status).toBe(200);
});
