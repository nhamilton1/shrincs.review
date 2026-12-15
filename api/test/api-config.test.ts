import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deriveFinding } from "@shrincs/checker";
import { expect, it, vi } from "@effect/vitest";
import { Cause, ConfigProvider, Effect, Exit, Redacted } from "effect";
import { loadApiConfig } from "../src/api-config.ts";
import * as App from "../src/app.ts";
import { ContentSync } from "../src/contentsync.ts";
import { ServerRuntime } from "../src/server-runtime.ts";
import { serveApi } from "../src/server.ts";
import { makeEnv, FakeClock, FakeGitHub, POLICY, REAL_ROOT } from "./helpers.ts";
import { defaultConfig } from "../src/context.ts";
import { all, openDb, run } from "../src/db.ts";
import { deriveCtx } from "../src/tasks.ts";

const credentials = {
  GITHUB_CLIENT_ID: "test-client",
  GITHUB_CLIENT_SECRET: "test-oauth",
  INTERNAL_HMAC_KEY: "test-hmac",
  ADDRESS_HASH_KEY: "test-address",
  BOT_REQUEST_KEY: "test-bot",
};
const environment = (overrides: Record<string, string | undefined>) =>
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(
    { ...credentials, CONTENT_SYNC: "0", ...overrides }, { preserveEmptyStrings: true },
  ));

it.effect("uses checkout defaults, preserves credential bytes and redacts every secret", () =>
  Effect.gen(function* () {
    const token = " test-token ";
    const settings = yield* loadApiConfig.pipe(environment({ GITHUB_APP_READ_TOKEN: token }));
    const root = resolve(import.meta.dirname, "..", "..");
    expect(settings).toMatchObject({
      repoRoot: root, dbPath: join(root, "api", "data", "api.sqlite"),
      hostname: "0.0.0.0", port: 8080, autoReview: null, contentSync: undefined,
      broker: { functionName: null, issueFilerAbsence: "unconfigured" },
      config: { jobQuotaPerDay: 5, adminHttpControls: false },
    });
    expect(settings.config.minisignKeys.length).toBeGreaterThan(0);
    expect(Redacted.value(settings.githubReadToken!)).toBe(token);
    for (const secret of [...Object.values(credentials), token]) expect(JSON.stringify(settings)).not.toContain(secret);
  }));

it.effect("reads the auto-review panel from AUTO_REVIEW_MODELS ahead of AUTO_REVIEW_MODEL, trimmed", () =>
  Effect.gen(function* () {
    const model = (overrides: Record<string, string>) => loadApiConfig.pipe(
      environment({ AUTO_REVIEW_FUNCTION_NAME: "reviewer", ...overrides }),
      Effect.map((settings) => settings.autoReview?.model),
    );
    expect(yield* model({ AUTO_REVIEW_MODELS: " m1,m2 ", AUTO_REVIEW_MODEL: "single" })).toBe("m1,m2");
    expect(yield* model({ AUTO_REVIEW_MODELS: "  ", AUTO_REVIEW_MODEL: " single " })).toBe("single");
    expect(yield* model({ AUTO_REVIEW_MODELS: "m1,m2" })).toBe("m1,m2");
  }));

it.effect("rejects absent or empty required credentials by name without leaking prior values", () =>
  Effect.gen(function* () {
    for (const name of Object.keys(credentials)) {
      for (const value of [undefined, ""]) {
        const error = yield* Effect.flip(loadApiConfig.pipe(environment({ [name]: value })));
        expect(error.message).toBe(`missing required environment variable ${name}`);
      }
    }
  }));

