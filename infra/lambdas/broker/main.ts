// Lambda entrypoint for `broker` (one zip, one deployment per caller with fixed-scope configuration).
// Invoked synchronously by exactly one caller role (resource policy). Configuration comes from env only.
import { KmsSigner } from "../lib/aws/kms.ts";
import { DEFAULT_REPO, makeLogger, readEnv } from "../lib/env.ts";
import { Broker, parseScope, type BrokerEvent, type BrokerMode } from "./core.ts";

export const REQUIRED_ENV = ["BROKER_APP", "KMS_KEY_ID", "GITHUB_APP_ID", "GITHUB_INSTALLATION_ID", "CONTENT_REPO", "AWS_REGION"] as const;
/** BROKER_SCOPE is required unless BROKER_MODE=reconciler. GITHUB_API_BASE only for tests/GHES. */
export const OPTIONAL_ENV = ["BROKER_SCOPE", "BROKER_MODE", "GITHUB_API_BASE", "ALLOWED_REPOS"] as const;

let broker: Broker | undefined;

export function brokerFromEnv(env: Record<string, string | undefined> = process.env, deps: Partial<ConstructorParameters<typeof Broker>[1]> = {}): Broker {
  const e = readEnv(REQUIRED_ENV, OPTIONAL_ENV, { ...env, CONTENT_REPO: env.CONTENT_REPO ?? DEFAULT_REPO });
  const mode: BrokerMode = e.BROKER_MODE === "reconciler" ? "reconciler" : "installation-token";
  if (e.BROKER_MODE && e.BROKER_MODE !== "reconciler" && e.BROKER_MODE !== "installation-token") throw new Error("BROKER_MODE must be reconciler or installation-token");
  const allowedRepos = e.ALLOWED_REPOS ? e.ALLOWED_REPOS.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  return new Broker(
    { app: e.BROKER_APP, mode, scope: parseScope(e.BROKER_SCOPE, mode), keyId: e.KMS_KEY_ID, appId: e.GITHUB_APP_ID, installationId: e.GITHUB_INSTALLATION_ID, contentRepo: e.CONTENT_REPO, allowedRepos, apiBase: e.GITHUB_API_BASE },
    { signer: deps.signer ?? new KmsSigner(), fetch: deps.fetch, sleep: deps.sleep, now: deps.now },
  );
}

export async function handler(event: BrokerEvent): Promise<unknown> {
  broker ??= brokerFromEnv();
  const log = makeLogger({ fn: "broker", app: broker.config.app, mode: broker.config.mode });
  const action = typeof event?.action === "string" ? event.action : "token";
  const repo = typeof event?.repo === "string" ? event.repo.slice(0, 128) : undefined;
  try {
    const r = await broker.handle(event);
    log.info("broker.ok", { action, ...(repo ? { repo } : {}) });
    return r;
  } catch (e) {
    log.error("broker.failed", { action, ...(repo ? { repo } : {}), error: e });
    // Lambda reports this as FunctionError to the caller; the message carries no token material.
    throw new Error(`${(e as Error).name}: ${(e as Error).message}`);
  }
}
