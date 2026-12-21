// Choose the API snapshot a `site.yml` build uses (see .github/workflows/README.md, "API snapshot").
//
// 1. API_SNAPSHOT_URL set but not an https URL ending in /api/v1/snapshot or /api/v1/snapshot/site: fail at once (a mistyped variable).
// 2. Fresh: GET API_SNAPSHOT_URL (3 attempts), valid and at most five minutes old.
// 3. Else warn and use the newest valid data: the last good snapshot from the digest-checked `site-current`
//    release or a newer, stale API response (ADR 5097). Never discard good fallback data for its age.
// 4. Else an empty snapshot, but only when that is explicitly allowed: the repository has no SITE_ORIGIN variable
//    yet (an unconfigured project) or SITE_ALLOW_EMPTY_SNAPSHOT=true (the very first build of an empty project).
// 5. Else fail, so an empty site is never published by accident.
//
// The CLI runs before `bun install` and holds no token: the workflow downloads the release with `gh` in an earlier
// step that runs no repo code, and passes the directory here.
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { TASK_STATES } from "../../checker/src/model.ts";
import { reviewRecordedAtProblems } from "../../checker/src/snapshot.ts";
import { parsePointer } from "../../infra/lambdas/site-deployer/handler.ts";
import { readTarGzEntry } from "../../infra/lambdas/site-deployer/untar.ts";

export const SNAPSHOT_SCHEMA = "shrincs-api-snapshot/1";
export const SNAPSHOT_URL_SUFFIX = "/api/v1/snapshot";
export const SNAPSHOT_SITE_URL_SUFFIX = "/api/v1/snapshot/site";
/** Where a build stores the snapshot it used, inside site/dist (and so inside site.tgz and on the site). */
export const EMBEDDED_SNAPSHOT = "_build/api-snapshot.json.gz";
const LEGACY_EMBEDDED_SNAPSHOT = "_build/api-snapshot.json";
export const ATTEMPTS = 3;
const ARRAYS = ["tasks", "leases", "audit", "ledger", "people", "intake", "orchestrator_runs"] as const;

/** Undefined when the URL is usable; otherwise the reason. */
export function snapshotUrlProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `API_SNAPSHOT_URL is not a URL: ${JSON.stringify(raw)}`;
  }
  if (url.protocol !== "https:") return `API_SNAPSHOT_URL must be https: ${raw}`;
  const okSuffix = url.pathname.endsWith(SNAPSHOT_URL_SUFFIX) || url.pathname.endsWith(SNAPSHOT_SITE_URL_SUFFIX);
  if (!okSuffix || url.search || url.hash) {
    return `API_SNAPSHOT_URL must end in ${SNAPSHOT_URL_SUFFIX} or ${SNAPSHOT_SITE_URL_SUFFIX} (production: https://shrincs.review${SNAPSHOT_URL_SUFFIX}): got ${raw}`;
  }
  return undefined;
}