it.effect("rejects invalid effective numeric settings by name without echoing their values", () =>
  Effect.gen(function* () {
    const invalid = ["", "  ", "private-value", "NaN", "Infinity", "-Infinity", "1e308"];
    for (const [name, values] of Object.entries({
      API_PORT: [...invalid, "-1", "65536", "1.5"],
      PORT: [...invalid, "65536"],
      JOB_QUOTA_PER_DAY: [...invalid, "-1", "1.5", "9007199254740992"],
      CONTENT_SYNC_MIN_GAP_SECONDS: invalid,
      CONTENT_SYNC_INTERVAL_SECONDS: invalid,
      AUTO_REVIEW_MAX_IN_FLIGHT: [...invalid, "0"],
    })) {
      for (const value of values) {
        const error = yield* Effect.flip(loadApiConfig.pipe(environment({
          CONTENT_SYNC: "1", AUTO_REVIEW_FUNCTION_NAME: "reviewer", [name]: value,
        })));
        expect(error.message).toBe(`invalid environment variable ${name}`);
      }
    }
    const settings = yield* loadApiConfig.pipe(environment({
      API_PORT: "65535", PORT: "ignored", CONTENT_SYNC_MIN_GAP_SECONDS: "ignored", AUTO_REVIEW_MAX_IN_FLIGHT: "ignored",
    }));
    expect(settings.port).toBe(65535);
  }));

it.effect("reports project and keyring failures without exposing filesystem paths or file contents", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "private-path-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
    );
    const failure = Effect.flip(loadApiConfig.pipe(environment({ CONTENT_ROOT: root })));
    expect((yield* failure).message).toBe("cannot read config/project.json");
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config/project.json"), JSON.stringify({
      siteOrigin: "https://example.test", apiBase: "/api", protocolVersion: "1", contentRepo: "sample/repo",
    }));
    const keyring = join(root, "protocol/signing-keys.json");
    mkdirSync(keyring, { recursive: true });
    expect((yield* failure).message).toBe("cannot read protocol/signing-keys.json");
    rmSync(keyring, { recursive: true });
    for (const text of ["private-value", '{"keys":[{"pubkey":"private-value"}]}']) {
      writeFileSync(keyring, text);
      expect((yield* failure).message).toBe("invalid protocol/signing-keys.json");
    }
  }));

it.effect("takes project and database defaults from newer synced content unless sync is disabled", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "api-config-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
    );
    const release = join(dir, "content");
    const state = join(dir, "state");
    const sha = "a".repeat(40);
    const synced = join(state, sha);
    for (const root of [release, synced]) {
      mkdirSync(join(root, "config"), { recursive: true });
      writeFileSync(join(root, "config/project.json"), JSON.stringify({
        siteOrigin: "https://example.test", apiBase: "https://example.test/api",
        protocolVersion: root === release ? "1" : "2", contentRepo: "sample/repo",
        exceptionTemplate: "custom.yml", extra: true,
      }));
    }
    const date = "2026-12-12T00:00:00Z";
    writeFileSync(join(dir, "release.json"), JSON.stringify({ git_commit: "b".repeat(40), git_commit_date: "2026-12-11T00:00:00Z" }));
    writeFileSync(join(state, "state.json"), JSON.stringify({ sha, date, at: date }));
    const paths = { CONTENT_ROOT: release, CONTENT_STATE_DIR: state };
    const current = yield* loadApiConfig.pipe(environment({ ...paths, CONTENT_SYNC: undefined }));
    expect(current).toMatchObject({
      repoRoot: synced, dbPath: join(synced, "api/data/api.sqlite"),
      config: { protocolVersion: "2", exceptionTemplate: "custom.yml", minisignPubkey: null, minisignKeys: [] },
      contentSync: { stateDir: state, boot: { sha, date }, minGapMs: 120_000 },
    });
    const tuned = yield* loadApiConfig.pipe(environment({ ...paths, CONTENT_SYNC: undefined, CONTENT_SYNC_MIN_GAP_SECONDS: "45" }));
    expect(tuned.contentSync?.minGapMs).toBe(45_000);
    const pinned = yield* loadApiConfig.pipe(environment({ ...paths, DATABASE_PATH: "local.sqlite", PORT: "8090" }));
    expect(pinned).toMatchObject({ repoRoot: release, dbPath: "local.sqlite", port: 8090, config: { protocolVersion: "1" } });
  }));

