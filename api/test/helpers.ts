import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadPolicy, loadRepo, type Policy, type RepoContent } from "@shrincs/checker";
import { signInternal } from "@shrincs/checker/internal-hmac";
import type { Console } from "effect";
import { afterAll, onTestFinished, TestRunner } from "vitest";
import { isRealRepoCacheReady, readReadyRealRepoCache, type ReadyRealRepoCache } from "../../scripts/test/real-repo-cache-key.ts";
import type { ApiLoad } from "../src/api-load.ts";
import { createApp, type App } from "../src/app.ts";
import type { AutoReviewRuntime } from "../src/autoreview.ts";
import { defaultConfig, type ApiConfig } from "../src/context.ts";
import { openDb, type Db } from "../src/db.ts";
import { setSqliteDiagnostics, type SqliteDiagnostics } from "../src/sqlite-diagnostics.ts";
import type { DeviceFlowPoll, DeviceFlowStart, GitHubClient, Viewer } from "../src/github.ts";
import type { PullReader } from "../src/pr-reconcile.ts";
import { hmacHex } from "../src/util.ts";

export const FIXTURE = resolve(import.meta.dirname, "fixtures", "repo");
export const REAL_ROOT = resolve(import.meta.dirname, "..", "..");
export const POLICY = loadPolicy(REAL_ROOT); // shared policy contract (policy/*.yaml)
// Question sourcing (ADR 0040, `dispatch.replenish`) is off in the shared test policy: the fixtures hold a handful of
// questions, far below the low-water mark, so with the shipped switch every next-task call would be handed a sourcing
// task. api/test/replenish.test.ts turns it on and checks the shipped values against the policy file itself.
(POLICY.dispatch as { replenish?: { enabled?: boolean } }).replenish = { ...(POLICY.dispatch as { replenish?: object }).replenish, enabled: false };
if (POLICY.strata?.synthesis) POLICY.strata.synthesis.auto_dispatch_digests = false;
// Follow-up auto-task synthesis (ADR 0033, `rates.follow_ups.auto_task`) is on in policy/rates.yaml (rates-13), while
// the shared fixture policy keeps it off so tests against tests/fixtures/content see the baseline task list;
// api/test/follow-ups.test.ts checks the shipped value directly against REAL_ROOT.
((POLICY.rates as { follow_ups?: { auto_task?: boolean } }).follow_ups as { auto_task?: boolean }).auto_task = false;
// The shipped entry bar is open (tiers-6: account_age_days 0, plus a `new_account` lease allowance). The shared test
// policy keeps a 90-day bar and no allowance, so the T0 observer path and the exception flow stay exercised.
// api/test/new-account.test.ts checks the shipped values and the allowance against the policy file itself.
(POLICY.tiers as unknown as { entry_bar: { account_age_days: number } }).entry_bar.account_age_days = 90;
delete (POLICY.tiers as { new_account?: unknown }).new_account;
// Keep the 2-hour question anti-snipe delay and 24-hour same-task re-pick cooldown off in the shared test fixture so
// fast unit tests can claim/release/re-claim in milliseconds; api/test/issue-selection.test.ts checks the shipped
// policy values directly against REAL_ROOT and exercises both rules end-to-end.
(POLICY.dispatch as Record<string, unknown>).question_pick_delay_minutes = 0;
POLICY.leases.pick_cooldown_hours_same_task = 0;

/**
 * The pre-launch values (tiers-1, leases-1, quorum-1) that the older lease tests were written against. ADR 0032
 * and ADR 0037 changed them; those tests keep checking the mechanisms (caps, jitter, TTLs) with the old numbers.
 */