export interface ShapeContext {
  /** The content checkout has task records, so a real snapshot lists tasks. */
  contentHasTasks: boolean;
  /** Counts in the last good snapshot, if any: a project never goes back to no tasks or no people. */
  previous?: { tasks: number; people: number };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const MIRROR_GITHUB_URL_RE = /^https:\/\/github\.com\/shrincsnet\/review-[A-Za-z0-9._-]+\/(?:issues|pull)\/\d+$/;

/** Both sources must be usable by the board and leaderboards. Age only affects which source we prefer. */
export function snapshotProblems(value: unknown, ctx: ShapeContext, now: number): string[] {
  if (!isRecord(value)) return ["not a JSON object"];
  const out: string[] = [];
  if (value.schema !== SNAPSHOT_SCHEMA) out.push(`schema is ${JSON.stringify(value.schema)}, expected ${SNAPSHOT_SCHEMA}`);
  const stamp = value.generated_at;
  const at = typeof stamp === "string" ? Date.parse(stamp) : NaN;
  const iso = Number.isFinite(at) ? new Date(at).toISOString() : "";
  if (!iso || (stamp !== iso && stamp !== iso.replace(".000Z", "Z"))) {
    out.push("generated_at is missing or not a time");
  } else if (at > now + 60_000) out.push("generated_at is more than one minute in the future");
  if (!isRecord(value.status)) out.push("status is missing");
  else if (!isRecord(value.status.protocol) || !isRecord(value.status.budget) ||
    !Array.isArray(value.status.components) || !Array.isArray(value.status.incidents)) out.push("status is incomplete");
  for (const k of ARRAYS) if (!Array.isArray(value[k])) out.push(`${k} is missing`);
  if (out.length) return out;
  if ("ledger_entry_count" in value && !count(value.ledger_entry_count)) out.push("ledger_entry_count is not a count");
  if ("ledger_max_seq" in value && value.ledger_max_seq !== null && !count(value.ledger_max_seq)) out.push("ledger_max_seq is not a count or null");
  out.push(...reviewRecordedAtProblems(value));
  if (out.length) return out;
  const len = (k: (typeof ARRAYS)[number]) => (value[k] as unknown[]).length;
  if (len("tasks") === 0 && (ctx.contentHasTasks || (ctx.previous?.tasks ?? 0) > 0)) out.push("tasks is empty but the project has tasks");
  if (len("people") === 0 && (len("ledger") > 0 || len("leases") > 0 || (ctx.previous?.people ?? 0) > 0)) out.push("people is empty but the project has people");
  if (out.length) return out;
  if (Array.isArray(value.tasks) && !value.tasks.every((t) =>
    typeof t?.id === "string" && t.id && TASK_STATES.includes(t.state) && count(t.slots) &&
    count(t.active) && count(t.fulfilled) && Array.isArray(t.holders) && t.holders.length === t.active)) out.push("invalid task or holder counts");
  if (Array.isArray(value.people) && !value.people.every((p) =>
    count(p?.id) && typeof p.login === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(p.login) && typeof p.tier === "string")) out.push("invalid person");
  if (Array.isArray(value.ledger) && !value.ledger.every((e) =>
    count(e?.person) && count(e.seq) && Number.isSafeInteger(e.centipoints) && typeof e.event === "string" &&
    typeof e.subject === "string" && typeof e.at === "string" && Number.isFinite(Date.parse(e.at)))) out.push("invalid ledger entry");
  if (!out.length && Array.isArray(value.ledger)) {
    const ledger = value.ledger as { seq: number }[];
    if ("ledger_entry_count" in value && value.ledger_entry_count !== ledger.length) out.push("ledger_entry_count does not match ledger");
    let ledgerMax: number | null = null;
    for (const e of ledger) {
      if (ledgerMax === null || e.seq > ledgerMax) ledgerMax = e.seq;
    }
    if ("ledger_max_seq" in value && value.ledger_max_seq !== ledgerMax) out.push("ledger_max_seq does not match ledger");
  }
  if ("mirrors" in value && value.mirrors !== undefined) {
    if (!isRecord(value.mirrors)) {
      out.push("mirrors is not an object");
    } else if ("publications" in value.mirrors && value.mirrors.publications !== undefined) {
      if (!Array.isArray(value.mirrors.publications)) {
        out.push("mirrors.publications is not an array");
      } else if (
        !value.mirrors.publications.every(
          (p) => isRecord(p) && typeof p.github_url === "string" && MIRROR_GITHUB_URL_RE.test(p.github_url),
        )
      ) {
        out.push("invalid mirror publication github_url");
      }
    }
  }
  return out;
}

export type LastGood =
  | { ok: true; text: string; value: Record<string, unknown>; sha: string }
  | { ok: false; reason: string };

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Uint8Array);
  }
  return hash.digest("hex");
}

/** Read the snapshot embedded in the downloaded `site-current` assets (site-current.json + site.tgz) in `dir`. */
export async function readLastGood(dir: string): Promise<LastGood> {
  const pointerFile = join(dir, "site-current.json");
  const tgzFile = join(dir, "site.tgz");
  if (!existsSync(pointerFile) || !existsSync(tgzFile)) return { ok: false, reason: "no site-current release assets were downloaded" };
  try {
    const pointer = parsePointer(readFileSync(pointerFile));
    const digest = await sha256File(tgzFile);
    if (digest !== pointer.digest) return { ok: false, reason: "site.tgz does not match the site-current.json digest (release mid-update?)" };
    let body = await readTarGzEntry(() => createReadStream(tgzFile), EMBEDDED_SNAPSHOT);
    let sourceName = EMBEDDED_SNAPSHOT;
    if (body) {
      body = gunzipSync(body);
    } else {
      body = await readTarGzEntry(() => createReadStream(tgzFile), LEGACY_EMBEDDED_SNAPSHOT);
      sourceName = LEGACY_EMBEDDED_SNAPSHOT;
    }
    if (!body) return { ok: false, reason: `the published site.tgz (${pointer.sha.slice(0, 7)}) has no ${EMBEDDED_SNAPSHOT} or ${LEGACY_EMBEDDED_SNAPSHOT}` };
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    const value = JSON.parse(text) as unknown;
    if (!isRecord(value)) return { ok: false, reason: `${sourceName} is not a JSON object` };
    return { ok: true, text, value, sha: pointer.sha };
  } catch (e) {
    return { ok: false, reason: `cannot read the published snapshot: ${(e as Error).message}` };
  }
}

