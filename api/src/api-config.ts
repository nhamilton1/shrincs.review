import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseKeyring } from "@shrincs/checker";
import { Config, Console, Effect, Schema } from "effect";
import { autoReviewEnabled } from "./autoreview.ts";
import { bootContentRoot, releaseInfo } from "./contentsync.ts";
import { defaultConfig } from "./context.ts";
import { issueFilerEnabled } from "./issuefiler.ts";

const optionalProjectString = Schema.optionalKey(Schema.NullOr(Schema.String));
const decodeProject = Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({
  siteOrigin: optionalProjectString,
  apiBase: optionalProjectString,
  protocolVersion: optionalProjectString,
  contentRepo: optionalProjectString,
  minisignPubkey: optionalProjectString,
  exceptionTemplate: optionalProjectString,
})));

const optional = (name: string) => Config.String(name).pipe(Config.withDefault(undefined));
const requiredSecret = (name: string) => Config.schema(Schema.Redacted(Schema.NonEmptyString), name).pipe(
  Effect.mapError((error) => error.cause._tag === "SourceError" ? error : new Error(`missing required environment variable ${name}`)),
);
const readConfigFile = (path: string) => Effect.try({
  try: () => readFileSync(path, "utf8"),
  catch: (cause) => new Error(`failed to read ${path}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }),
});
const parseFiniteNumber = (name: string, raw: string) => {
  const trimmed = raw.trim();
  const value = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
  if (!Number.isFinite(value)) {
    return Effect.fail(new Error(`invalid numeric environment variable ${name}: expected a finite number`));
  }
  return Effect.succeed(value);
};
const resolveProjectString = (envName: string, fieldName: string, fallback: string | null | undefined) =>
  Effect.gen(function* () {
    const override = yield* optional(envName);
    const value = override !== undefined ? override : fallback;
    if (typeof value !== "string" || value.trim().length === 0) {
      return yield* Effect.fail(new Error(`missing required configuration ${envName} (or config/project.json ${fieldName})`));
    }
    return value;
  });

// Use the same feature switches and limits as hostctl. Disabling issue filing never disables broker reads.
const reviewConfig = Config.all({
  AUTO_REVIEW: optional("AUTO_REVIEW"),
  AUTO_REVIEW_FUNCTION_NAME: optional("AUTO_REVIEW_FUNCTION_NAME"),
  AUTO_REVIEW_MODEL: optional("AUTO_REVIEW_MODEL"),
  AUTO_REVIEW_MAX_IN_FLIGHT: optional("AUTO_REVIEW_MAX_IN_FLIGHT"),
}).pipe(Config.map(autoReviewEnabled));

const brokerConfig = Config.all({
  BROKER_REPORTER_FUNCTION_NAME: optional("BROKER_REPORTER_FUNCTION_NAME"),
  ISSUE_FILER: optional("ISSUE_FILER"),
}).pipe(Config.map((env) => ({
  functionName: env.BROKER_REPORTER_FUNCTION_NAME || null,
  issueFilerAbsence: issueFilerEnabled(env) ? undefined : env.ISSUE_FILER === "0" ? "disabled" : "unconfigured",
} as const)));

/** Load API startup configuration from the chosen content checkout and the host's ConfigProvider. */
export const loadApiConfig = Effect.gen(function* () {
  const releaseRoot = resolve((yield* optional("CONTENT_ROOT")) ?? join(import.meta.dirname, "..", ".."));
  const stateDir = yield* Config.String("CONTENT_STATE_DIR").pipe(Config.withDefault("/var/lib/shrincs/content"));
  const syncEnabled = (yield* optional("CONTENT_SYNC")) !== "0";
  // ADR 0031: only a newer synced checkout can supersede the packaged content.
  const boot = syncEnabled
    ? bootContentRoot(releaseRoot, stateDir)
    : { root: releaseRoot, source: "release", sha: releaseInfo(releaseRoot).sha ?? null, date: null };
  const repoRoot = boot.root;
  yield* Console.log(JSON.stringify({ msg: "content.boot", source: boot.source, sha: boot.sha, root: repoRoot }));
  const projectRaw = yield* readConfigFile(join(repoRoot, "config", "project.json"));
  const project = yield* decodeProject(projectRaw);
  const keyring = join(repoRoot, "protocol", "signing-keys.json");
  const minisignKeys = existsSync(keyring)
    ? yield* readConfigFile(keyring).pipe(
      Effect.flatMap((raw) => Effect.try({
        try: () => parseKeyring(raw),
        catch: (cause) => new Error(`invalid signing keyring ${keyring}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }),
      })),
    )
    : [];
  const quotaRaw = yield* optional("JOB_QUOTA_PER_DAY");
  const jobQuotaPerDay = quotaRaw === undefined ? undefined : yield* parseFiniteNumber("JOB_QUOTA_PER_DAY", quotaRaw);
  const config = defaultConfig({
    siteOrigin: yield* resolveProjectString("SITE_ORIGIN", "siteOrigin", project.siteOrigin),
    apiBase: yield* resolveProjectString("API_BASE", "apiBase", project.apiBase),
    protocolVersion: yield* resolveProjectString("PROTOCOL_VERSION", "protocolVersion", project.protocolVersion),
    contentRepo: yield* resolveProjectString("CONTENT_REPO", "contentRepo", project.contentRepo),
    minisignPubkey: yield* Config.String("MINISIGN_PUBKEY").pipe(Config.withDefault(project.minisignPubkey ?? null)),
    adminHttpControls: (yield* optional("ADMIN_HTTP_CONTROLS")) === "1",
    ...(jobQuotaPerDay === undefined ? {} : { jobQuotaPerDay }),
    ...(project.exceptionTemplate ? { exceptionTemplate: project.exceptionTemplate } : {}),
    minisignKeys,
  });

  const dbPath = (yield* optional("DB_PATH")) ?? (yield* optional("DATABASE_PATH")) ?? join(repoRoot, "api", "data", "api.sqlite");
  // Keep port 0 (ephemeral bind) and the worker's fallback for absent or non-finite intervals.
  const apiPortRaw = yield* optional("API_PORT");
  const portRaw = apiPortRaw !== undefined ? apiPortRaw : yield* optional("PORT");
  const port = portRaw === undefined ? 8080 : yield* parseFiniteNumber(apiPortRaw !== undefined ? "API_PORT" : "PORT", portRaw);
  const minGapRaw = syncEnabled ? yield* optional("CONTENT_SYNC_MIN_GAP_SECONDS") : undefined;
  const minGapSeconds = minGapRaw === undefined ? 300 : yield* parseFiniteNumber("CONTENT_SYNC_MIN_GAP_SECONDS", minGapRaw);
  return {
    config, dbPath, port, repoRoot,
    hostname: yield* Config.String("HOST").pipe(Config.withDefault("0.0.0.0")),
    exportDir: yield* optional("EXPORT_DIR"),
    contentSync: syncEnabled ? {
      stateDir,
      boot: { ...(boot.sha ? { sha: boot.sha } : {}), ...(boot.date ? { date: boot.date } : {}) },
      minGapMs: Math.max(0, minGapSeconds) * 1000,
      intervalSeconds: yield* Config.String("CONTENT_SYNC_INTERVAL_SECONDS").pipe(Config.map(Number), Config.withDefault(undefined)),
    } : undefined,
    autoReview: yield* reviewConfig,
    broker: yield* brokerConfig,
    githubClientId: yield* requiredSecret("GITHUB_CLIENT_ID"),
    githubClientSecret: yield* requiredSecret("GITHUB_CLIENT_SECRET"),
    githubReadToken: yield* Config.Redacted("GITHUB_APP_READ_TOKEN").pipe(Config.withDefault(undefined)),
    internalHmacKey: yield* requiredSecret("INTERNAL_HMAC_KEY"),
    addressHashKey: yield* requiredSecret("ADDRESS_HASH_KEY"),
    botRequestKey: yield* requiredSecret("BOT_REQUEST_KEY"),
  };
});