it.effect("checks only effective project settings at boot and before activating synced content", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "api-project-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
    );
    const sha = "c".repeat(40);
    const candidate = join(dir, sha);
    const project = { siteOrigin: false, protocolVersion: "2", contentRepo: {}, minisignPubkey: [], exceptionTemplate: null };
    for (const root of [dir, candidate]) mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(dir, "config/project.json"), JSON.stringify(project));
    const env = {
      CONTENT_ROOT: dir, CONTENT_STATE_DIR: dir, CONTENT_SYNC: "1", SITE_ORIGIN: "https://host.test",
      API_BASE: "/api", CONTENT_REPO: "host/repo", MINISIGN_PUBKEY: "",
    };
    const settings = yield* loadApiConfig.pipe(environment(env));
    expect(settings.config).toMatchObject({
      siteOrigin: env.SITE_ORIGIN, apiBase: env.API_BASE, contentRepo: env.CONTENT_REPO,
      protocolVersion: "2", minisignPubkey: "", exceptionTemplate: "eligibility-exception.yml",
    });
    for (const [name, key] of [["API_BASE", "apiBase"], ["SITE_ORIGIN", "siteOrigin"], ["MINISIGN_PUBKEY", "minisignPubkey"]] as const) {
      const error = yield* Effect.flip(loadApiConfig.pipe(environment({ ...env, [name]: undefined })));
      expect(error.message).toBe(`invalid config/project.json: ${key}`);
    }
    const file = join(candidate, "config/project.json");
    const boot = settings.contentSync!.boot;
    writeFileSync(file, JSON.stringify(project));
    yield* boot.validateProject(candidate);
    mkdirSync(join(candidate, "protocol"));
    const keyring = join(candidate, "protocol/signing-keys.json");
    writeFileSync(keyring, "not JSON");
    expect((yield* Effect.flip(boot.validateProject(candidate))).message).toBe("invalid protocol/signing-keys.json");
    rmSync(keyring);
    writeFileSync(file, JSON.stringify({ ...project, protocolVersion: ["private value"] }));
    const { ctx } = makeEnv();
    const sync = new ContentSync(ctx, {
      stateDir: dir, log: () => {},
      fetcher: {
        async latest() { return { sha, date: "" }; },
        async commit() { throw new Error("unexpected lookup"); },
        async tarball() { throw new Error("unexpected download"); },
      },
    }, boot);
    expect(yield* Effect.promise(() => sync.sync())).toEqual({ status: "failed", sha, error: "invalid config/project.json: protocolVersion" });
    expect(sync.currentSha).toBeNull();
    const override = yield* loadApiConfig.pipe(environment({ ...env, CONTENT_ROOT: candidate, PROTOCOL_VERSION: "3" }));
    expect(override.config.protocolVersion).toBe("3");
  }));

it.effect("preserves alias precedence, exact switches and broker reads when filing is disabled", () =>
  Effect.gen(function* () {
    const settings = yield* loadApiConfig.pipe(environment({
      API_PORT: "0", PORT: "8123", DB_PATH: ":memory:", DATABASE_PATH: "other",
      CONTENT_SYNC: "false", CONTENT_SYNC_MIN_GAP_SECONDS: "-3", CONTENT_SYNC_INTERVAL_SECONDS: "42.5",
      ADMIN_HTTP_CONTROLS: "1", JOB_QUOTA_PER_DAY: "0", MINISIGN_PUBKEY: "", SITE_ORIGIN: "https://example.test",
      AUTO_REVIEW: "0", AUTO_REVIEW_FUNCTION_NAME: "disabled", ISSUE_FILER: "0", BROKER_REPORTER_FUNCTION_NAME: "reader",
    }));
    expect(settings).toMatchObject({
      port: 0, dbPath: ":memory:", autoReview: null,
      broker: { functionName: "reader", issueFilerAbsence: "disabled" },
      contentSync: { intervalSeconds: 42.5, minGapMs: 0 },
      config: { adminHttpControls: true, jobQuotaPerDay: 0, minisignPubkey: "", siteOrigin: "https://example.test" },
    });
  }));

