// Lambda entrypoint for `auto-reviewer` (Node 22, ESM; ADR 0035). Outside the VPC: Bedrock, GitHub raw and the
// API's public origin are reached directly. Env: AUTO_REVIEW_MODEL (default us.anthropic.claude-opus-5-5),
// TASK_API_BASE, INTERNAL_HMAC_SECRET_ARN, AWS_REGION; prices from policy/orchestrator.yaml bundled at build.
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { autoReviewDeliveryKey, type AutoReviewJob } from "@shrincs/checker";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import { BedrockProvider, type ConverseOutput } from "../orchestrator/providers.ts";
import { handle } from "./handler.ts";

export const REQUIRED_ENV = ["TASK_API_BASE", "INTERNAL_HMAC_SECRET_ARN", "AWS_REGION"] as const;
/**
 * USD per million tokens: UPPER BOUNDS, kept at or above the Opus 5.5 list price ($4 input, $20 output, $0.20 cache read;
 * cache write not listed, taken as 1.25x input of the bound). Bedrock's own rate is not verified, so every worst-case
 * check over-reserves. Keep in step with policy/orchestrator.yaml (a unit test checks they are equal and >= list).
 */
export const LIST_PRICE_OPUS_5_5 = { input: 4, output: 20, cache_read: 0.2 } as const;
export const PRICES: Record<string, { input: number; output: number; cache_read: number; cache_write: number }> = {
  "bedrock:us.anthropic.claude-opus-5-5": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
};

const MAX_FETCH_BYTES = 2 * 1024 * 1024; // 2 MiB cap to prevent 512 MiB Lambda OOM DoS

async function fetchCappedTextOnce(url: string): Promise<string | null> {
  const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (r.status === 404) return null;
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status}`) as Error & { status?: number };
    err.status = r.status;
    throw err;
  }
  const cl = Number(r.headers.get("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > MAX_FETCH_BYTES) throw new Error(`response exceeds ${MAX_FETCH_BYTES} bytes`);
  if (!r.body) return "";
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FETCH_BYTES) throw new Error(`response exceeds ${MAX_FETCH_BYTES} bytes`);
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

const citationFetchRetry = Schedule.exponential(250).pipe(
  Schedule.upTo({ times: 2 }),
  Schedule.while(({ input }) => {
    const status = (input as { status?: number }).status;
    return status === undefined || status === 429 || status >= 500;
  }),
  Schedule.addDelay(() => Effect.sync(() => Math.floor(Math.random() * 150))),
);

function fetchCappedText(url: string): Promise<string | null> {
  return Effect.tryPromise({ try: () => fetchCappedTextOnce(url), catch: (error) => error }).pipe(
    Effect.retry(citationFetchRetry),
    Effect.runPromise,
  );
}

let cachedClients: { region: string; base: string; bedrock: BedrockRuntimeClient; secrets: CachedSecretStore; api: TaskApiClient } | undefined;

function getClients(region: string, base: string, secretArn: string) {
  if (!cachedClients || cachedClients.region !== region || cachedClients.base !== base) {
    const bedrock = new BedrockRuntimeClient({ region, maxAttempts: 4 });
    const secrets = new CachedSecretStore(new SecretsManagerClient({ region }));
    const api = new TaskApiClient({
      base, secret: () => secrets.getString(secretArn),
      onPostEventTimeout: ({ phase, retryCount, timeoutMs, elapsedMs }) => {
        console.warn(JSON.stringify({ msg: "auto_review.report_timeout", phase, retryCount, timeoutMs, elapsedMs }));
      },
    });
    cachedClients = { region, base, bedrock, secrets, api };
  }
  return cachedClients;
}

export async function handler(job: AutoReviewJob): Promise<Record<string, unknown>> {
  if (process.env.AUTO_REVIEW === "0") return { skipped: "AUTO_REVIEW=0" };
  for (const k of REQUIRED_ENV) if (!process.env[k]) throw new Error(`missing ${k}`);
  const region = process.env.AWS_REGION as string;
  const model = process.env.AUTO_REVIEW_MODEL || job.model;
  const { bedrock, api } = getClients(region, process.env.TASK_API_BASE as string, process.env.INTERNAL_HMAC_SECRET_ARN as string);
  const provider = new BedrockProvider({ converse: async (input) => (await bedrock.send(new ConverseCommand(input))) as ConverseOutput }, model);
  return handle(job, {
    provider, price: PRICES[`bedrock:${model}`],
    fetchText: fetchCappedText,
    report: async (ev) => {
      await api.postEvent(ev, autoReviewDeliveryKey(job));
    },
  });
}
