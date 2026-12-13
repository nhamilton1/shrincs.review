import { expect, it } from "vitest";
import { makeEnv } from "./helpers.ts";

it("retries a failed /internal/events delivery and rejects duplicates after success", async () => {
  const env = makeEnv();
  const delivery = "reverse-first-entry";
  const reverse = () => env.internal("/internal/events", { type: "ledger.reverse", seq: 1 }, { delivery });

  // The reversal arrives before the entry it references.
  const failed = await reverse();
  expect(failed.status).toBe(404);
  expect(await failed.json()).toMatchObject({ reason: "not-found: ledger entry" });

  const post = await env.internal("/internal/events", {
    type: "ledger.post", person: 430, centipoints: 300, event: "graph-accepted", subject: "CON-x",
  });
  expect(post.status).toBe(200);
  const retry = await reverse();
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual({ delivery, result: { seq: 2 } });

  // Rejecting a duplicate must not release the successful delivery's ID.
  for (let i = 0; i < 2; i++) {
    const duplicate = await reverse();
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: "idempotency-conflict", reason: "duplicate-delivery" });
  }
});