export interface ResolveInput {
  /** vars.API_SNAPSHOT_URL ("" when unset). */
  url: string;
  /** No SITE_ORIGIN variable, or SITE_ALLOW_EMPTY_SNAPSHOT=true. */
  allowEmpty: boolean;
  contentHasTasks: boolean;
  lastGood: LastGood;
}

export interface ResolveDeps {
  now?(): number;
  fetchText(url: string, signal?: AbortSignal): Promise<string>;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface Decision {
  source: "fresh" | "last-good" | "stale-api" | "empty" | "fail";
  /** The snapshot JSON to build with, unless empty or failed. */
  text?: string;
  generatedAt?: string;
  /** GitHub workflow commands (::error::, ::warning::, ::notice::), one line each. */
  annotations: string[];
}

const oneLine = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const EMPTY_HINT = "SITE_ALLOW_EMPTY_SNAPSHOT=true is only for the very first build of an empty project";

type ResponseData = { text: string } | { problem: string };
/** Each yielded number is the delay before the next GET. Both runners use this same retry and fallback policy. */
export type SnapshotPlan = Generator<number, Decision, ResponseData>;

/** Shared snapshot decision logic; the runner supplies the current time at each validation. */
export function* snapshotPlan(input: ResolveInput, nowMs: () => number): SnapshotPlan {
  const fail = (msg: string): Decision => ({ source: "fail", annotations: [`::error title=API snapshot::${oneLine(msg)}`] });
  const empty = (msg: string, level: "notice" | "warning"): Decision => ({ source: "empty", annotations: [`::${level} title=API snapshot::${oneLine(msg)}`] });

  if (!input.url) {
    if (input.allowEmpty) return empty("API_SNAPSHOT_URL is not set; building with the empty API snapshot (explicitly allowed)", "notice");
    return fail(`API_SNAPSHOT_URL is not set. Set it to the API's https://<origin>${SNAPSHOT_URL_SUFFIX}; ${EMPTY_HINT}.`);
  }
  const bad = snapshotUrlProblem(input.url);
  if (bad) return fail(bad);

  const lg = input.lastGood;
  const ctx: ShapeContext = { contentHasTasks: input.contentHasTasks };
  const fallbackProblems = lg.ok ? snapshotProblems(lg.value, ctx, nowMs()) : [];
  let fallback: { source: "last-good" | "stale-api"; text: string; generatedAt: string; origin: string } | undefined;
  if (lg.ok && !fallbackProblems.length && Array.isArray(lg.value.tasks) && Array.isArray(lg.value.people)) {
    ctx.previous = { tasks: lg.value.tasks.length, people: lg.value.people.length };
    fallback = { source: "last-good", text: lg.text, generatedAt: lg.value.generated_at as string, origin: `the published site ${lg.sha.slice(0, 7)}` };
  }

  let freshProblem = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const response = yield (attempt - 1) * 5000;
    if ("problem" in response) {
      freshProblem = response.problem;
      continue;
    }
    const { text } = response;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      freshProblem = "response is not JSON";
      continue;
    }
    const now = nowMs();
    const problems = snapshotProblems(value, ctx, now);
    if (problems.length) {
      freshProblem = `invalid snapshot: ${problems.join("; ")}`;
      continue;
    }
    const generatedAt = (value as { generated_at: string }).generated_at;
    const at = Date.parse(generatedAt);
    if (now - at <= 5 * 60_000) return { source: "fresh", text, generatedAt, annotations: [] };
    freshProblem = `snapshot generated ${generatedAt} is over five minutes old`;
    if (!fallback || at > Date.parse(fallback.generatedAt)) {
      fallback = { source: "stale-api", text, generatedAt, origin: "the API" };
    }
  }
  freshProblem = `${input.url}: ${freshProblem}`;

  if (fallback) {
    const { source, text, generatedAt, origin } = fallback;
    return {
      source, text, generatedAt,
      annotations: [`::warning title=Stale API snapshot::${oneLine(`${freshProblem}. Building with the last good snapshot, generated ${generatedAt}, from ${origin}. Pages show that time.`)}`],
    };
  }
  freshProblem += lg.ok ? `; the published snapshot is invalid too: ${fallbackProblems.join("; ")}` : `; no last good snapshot: ${lg.reason}`;
  if (input.allowEmpty) return empty(`${freshProblem}. Building with the empty API snapshot (explicitly allowed).`, "warning");
  return fail(`${freshProblem}. Not publishing a site without API data; the live site stays as it is. ${EMPTY_HINT}.`);
}

