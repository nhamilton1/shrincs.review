import { describe, expect, it } from "vitest";
import { makeLogger, redact } from "../lib/env.ts";

describe("logger redaction", () => {
  it("keeps numeric token-count telemetry fields unredacted", () => {
    const telemetry = {
      input_tokens: 1200,
      output_tokens: 40,
      cache_read_input_tokens: 1900,
      cache_write_input_tokens: 80,
      cache_read_tokens: 1900,
      cache_write_tokens: 80,
      cache_creation_input_tokens: 80,
      total_tokens: 3220,
      max_tokens: 32_000,
      reasoning_tokens: 500,
      thinking_tokens: 500,
      prompt_tokens: 1200,
      completion_tokens: 40,
      cached_tokens: 1900,
      image_tokens: 12,
      missing_usage_tokens: null,
      cost_micros: 1234,
    };
    expect(redact(telemetry)).toEqual(telemetry);
  });

  it("redacts every actual secret or credential key regardless of value type", () => {
    const secrets: Record<string, unknown> = {
      token: "not-a-real-token",
      access_token: "not-a-real-token",
      auth_token: "not-a-real-token",
      github_token: "not-a-real-token",
      bearer_token: "not-a-real-token",
      refresh_token: "not-a-real-token",
      id_token: "not-a-real-token",
      session_token: "not-a-real-token",
      api_token: "not-a-real-token",
      csrf_token: "not-a-real-token",
      access_tokens: 2,
      auth_tokens: 2,
      api_tokens: ["not-a-real-token"],
      secret_foo_tokens: 42,
      password_tokens: 42,
      jwt_tokens: 42,
      cookie_tokens: 42,
      credential_tokens: 42,
      signature_tokens: 42,
      private_key_tokens: 42,
      authorization_tokens: 42,
      poll_tokens: 42,
      device_tokens: 42,
      webhook_tokens: 42,
      tokens: { access: "not-a-real-token" },
      token_count: 2,
      secret: "not-a-real-secret",
      password: "not-a-real-password",
      passwd: "not-a-real-password",
      Authorization: "Bearer not-a-real-token",
      jwt: "header.payload.signature",
      signature: "not-a-real-signature",
      private_key: "not-a-real-key",
      credential: "not-a-real-credential",
      cookie: "session=not-a-real-cookie",
      apikey: "not-a-real-key",
      apiKey: "not-a-real-key",
    };
    const out = redact({ ...secrets, input_tokens: 1200, nested: { access_token: "x", output_tokens: 40, token: 7 } }) as Record<string, unknown>;
    for (const key of Object.keys(secrets)) expect(out[key], key).toBe("[redacted]");
    expect(out.input_tokens).toBe(1200);
    expect(out.nested).toEqual({ access_token: "[redacted]", output_tokens: 40, token: "[redacted]" });
  });

  it("redacts string, object and array values under token-looking keys, including telemetry-named keys", () => {
    expect(redact({
      input_tokens: "not-a-number",
      output_tokens: { total: 40 },
      max_tokens: ["32", "000"],
      cache_read_input_tokens: true,
      total_tokens: "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxIn0.c2ln",
    })).toEqual({
      input_tokens: "[redacted]",
      output_tokens: "[redacted]",
      max_tokens: "[redacted]",
      cache_read_input_tokens: "[redacted]",
      total_tokens: "[redacted]",
    });
  });

  it("redacts credential-shaped values under otherwise harmless keys and messages", () => {
    expect(redact({
      note: "ghs_abcdefghijklmnopqrstuvwxyz0123",
      pat: "github_pat_abcdefghijklmnopqrstuvwxyz_0123456789",
      pem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
      sig: `sha256=${"a".repeat(64)}`,
    })).toEqual({ note: "[redacted]", pat: "[redacted]", pem: "[redacted]", sig: "[redacted]" });
    expect(redact(new Error("key ghp_abcdefghijklmnopqrstuvwxyz"))).toEqual({ name: "Error", message: "key [redacted]" });
  });

  it("logs auto-reviewer usage counts while still redacting credentials in nested fields", () => {
    const lines: string[] = [];
    const log = makeLogger({ fn: "auto-reviewer" }, (line) => void lines.push(line));
    log.info("auto-review.model-call", {
      job: "ARJ-1",
      model: "global.amazon.ergo-1.0",
      input_tokens: 1000,
      output_tokens: 50,
      cache_read_input_tokens: 1900,
      cache_write_input_tokens: 80,
      max_tokens: 32_000,
      cost_micros: 1234,
      token: "not-a-real-token",
      nested: { api_token: "not-a-real-token", input_tokens: 5, output_tokens: 0, max_tokens: 32_000 },
    });
    const rec = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(rec).toMatchObject({
      level: "info",
      msg: "auto-review.model-call",
      fn: "auto-reviewer",
      input_tokens: 1000,
      output_tokens: 50,
      cache_read_input_tokens: 1900,
      cache_write_input_tokens: 80,
      max_tokens: 32_000,
      cost_micros: 1234,
      token: "[redacted]",
      nested: { api_token: "[redacted]", input_tokens: 5, output_tokens: 0, max_tokens: 32_000 },
    });
  });
});
