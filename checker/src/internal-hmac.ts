// The one implementation of the `/internal/*` HMAC (ADR 0007, owner decision 2026-12-10; 01 §6.1, 03 §2.3 A).
// Used by the Task API middleware and by every internal caller (webhook-ingest, hygiene, dispatcher, ...).
// Signed string: `<timestamp>.<delivery>.<body>`; HMAC-SHA256, lowercase hex, header value `sha256=<hex>`.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const HEADER_TIMESTAMP = "x-shrincs-timestamp";
export const HEADER_DELIVERY = "x-shrincs-delivery";
export const HEADER_SIGNATURE = "x-shrincs-signature-256";
export const HEADER_SIGNATURE_V2 = "x-shrincs-signature-v2-256";

/** Delivery IDs: letters, digits and `-` only, 1–100 characters. No dots, so the signed string is unambiguous. */
export const DELIVERY_ID_RE = /^[A-Za-z0-9-]{1,100}$/;
/** Unix seconds, decimal. */
export const TIMESTAMP_RE = /^\d{9,12}$/;
/** Replay window in seconds. */
export const REPLAY_WINDOW_S = 300;

export interface InternalRequestBinding {
  method: string;
  pathWithQuery: string;
}

export type InternalHeaders = {
  [HEADER_TIMESTAMP]: string;
  [HEADER_DELIVERY]: string;
  [HEADER_SIGNATURE]: string;
} & Record<string, string>;

export function internalSignature(secret: string | Buffer, timestamp: string, delivery: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${delivery}.${body}`, "utf8").digest("hex")}`;
}

export function internalSignatureV2(
  secret: string | Buffer,
  method: string,
  pathWithQuery: string,
  timestamp: string,
  delivery: string,
  body: string,
): string {
  const canonical = `${method.toUpperCase()}\n${pathWithQuery}\n${timestamp}.${delivery}.${body}`;
  return `sha256=${createHmac("sha256", secret).update(canonical, "utf8").digest("hex")}`;
}

/** Headers for a signed internal request. Throws on a malformed timestamp or delivery ID (caller bug). */
export function signInternal(
  secret: string | Buffer,
  timestamp: string,
  delivery: string,
  body: string,
  req?: InternalRequestBinding,
): InternalHeaders {
  if (!TIMESTAMP_RE.test(timestamp)) throw new Error(`internal-hmac: bad timestamp ${JSON.stringify(timestamp)}`);
  if (!DELIVERY_ID_RE.test(delivery)) throw new Error(`internal-hmac: bad delivery id ${JSON.stringify(delivery)}`);
  return {
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_DELIVERY]: delivery,
    [HEADER_SIGNATURE]: internalSignature(secret, timestamp, delivery, body),
    ...(req
      ? { [HEADER_SIGNATURE_V2]: internalSignatureV2(secret, req.method, req.pathWithQuery, timestamp, delivery, body) }
      : {}),
  };
}

/** Convenience for callers: current time and a fresh UUID delivery ID unless given. */
export function signInternalNow(
  secret: string | Buffer,
  body: string,
  opts: { now?: Date; delivery?: string; req?: InternalRequestBinding } = {},
): InternalHeaders {
  const ts = String(Math.floor((opts.now ?? new Date()).getTime() / 1000));
  return signInternal(secret, ts, opts.delivery ?? randomUUID(), body, opts.req);
}

export const INTERNAL_VERIFY_FAILURE_REASONS = [
  "missing-signature-headers",
  "malformed-signature-headers",
  "bad-signature",
  "outside-replay-window",
] as const;

export type InternalVerifyFailureReason = (typeof INTERNAL_VERIFY_FAILURE_REASONS)[number];

export type InternalVerifyResult =
  | { ok: true; delivery: string; timestamp: number }
  | { ok: false; reason: InternalVerifyFailureReason };

/**
 * Verify headers + body. Constant-time compare; the replay window is checked after the signature.
 * When `req` is provided, requires `h.signatureV2` and binds the signature to the exact HTTP method and path+query
 * to prevent cross-endpoint GET/POST replay and header-stripping downgrade attacks within the 300s window.
 */
export function verifyInternal(
  secret: string | Buffer,
  h: {
    timestamp: string | undefined | null;
    delivery: string | undefined | null;
    signature: string | undefined | null;
    signatureV2?: string | undefined | null;
  },
  body: string,
  now: Date,
  req?: InternalRequestBinding,
): InternalVerifyResult {
  if (!h.timestamp || !h.delivery || !h.signature) return { ok: false, reason: "missing-signature-headers" };
  if (req && !h.signatureV2) return { ok: false, reason: "missing-signature-headers" };
  if (!TIMESTAMP_RE.test(h.timestamp) || !DELIVERY_ID_RE.test(h.delivery)) return { ok: false, reason: "malformed-signature-headers" };
  const expected = Buffer.from(internalSignature(secret, h.timestamp, h.delivery, body), "utf8");
  const given = Buffer.from(h.signature, "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "bad-signature" };
  if (req) {
    const expectedV2 = Buffer.from(internalSignatureV2(secret, req.method, req.pathWithQuery, h.timestamp, h.delivery, body), "utf8");
    const givenV2 = Buffer.from(h.signatureV2!, "utf8");
    if (expectedV2.length !== givenV2.length || !timingSafeEqual(expectedV2, givenV2)) return { ok: false, reason: "bad-signature" };
  }
  const ts = Number(h.timestamp);
  if (Math.abs(now.getTime() / 1000 - ts) > REPLAY_WINDOW_S) return { ok: false, reason: "outside-replay-window" };
  return { ok: true, delivery: h.delivery, timestamp: ts };
}
