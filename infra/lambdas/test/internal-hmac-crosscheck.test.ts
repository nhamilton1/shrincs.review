// Cross-check (owner decision 2026-12-10, ADR 0007): what an internal caller signs, the Task API accepts, and both
// sides apply the same delivery-ID rule `^[A-Za-z0-9-]{1,100}$` (no dots).
import { describe, expect, it } from "vitest";
import { DELIVERY_ID_RE, signInternal, verifyInternal } from "../../../checker/src/internal-hmac.ts";
import { signInternal as ingestSign } from "../webhook-ingest/core.ts";
import { makeEnv } from "../../../api/test/helpers.ts";

const ev = { type: "question.needs-expert", object: "discussion:7" };

async function post(env: ReturnType<typeof makeEnv>, headers: Record<string, string>, raw: string) {
  return env.app.request("/internal/events", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: raw });
}

describe("internal HMAC: one implementation shared by callers and the API", () => {
  it("webhook-ingest re-exports the shared signer", () => {
    expect(ingestSign).toBe(signInternal);
  });

  it("the API accepts a request signed by the shared caller helper", async () => {
    const env = makeEnv();
    const raw = JSON.stringify(ev);
    const ts = String(Math.floor(env.clock.now().getTime() / 1000));
    const res = await post(env, { ...ingestSign(env.hmacKey, ts, "gh-delivery-1", raw, { method: "POST", pathWithQuery: "/internal/events" }) }, raw);
    expect(res.status).toBe(200);
  });

  it("dotted or over-long delivery IDs are refused by the signer and by the API", async () => {
    const env = makeEnv();
    const raw = JSON.stringify(ev);
    const ts = String(Math.floor(env.clock.now().getTime() / 1000));
    for (const bad of ["a.b", "x".repeat(101), "", "a_b", "a:b"]) {
      expect(DELIVERY_ID_RE.test(bad)).toBe(false);
      expect(() => signInternal(env.hmacKey, ts, bad, raw)).toThrow();
    }
    // A hand-signed dotted ID: valid MAC, but the API must still reject it as malformed.
    const { createHmac } = await import("node:crypto");
    const sig = `sha256=${createHmac("sha256", env.hmacKey).update(`${ts}.a.b.${raw}`).digest("hex")}`;
    const sigV2 = `sha256=${createHmac("sha256", env.hmacKey).update(`POST\n/internal/events\n${ts}.a.b.${raw}`).digest("hex")}`;
    const res = await post(env, { "x-shrincs-timestamp": ts, "x-shrincs-delivery": "a.b", "x-shrincs-signature-256": sig, "x-shrincs-signature-v2-256": sigV2 }, raw);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ reason: "malformed-signature-headers" });
  });

  it("verifyInternal mirrors the API's reasons", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const ts = String(now.getTime() / 1000);
    const h = signInternal("k", ts, "d-1", "{}");
    const hh = { timestamp: h["x-shrincs-timestamp"], delivery: h["x-shrincs-delivery"], signature: h["x-shrincs-signature-256"] };
    expect(verifyInternal("k", hh, "{}", now)).toMatchObject({ ok: true, delivery: "d-1" });
    expect(verifyInternal("k", hh, "{} ", now)).toMatchObject({ ok: false, reason: "bad-signature" });
    expect(verifyInternal("k", hh, "{}", new Date(now.getTime() + 301_000))).toMatchObject({ ok: false, reason: "outside-replay-window" });
    expect(verifyInternal("k", { ...hh, delivery: "d.1" }, "{}", now)).toMatchObject({ ok: false, reason: "malformed-signature-headers" });
  });
});
