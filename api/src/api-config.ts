import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseKeyring } from "@shrincs/checker";
import { Config, Console, Effect, Predicate, Schema } from "effect";
import { autoReviewEnabled } from "./autoreview.ts";
import { bootContentRoot, releaseInfo } from "./contentsync.ts";
import { defaultConfig } from "./context.ts";
import { issueFilerEnabled } from "./issuefiler.ts";

const optional = (name: string) => Config.String(name).pipe(Config.withDefault(undefined));
const optionalNumber = (name: string, valid: (value: number) => boolean) => Effect.gen(function* () {
  const raw = yield* optional(name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!raw.trim() || !Number.isFinite(value) || !valid(value)) {
    return yield* Effect.fail(new Error(`invalid environment variable ${name}`));
  }
  return value;
});
const portNumber = (name: string) => optionalNumber(name, (n) => Number.isInteger(n) && n >= 0 && n <= 65535);
const syncSeconds = (name: string) => optionalNumber(name, (n) => Number.isFinite(Math.max(0, n) * 1000));

const readKeyring = Effect.fn("ApiConfig.readKeyring")(function* (root: string) {
  const text = yield* Effect.try({
    try: () => readFileSync(join(root, "protocol", "signing-keys.json"), "utf8"),
    catch: (cause) => cause,
  }).pipe(Effect.catch((cause) => Predicate.hasProperty(cause, "code") && cause.code === "ENOENT"
    ? Effect.succeed(undefined)
    : Effect.fail(new Error("cannot read protocol/signing-keys.json"))));
  if (text === undefined) return [];
  return yield* Effect.try({
    try: () => {
      // parseKeyring drops malformed entries, including an entirely invalid document.
      const file: unknown = JSON.parse(text);
      const keys = parseKeyring(text);
      if (!Predicate.hasProperty(file, "keys") || !Array.isArray(file.keys) || keys.length !== file.keys.length) {
        throw new Error("invalid keyring");
      }
      return keys;
    },
    catch: () => new Error("invalid protocol/signing-keys.json"),
  });
});

const projectOverrides = Config.all({
  siteOrigin: optional("SITE_ORIGIN"),
  apiBase: optional("API_BASE"),
  protocolVersion: optional("PROTOCOL_VERSION"),
  contentRepo: optional("CONTENT_REPO"),
  minisignPubkey: optional("MINISIGN_PUBKEY"),
});
const decodeProject = Schema.decodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const projectString = Schema.decodeUnknownEffect(Schema.String.check(Schema.isPattern(/\S/)));
const nullableString = Schema.decodeUnknownEffect(Schema.NullOr(Schema.String));

// Capture only host overrides: a candidate checkout must supply its own non-overridden defaults.
const projectReader = Config.map(projectOverrides, (overrides) => Effect.fn("ApiConfig.readProject")(function* (root: string) {
  const text = yield* Effect.try({
    try: () => readFileSync(join(root, "config", "project.json"), "utf8"),
    catch: () => new Error("cannot read config/project.json"),
  });
  const file = yield* decodeProject(text).pipe(Effect.mapError(() => new Error("invalid config/project.json")));
  const invalid = (key: string) => () => new Error(`invalid config/project.json: ${key}`);
  const required = (key: keyof typeof overrides) =>
    projectString(overrides[key] ?? file[key]).pipe(Effect.mapError(invalid(key)));
  return {
    siteOrigin: yield* required("siteOrigin"),
    apiBase: yield* required("apiBase"),
    protocolVersion: yield* required("protocolVersion"),
    contentRepo: yield* required("contentRepo"),
    minisignPubkey: yield* nullableString(overrides.minisignPubkey ?? file.minisignPubkey ?? null).pipe(Effect.mapError(invalid("minisignPubkey"))),
    exceptionTemplate: yield* nullableString(file.exceptionTemplate ?? null).pipe(Effect.mapError(invalid("exceptionTemplate"))),
  };
}));

const requiredSecret = (name: string) => Config.schema(Schema.Redacted(Schema.NonEmptyString), name).pipe(
  Effect.mapError((error) => error.cause._tag === "SourceError" ? error : new Error(`missing required environment variable ${name}`)),
);

// Use the same feature switches and limits as hostctl. Disabling issue filing never disables broker reads.
const reviewConfig = Effect.gen(function* () {
  const env = yield* Config.all({
    AUTO_REVIEW: optional("AUTO_REVIEW"),
    AUTO_REVIEW_FUNCTION_NAME: optional("AUTO_REVIEW_FUNCTION_NAME"),
    AUTO_REVIEW_MODEL: optional("AUTO_REVIEW_MODEL"),
    // The panel (comma-separated, cheapest first) wins over the older single AUTO_REVIEW_MODEL.
    AUTO_REVIEW_MODELS: optional("AUTO_REVIEW_MODELS"),
  });
  if (!autoReviewEnabled(env)) return null;
  const max = yield* optionalNumber("AUTO_REVIEW_MAX_IN_FLIGHT", (n) => n >= 1 && n <= Number.MAX_SAFE_INTEGER);
  return autoReviewEnabled({ ...env, AUTO_REVIEW_MAX_IN_FLIGHT: max?.toString() });
});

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
  const readProject = yield* projectReader;
  const { exceptionTemplate, ...project } = yield* readProject(repoRoot);
  const quota = yield* optionalNumber("JOB_QUOTA_PER_DAY", (n) => Number.isSafeInteger(n) && n >= 0);
  const config = defaultConfig({
    ...project,
    adminHttpControls: (yield* optional("ADMIN_HTTP_CONTROLS")) === "1",
    ...(quota === undefined ? {} : { jobQuotaPerDay: quota }),
    ...(exceptionTemplate ? { exceptionTemplate } : {}),
    minisignKeys: yield* readKeyring(repoRoot),
  });

  const dbPath = (yield* optional("DB_PATH")) ?? (yield* optional("DATABASE_PATH")) ?? join(repoRoot, "api", "data", "api.sqlite");
  // Port 0 requests an ephemeral bind. Only validate the effective alias.
  const port = (yield* portNumber("API_PORT")) ?? (yield* portNumber("PORT")) ?? 8080;
  return {
    config, dbPath, port, repoRoot,
    hostname: yield* Config.String("HOST").pipe(Config.withDefault("0.0.0.0")),
    exportDir: yield* optional("EXPORT_DIR"),
    contentSync: syncEnabled ? {
      stateDir,
      boot: {
        ...(boot.sha ? { sha: boot.sha } : {}), ...(boot.date ? { date: boot.date } : {}),
        // A synced checkout becomes the next boot root. Check both files before publishing it.
        validateProject: (root: string) => readProject(root).pipe(Effect.andThen(readKeyring(root)), Effect.asVoid),
      },
      minGapMs: Math.max(0, (yield* syncSeconds("CONTENT_SYNC_MIN_GAP_SECONDS")) ?? 120) * 1000,
      intervalSeconds: yield* syncSeconds("CONTENT_SYNC_INTERVAL_SECONDS"),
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