it.effect("passes the review gate to startup import and closes SQLite when the import throws", () =>
  Effect.gen(function* () {
    const invoke = vi.fn(async () => {});
    const startup = vi.fn<typeof App.createApp>(() => { throw new Error("startup import failed"); });
    const exit = yield* Effect.exit(serveApi.pipe(
      Effect.provide(ServerRuntime.testLayer({
        asyncLambdaInvoker: async () => invoke,
        createApp: startup,
      })),
      environment({
        DB_PATH: ":memory:", AUTO_REVIEW_FUNCTION_NAME: " reviewer ", AUTO_REVIEW_MODEL: " model ", AUTO_REVIEW_MAX_IN_FLIGHT: "4.5",
      }),
    ));
    expect(Exit.isFailure(exit)).toBe(true);
    const deps = startup.mock.calls[0]![0];
    expect(deps.autoReview).toEqual({
      functionName: "reviewer",
      model: "model",
      maxInFlight: 4,
      invoke,
      onResult: expect.any(Function),
      scheduleResettle: expect.any(Function),
    });
    expect(deps.db.isOpen).toBe(false);
  }));

it("runs real createApp startup import with the auto-review gate enabled and enqueues eligible candidates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "api-config-startup-gate-"));
  const dbPath = join(dir, "api.sqlite");
  const contentRoot = resolve(REAL_ROOT, "tests", "fixtures", "content");
  const secrets = { internalHmacKey: "hmac", addressHashKey: "addr", botRequestKey: "bot" };
  const invoke = vi.fn(async () => {});
  const autoReview = { functionName: "reviewer", model: "test-model", maxInFlight: 2, invoke };

  let db = openDb(dbPath);
  let first: App.App | undefined;
  let second: App.App | undefined;
  try {
    // First boot on a fresh DB: startup import runs with the review gate active, holds eligible findings
    // in-review instead of settling them, and records backlog rows in auto_review_jobs.
    first = App.createApp({
      db, clock: new FakeClock(), github: new FakeGitHub(), repoRoot: contentRoot,
      config: defaultConfig(), secrets, policy: POLICY, autoReview,
    });
    expect(deriveCtx(first.ctx).requireFinalAutoReview).toBe(true);
    const f1 = first.ctx.repo!.findings.find((b) => b.finding.data.id === "FND-000001")!;
    expect(deriveFinding(f1, deriveCtx(first.ctx)).state).toBe("in-review");
    expect(all(db, "SELECT * FROM ledger WHERE subject = 'FND-000001'")).toEqual([]);

    const initialJobs = all<{ object: string; state: string }>(db, "SELECT object, state FROM auto_review_jobs WHERE kind = 'finding'");
    const initialByObject = new Map(initialJobs.map((row) => [row.object, row.state]));
    expect(initialByObject.get("FND-000001")).toBe("backlog");
    expect(initialByObject.get("FND-000002")).toBe("backlog");
    expect(initialByObject.get("FND-000006")).toBe("backlog");
    // FND-000004 has only 1 swarm review, below the 2-review gate.
    expect(initialByObject.has("FND-000004")).toBe(false);

    await first.app.dispose();
    first = undefined;
    db.close();

    // Subsequent boot against the existing DB: a newly eligible candidate is enqueued directly as 'queued'
    // during startup importRepo (with a matching auto-review.enqueue audit row).
    db = openDb(dbPath);
    run(db, "DELETE FROM auto_review_jobs WHERE object = 'FND-000001'");
    second = App.createApp({
      db, clock: new FakeClock(), github: new FakeGitHub(), repoRoot: contentRoot,
      config: defaultConfig(), secrets, policy: POLICY, autoReview,
    });
    const queued = all<{ object: string; state: string }>(
      db, "SELECT object, state FROM auto_review_jobs WHERE object = 'FND-000001'",
    );
    expect(queued).toEqual([{ object: "FND-000001", state: "queued" }]);
    const auditRows = all<{ op: string; object: string; new_state: string }>(
      db, "SELECT op, object, new_state FROM audit WHERE op = 'auto-review.enqueue' AND object = 'FND-000001'",
    );
    expect(auditRows).toEqual([{ op: "auto-review.enqueue", object: "FND-000001", new_state: "queued" }]);
  } finally {
    await second?.app.dispose();
    await first?.app.dispose();
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.effect("allows env overrides when synced project.json omits fields or sets exceptionTemplate to null", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "api-config-project-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
    );
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config/project.json"), JSON.stringify({
      exceptionTemplate: null,
    }));

    const resolved = yield* loadApiConfig.pipe(environment({
      CONTENT_ROOT: dir,
      SITE_ORIGIN: "https://override.test",
      API_BASE: "https://override.test/api/v1",
      PROTOCOL_VERSION: "0.9.9",
      CONTENT_REPO: "org/override-repo",
    }));
    expect(resolved.config).toMatchObject({
      siteOrigin: "https://override.test",
      apiBase: "https://override.test/api/v1",
      protocolVersion: "0.9.9",
      contentRepo: "org/override-repo",
      exceptionTemplate: "eligibility-exception.yml",
    });

    // Missing both project.json and env var fails cleanly in the typed error channel.
    const missingExit = yield* Effect.exit(loadApiConfig.pipe(environment({ CONTENT_ROOT: dir })));
    expect(Exit.isFailure(missingExit)).toBe(true);
    if (Exit.isFailure(missingExit)) {
      expect(Cause.hasDies(missingExit.cause)).toBe(false);
    }
  }));