// Before install there is no Effect runtime to interrupt a port that ignores the signal.
async function bootstrapWait<A>(work: Promise<A>, signal?: AbortSignal): Promise<A> {
  if (!signal) return work;
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([cancelled, work]);
  } finally {
    signal.removeEventListener("abort", abort!);
  }
}

/** site.yml resolves before install. Never let Bun auto-install a dependency outside the frozen lockfile. */
export async function resolveSnapshot(input: ResolveInput, deps: ResolveDeps, signal?: AbortSignal): Promise<Decision> {
  if (existsSync(join(import.meta.dirname, "../../node_modules/effect/package.json"))) {
    const { runSnapshotPlan } = await import("./site-snapshot-effect.ts");
    return runSnapshotPlan(snapshotPlan, input, deps, signal);
  }
  signal?.throwIfAborted();
  const plan = snapshotPlan(input, () => deps.now?.() ?? Date.now());
  let step = plan.next();
  while (!step.done) {
    if (step.value) await bootstrapWait(deps.sleep?.(step.value, signal) ?? delay(step.value, undefined, { signal }), signal);
    signal?.throwIfAborted();
    let response: ResponseData;
    try {
      response = { text: await bootstrapWait(deps.fetchText(input.url, signal), signal) };
    } catch (cause) {
      signal?.throwIfAborted();
      response = { problem: (cause as Error).message };
    }
    signal?.throwIfAborted();
    step = plan.next(response);
  }
  return step.value;
}

export function contentHasTasks(root: string): boolean {
  const dir = join(root, "tasks");
  return existsSync(dir) && readdirSync(dir).some((f) => /^TASK-\d+\.md$/.test(f));
}

const DIAGNOSTIC_HEADERS = [
  "content-encoding", "content-length", "content-type", "etag", "age", "x-cache", "x-amz-cf-pop", "x-request-id",
] as const;

function responseDiagnostics(res: Response): string {
  const parts = [`status=${res.status}`];
  for (const name of DIAGNOSTIC_HEADERS) {
    const value = res.headers.get(name);
    if (value !== null) parts.push(`${name}=${value}`);
  }
  return parts.join(" ");
}

async function fetchText(url: string, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(90_000);
  const res = await fetch(url, {
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { accept: "application/json", "accept-encoding": "gzip" },
  });
  if (!res.ok) {
    console.error(`API snapshot fetch failed (${responseDiagnostics(res)})`);
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  try {
    return await res.text();
  } catch (e) {
    console.error(`API snapshot body decode failed (${responseDiagnostics(res)}): ${(e as Error).message}`);
    throw e;
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main(): Promise<number> {
  const out = arg("--out");
  const lastGoodDir = arg("--last-good");
  if (!out || !lastGoodDir) {
    console.error("usage: bun scripts/ops/site-snapshot-source.ts --out <file> --last-good <dir> [--content-root <dir>]");
    return 2;
  }
  const env = process.env;
  const decision = await resolveSnapshot(
    {
      url: (env.API_SNAPSHOT_URL ?? "").trim(),
      allowEmpty: !env.SITE_ORIGIN_VAR || env.SITE_ALLOW_EMPTY_SNAPSHOT === "true",
      contentHasTasks: contentHasTasks(resolve(arg("--content-root") ?? ".")),
      lastGood: await readLastGood(lastGoodDir),
    },
    { fetchText },
  );
  for (const a of decision.annotations) console.log(a);
  if (decision.source === "fail") return 1;
  if (decision.text !== undefined) {
    writeFileSync(out, decision.text);
    if (env.GITHUB_ENV) appendFileSync(env.GITHUB_ENV, `API_SNAPSHOT=${resolve(out)}\n`);
  }
  const line = `API snapshot: **${decision.source}**${decision.generatedAt ? `, generated ${decision.generatedAt}` : ""}`;
  console.log(line.replace(/\*/g, ""));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) process.exitCode = await main();