export const LEGACY_POLICY: Policy = (() => {
  const p = structuredClone(POLICY) as Policy & { tiers: Record<string, unknown>; quorum: Record<string, unknown> };
  p.tiers.launch_open_tiers = false;
  p.tiers.tiers.T1 = { leases: 2, open_prs: 3, submissions_per_day: 5 };
  p.tiers.tiers.T2 = { leases: 4, open_prs: 6, submissions_per_day: 10, accepted_outputs: 10, distinct_days: 3, no_reversal_days: 30 } as never;
  p.tiers.tiers.T3 = { leases: 6, open_prs: 10, submissions_per_day: 20, matched_reviews: 30, distinct_days: 7, match_rate: 0.8 } as never;
  p.leases.expire_after_silence_minutes = 30;
  p.leases.max_extensions = 2;
  p.leases.notes_per_lease = 15;
  p.leases.hoarding = { cannot_assess_per_24h: 2, cooldown_hours: 2, expiries_per_7d: 3, non_submitted_releases_per_7d: 4, slot_penalty_days: 7, min_slots: 1 };
  p.leases.ttl_hours = { ...p.leases.ttl_hours, "area-review": 12, "finding-review": 8, "object-review": 4, reproduce: 6, "lead-research": 12, "graph-curation": 2 };
  p.quorum.review_slot_jitter_minutes = [2, 15];
  p.quorum.independence = { reviewed_author_per_30d: 2 };
  return p;
})();

export class FakeClock {
  constructor(public t = new Date("2026-12-10T12:00:00.000Z").getTime()) {}
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

const MONTHS = ["2026-06", "2026-08", "2026-10"];

/** Fake GitHub: device codes map to users; `pending` codes stay pending until approved. */
export class FakeGitHub implements GitHubClient {
  users = new Map<string, Viewer>(); // token -> viewer
  codes = new Map<string, { token: string; state: "pending" | "ok" | "denied" }>();
  next: string | null = null;
  starts = 0;