it.effect("validates the next boot checkout using host overrides, not the current checkout's defaults", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "next-boot-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
    );
    const settings = yield* loadApiConfig.pipe(environment({
      CONTENT_SYNC: "1", CONTENT_STATE_DIR: root, SITE_ORIGIN: "https://host.test",
    }));
    const validate = settings.contentSync!.boot.validateProject;
    mkdirSync(join(root, "config"));
    const file = join(root, "config/project.json");
    const project = { siteOrigin: false, apiBase: "/api", protocolVersion: "2", contentRepo: "org/repo" };
    writeFileSync(file, JSON.stringify({ ...project, protocolVersion: "  " }));
    expect((yield* Effect.flip(validate(root))).message).toBe("invalid config/project.json: protocolVersion");
    writeFileSync(file, JSON.stringify(project));
    yield* validate(root);
    mkdirSync(join(root, "protocol"));
    writeFileSync(join(root, "protocol/signing-keys.json"), "not JSON");
    expect((yield* Effect.flip(validate(root))).message).toBe("invalid protocol/signing-keys.json");
  }));

it.effect("reports missing config files and invalid signing keyrings as typed failures rather than defects", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "api-config-files-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
    );
    const missingProject = yield* Effect.exit(loadApiConfig.pipe(environment({ CONTENT_ROOT: dir })));
    expect(Exit.isFailure(missingProject)).toBe(true);
    if (Exit.isFailure(missingProject)) {
      expect(Cause.hasDies(missingProject.cause)).toBe(false);
    }

    mkdirSync(join(dir, "config"), { recursive: true });
    mkdirSync(join(dir, "protocol/signing-keys.json"), { recursive: true });
    writeFileSync(join(dir, "config/project.json"), JSON.stringify({
      siteOrigin: "https://example.test", apiBase: "https://example.test/api",
      protocolVersion: "1", contentRepo: "sample/repo",
    }));
    const unreadableKeyring = yield* Effect.exit(loadApiConfig.pipe(environment({ CONTENT_ROOT: dir })));
    expect(Exit.isFailure(unreadableKeyring)).toBe(true);
    if (Exit.isFailure(unreadableKeyring)) {
      expect(Cause.hasDies(unreadableKeyring.cause)).toBe(false);
    }
  }));

it.effect("rejects empty or non-finite numeric env vars while preserving explicit zero values", () =>
  Effect.gen(function* () {
    for (const [name, extra] of [
      ["API_PORT", {}],
      ["PORT", {}],
      ["JOB_QUOTA_PER_DAY", {}],
      ["CONTENT_SYNC_MIN_GAP_SECONDS", { CONTENT_SYNC: undefined }],
    ] as const) {
      for (const bad of ["", "   ", "abc", "NaN", "Infinity", "-Infinity"]) {
        const exit = yield* Effect.exit(loadApiConfig.pipe(environment({ ...extra, [name]: bad })));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(false);
        }
      }
    }

    const zeros = yield* loadApiConfig.pipe(environment({
      API_PORT: "0",
      JOB_QUOTA_PER_DAY: "0",
      CONTENT_SYNC: undefined,
      CONTENT_SYNC_MIN_GAP_SECONDS: "0",
    }));
    expect(zeros.port).toBe(0);
    expect(zeros.config.jobQuotaPerDay).toBe(0);
    expect(zeros.contentSync?.minGapMs).toBe(0);
  }));