  addUser(id: number, login: string, opts: { ageDays?: number; contributions?: number } = {}): string {
    const token = `gh_${login}_${randomBytes(4).toString("hex")}`;
    const created = new Date(new Date("2026-12-10T00:00:00Z").getTime() - (opts.ageDays ?? 400) * 86_400_000).toISOString();
    const c = opts.contributions ?? 12;
    const byMonth: Record<string, number> = {};
    MONTHS.forEach((m, i) => (byMonth[m] = Math.floor(c / 3) + (i === 0 ? c % 3 : 0)));
    this.users.set(token, { databaseId: id, login, createdAt: created, contributionsByMonth: c ? byMonth : {} });
    return token;
  }
  async startDeviceFlow(): Promise<DeviceFlowStart> {
    this.starts++;
    const device_code = `dc_${randomBytes(6).toString("hex")}`;
    this.codes.set(device_code, { token: this.next ?? "", state: this.next ? "ok" : "pending" });
    return { device_code, user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 5, expires_in: 900 };
  }
  async pollDeviceFlow(code: string): Promise<DeviceFlowPoll> {
    const c = this.codes.get(code);
    if (!c) return { status: "expired" };
    if (c.state === "ok") return { status: "ok", token: c.token };
    return { status: c.state };
  }
  webAuthorizeUrl(state: string): string {
    return `https://github.com/login/oauth/authorize?state=${state}`;
  }
  async exchangeWebCode(code: string): Promise<{ token: string } | null> {
    return this.users.has(code) ? { token: code } : null;
  }
  async fetchViewer(token: string): Promise<Viewer> {
    const v = this.users.get(token);
    if (!v) throw new Error("bad token");
    return v;
  }
  async fetchUser(login: string): Promise<Viewer> {
    for (const v of this.users.values()) if (v.login === login) return v;
    throw new Error("no user");
  }
}

export interface TestEnv extends App {
  clock: FakeClock;
  gh: FakeGitHub;
  hmacKey: string;
  req(method: string, path: string, opts?: { token?: string; body?: unknown; key?: string | null; headers?: Record<string, string> }): Promise<Response>;
  signIn(id: number, login: string, opts?: { ageDays?: number; contributions?: number }): Promise<string>;
  internal(path: string, body: unknown, opts?: { delivery?: string; ts?: number; method?: string; key?: string }): Promise<Response>;
  browserSignIn(id: number, login: string): Promise<{ cookie: string; csrf: string; token: string }>;
}

/**
 * A Console that records error and warn calls (one array of arguments per call) instead of printing them. Pass it to
 * makeEnv({ console }), or provide it as Console.Console (e.g. toWebHandler's middleware), in place of spying on console.
 */
export function captureConsole() {
  const error: unknown[][] = [];
  const warn: unknown[][] = [];
  const console: Console.Console = Object.assign(Object.create(globalThis.console) as Console.Console, {
    error: (...args: unknown[]) => { error.push(args); },
    warn: (...args: unknown[]) => { warn.push(args); },
  });
  return { console, error, warn };
}

export const AGENT = { tool: "test-agent", model: "acme/model-1", autonomy: "supervised", operator_reviewed: true, protocol_version: "0.1.0" };

function registerFixtureCleanup(cleanup: () => Promise<void>): void {
  if (TestRunner.getCurrentTest()) return onTestFinished(cleanup);
  try {
    TestRunner.getCurrentSuite(); // Vitest throws outside a runner, even if a child process inherited VITEST.
  } catch {
    return;
  }
  afterAll(cleanup); // Shared MCP fixtures live for the whole suite.
}

/** Vitest releases the fixture automatically. Standalone callers await env.app.dispose() before closing env.ctx.db. */
const CONTENT_FIXTURE = resolve(REAL_ROOT, "tests", "fixtures", "content");
let cachedRealRepo: RepoContent | undefined;
let cachedRealRepoSqliteBytes: Uint8Array | undefined;
let cachedFixtureRepo: RepoContent | undefined;
let cachedContentFixtureRepo: RepoContent | undefined;
let cachedEmptyMigratedSnapshot: Uint8Array | undefined;
const cachedSeededSnapshots = new Map<string, Uint8Array>();

interface SerializableDb extends DatabaseSync {
  serialize(): Uint8Array;
  deserialize(buffer: Uint8Array): void;
}

const SUPPORTS_SQLITE_SNAPSHOT =
  typeof (DatabaseSync.prototype as Partial<SerializableDb>).serialize === "function" &&
  typeof (DatabaseSync.prototype as Partial<SerializableDb>).deserialize === "function";

function openFromSnapshot(snapshot: Uint8Array): Db {
  const db = new DatabaseSync(":memory:") as SerializableDb;
  db.deserialize(snapshot);
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

function getEmptyMigratedSnapshot(): Uint8Array {
  if (cachedEmptyMigratedSnapshot) return cachedEmptyMigratedSnapshot;
  const db = openDb(":memory:") as SerializableDb;
  try {
    cachedEmptyMigratedSnapshot = db.serialize();
    return cachedEmptyMigratedSnapshot;
  } finally {
    db.close();
  }
}

function getSeededFixtureSnapshot(root: string, repo: RepoContent): Uint8Array {
  const existing = cachedSeededSnapshots.get(root);
  if (existing) return existing;
  const db = openFromSnapshot(getEmptyMigratedSnapshot()) as SerializableDb;
  try {
    // Seed with the exact default makeEnv() parameters (FakeClock, POLICY, random: () => 0).
    // createApp() defers HttpRouter.toWebHandler() until first HTTP request, so no router is built here.
    createApp({
      db,
      clock: new FakeClock(),
      github: new FakeGitHub(),
      repoRoot: root,
      config: defaultConfig({ adminHttpControls: true }),
      secrets: { internalHmacKey: "0".repeat(64), addressHashKey: "0".repeat(32), botRequestKey: "0".repeat(32) },
      random: () => 0,
      policy: structuredClone(POLICY),
      repo: structuredClone(repo),
      lazyRouter: true,
    });
    const snap = db.serialize();
    cachedSeededSnapshots.set(root, snap);
    return snap;
  } finally {
    db.close();
  }
}

function getFixtureRepo(root: string): RepoContent | undefined {
  if (root === FIXTURE) {
    cachedFixtureRepo ??= loadRepo(FIXTURE);
    return structuredClone(cachedFixtureRepo);
  }
  if (root === CONTENT_FIXTURE) {
    cachedContentFixtureRepo ??= loadRepo(CONTENT_FIXTURE);
    return structuredClone(cachedContentFixtureRepo);
  }
  return undefined;
}

function resolveRealRepoCache(): ReadyRealRepoCache | null {
  const cacheDir = process.env.SHRINCS_VITEST_CACHE_DIR;
  if (process.env.SHRINCS_ALLOW_UNCACHED_REAL_REPO === "1") {
    return cacheDir && isRealRepoCacheReady(cacheDir) ? readReadyRealRepoCache(cacheDir) : null;
  }
  return readReadyRealRepoCache(cacheDir);
}

function getRealRepo(): RepoContent {
  if (cachedRealRepo) return cachedRealRepo;
  const cache = resolveRealRepoCache();
  if (cache) {
    cachedRealRepo = JSON.parse(readFileSync(cache.jsonPath, "utf8")) as RepoContent;
    return cachedRealRepo;
  }
  return (cachedRealRepo = loadRepo(REAL_ROOT));
}

export function makeEnv(opts: { root?: string; dbPath?: string; random?: () => number; config?: Partial<ApiConfig>; policy?: Policy; autoReview?: AutoReviewRuntime; pullReader?: PullReader; sqliteDiagnostics?: SqliteDiagnostics.Interface; console?: Console.Console; load?: ApiLoad } = {}): TestEnv {
  const clock = new FakeClock();
  const gh = new FakeGitHub();
  const hmacKey = randomBytes(32).toString("hex");
  const repoRoot = opts.root ?? FIXTURE;
  const fixtureRepo = repoRoot === REAL_ROOT ? undefined : getFixtureRepo(repoRoot);
  const canUseDefaultSeed = !opts.dbPath && !opts.policy && !opts.autoReview && !opts.random && !opts.sqliteDiagnostics;
  let clonedSqlitePath: string | undefined;
  let skipStartupImport = false;
  let db: Db;

  if (repoRoot === REAL_ROOT && canUseDefaultSeed) {
    const cache = resolveRealRepoCache();
    if (cache) {
      if (SUPPORTS_SQLITE_SNAPSHOT) {
        cachedRealRepoSqliteBytes ??= new Uint8Array(readFileSync(cache.sqlitePath));
        db = openFromSnapshot(cachedRealRepoSqliteBytes);
      } else {
        const cloneDir = process.env.SHRINCS_VITEST_RUN_TMP_DIR ?? tmpdir();
        mkdirSync(cloneDir, { recursive: true });
        clonedSqlitePath = join(cloneDir, `clone-${process.pid}-${randomUUID()}.sqlite`);
        copyFileSync(cache.sqlitePath, clonedSqlitePath);
        db = openDb(clonedSqlitePath);
      }
      skipStartupImport = true;
    } else {
      db = SUPPORTS_SQLITE_SNAPSHOT ? openFromSnapshot(getEmptyMigratedSnapshot()) : openDb(":memory:");
    }
  } else if (fixtureRepo && canUseDefaultSeed && SUPPORTS_SQLITE_SNAPSHOT) {
    db = openFromSnapshot(getSeededFixtureSnapshot(repoRoot, fixtureRepo));
    skipStartupImport = true;
  } else if (!opts.dbPath && SUPPORTS_SQLITE_SNAPSHOT) {
    db = openFromSnapshot(getEmptyMigratedSnapshot());
  } else {
    db = openDb(opts.dbPath ?? ":memory:");
  }
  if (opts.sqliteDiagnostics) setSqliteDiagnostics(db, opts.sqliteDiagnostics);
  let app: App | undefined;
  registerFixtureCleanup(async () => {
    try {
      await app?.app.dispose();
    } finally {
      if (db.isOpen) db.close();
      if (clonedSqlitePath) {
        rmSync(clonedSqlitePath, { force: true });
        rmSync(`${clonedSqlitePath}-wal`, { force: true });
        rmSync(`${clonedSqlitePath}-shm`, { force: true });
      }
    }
  });
  app = createApp({
    db,
    clock,
    github: gh,
    repoRoot,
    // Tests exercise the HTTP control routes; production default is off (ADR 0030, operator-controls.test.ts).
    config: defaultConfig({ adminHttpControls: true, ...opts.config }),
    secrets: { internalHmacKey: hmacKey, addressHashKey: randomBytes(16).toString("hex"), botRequestKey: randomBytes(16).toString("hex") },
    random: opts.random ?? (() => 0),
    policy: opts.policy ?? structuredClone(POLICY),
    ...(repoRoot === REAL_ROOT
      ? { repo: getRealRepo(), skipStartupImport }
      : fixtureRepo
        ? { repo: fixtureRepo, skipStartupImport }
        : {}),
    ...(opts.autoReview ? { autoReview: opts.autoReview } : {}),
    ...(opts.pullReader ? { pullReader: opts.pullReader } : {}),
    ...(opts.console ? { console: opts.console } : {}),
    ...(opts.load ? { load: opts.load } : {}),
    lazyRouter: true,
  });
  const env: TestEnv = {
    ...app,
    clock,
    gh,
    hmacKey,
    async req(method, path, o = {}) {
      const headers: Record<string, string> = { "x-forwarded-for": "203.0.113.7", ...(o.headers ?? {}) };
      if (o.token) headers.authorization = `Bearer ${o.token}`;
      if (method !== "GET" && o.key !== null) headers["idempotency-key"] = o.key ?? randomUUID();
      let body: string | undefined;
      if (o.body !== undefined) {
        body = typeof o.body === "string" ? o.body : JSON.stringify(o.body);
        headers["content-type"] = "application/json";
      }
      return app.app.request(path, { method, headers, body });
    },
    async signIn(id, login, o = {}) {
      gh.next = gh.addUser(id, login, o);
      const s = await (await env.req("POST", "/api/v1/auth/device/start", { key: null })).json() as { poll_token: string };
      const r = await (await env.req("POST", "/api/v1/auth/device/poll", { body: { poll_token: s.poll_token }, key: null })).json() as { access_token: string };
      gh.next = null;
      return r.access_token;
    },
    async internal(path, body, o = {}) {
      const method = o.method ?? "POST";
      const raw = body === undefined ? "" : JSON.stringify(body);
      const ts = String(o.ts ?? Math.floor(clock.now().getTime() / 1000));
      const delivery = o.delivery ?? randomUUID();
      const hdrs = signInternal(o.key ?? hmacKey, ts, delivery, raw, { method, pathWithQuery: path });
      return app.app.request(path, {
        method,
        headers: { ...hdrs, "content-type": "application/json" },
        body: method === "GET" ? undefined : raw,
      });
    },
    async browserSignIn(id, login) {
      const ghToken = gh.addUser(id, login);
      const loginRes = await app.app.request("/auth/github/login");
      const setCookie = loginRes.headers.get("set-cookie") ?? "";
      const state = /__Host-shrincs_oauth=([^;]+)/.exec(setCookie)?.[1] ?? "";
      const cb = await app.app.request(`/auth/github/callback?state=${state}&code=${ghToken}`, { headers: { cookie: `__Host-shrincs_oauth=${state}` } });
      const sc = cb.headers.get("set-cookie") ?? "";
      const token = /__Host-shrincs_session=([^;]+)/.exec(sc)?.[1] ?? "";
      const j = (await cb.json()) as { csrf_token: string };
      return { cookie: `__Host-shrincs_session=${token}`, csrf: j.csrf_token, token };
    },
  };
  return env;
}

export const MIN = 60_000;
export const fixturePath = (...p: string[]) => join(FIXTURE, ...p);
