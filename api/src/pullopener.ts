// Sanctioned fork-only pull-request opener (`POST /api/v1/pulls`, `POST /api/v1/leases/:id/open-pr`,
// `PATCH /api/v1/pulls/:pr`, and MCP `open_pr` / `update_pr`). Lets contributors using a narrow fork-only fine-grained
// PAT (`4.1 a`, `Contents: read and write` on `<login>/shrincs.review` only) push a branch to their fork and ask the
// Task API to open or update their own contributor PR on `shrincsnet/shrincs.review` through `broker-pulls`
// (`{pull_requests: write}` installation token), with hard anti-encroachment checks before any GitHub write.
import { isPlatformPath, parseBranch, parsePrForm, type BranchKind } from "@shrincs/checker";
import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientResponse } from "effect/http";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { mode } from "./controls.ts";
import { get, run, tx } from "./db.ts";
import { proxyFor, type BrokerToken, type Invoker } from "./issuefiler.ts";
import { ORG_ADMIN_REFUSAL, inGrace, leaseRow, linkSubmission, orgAdminEntry, parseAgent, settleLease, type LeaseRow } from "./leases.ts";
import { effectiveTier, isConflicted, limits, requirePerson } from "./people.ts";
import { ApiError, TIER_RANK, iso, isStringArray, notFound } from "./util.ts";

export const PULL_OPENER_TIMEOUT_MS = 10_000;
export const PULL_OPENER_BUDGET_MS = 15_000;

export type PullOpenerAbsence = "disabled" | "unconfigured";

export interface ForkInfo {
  fork: boolean;
  ownerId: number;
  ownerLogin: string;
  parentFullName: string | null;
}

export interface CompareInfo {
  status: "ahead" | "behind" | "identical" | "diverged" | string;
  aheadBy: number;
  commits: { sha: string; message?: string }[];
  files: { filename: string; previous_filename?: string; status?: string }[];
}

export interface OpenedPull {
  number: number;
  url: string;
  headSha: string;
  state: string;
  alreadyExisted?: boolean;
}

export interface LivePull {
  number: number;
  url: string;
  state: string;
  title: string;
  body: string;
  headBranch: string;
  headSha: string;
  headRepoFork: boolean;
  headOwnerId: number | null;
  headOwnerLogin: string | null;
  baseRepoFullName: string;
}

export interface UpdatedPull {
  number: number;
  url: string;
  state: string;
  title: string;
  headSha: string;
  headBranch: string;
}

/** Payload required to open a contributor fork pull request via GitHub REST. */
export interface OpenPullRequestInput {
  title: string;
  body: string;
  head: string;
  base: string;
  owner: string;
  headBranch: string;
}

/** Allowed mutable fields when updating or closing a contributor pull request. */
export interface UpdatePullRequestPatch {
  title?: string;
  body?: string;
  state?: "closed";
}

export interface PullOpener {
  hasPullsWrite(signal?: AbortSignal): Promise<boolean>;
  getFork(owner: string, repoName: string, signal?: AbortSignal): Promise<ForkInfo | null>;
  compareBranch(baseBranch: string, owner: string, headBranch: string, signal?: AbortSignal): Promise<CompareInfo | null>;
  openPull(input: OpenPullRequestInput, signal?: AbortSignal): Promise<OpenedPull>;
  getPull(pr: number, signal?: AbortSignal): Promise<LivePull | null>;
  updatePull(pr: number, patch: UpdatePullRequestPatch, signal?: AbortSignal): Promise<UpdatedPull>;

  /** Native Effect variant of `hasPullsWrite` that runs directly in the caller's Effect fiber. */
  readonly hasPullsWriteEffect?: () => Effect.Effect<boolean, Error>;
  /** Native Effect variant of `getFork` that runs directly in the caller's Effect fiber. */
  readonly getForkEffect?: (owner: string, repoName: string) => Effect.Effect<ForkInfo | null, Error>;
  /** Native Effect variant of `compareBranch` that runs directly in the caller's Effect fiber. */
  readonly compareBranchEffect?: (baseBranch: string, owner: string, headBranch: string) => Effect.Effect<CompareInfo | null, Error>;
  /** Native Effect variant of `openPull` that runs directly in the caller's Effect fiber. */
  readonly openPullEffect?: (input: OpenPullRequestInput) => Effect.Effect<OpenedPull, Error>;
  /** Native Effect variant of `getPull` that runs directly in the caller's Effect fiber. */
  readonly getPullEffect?: (pr: number) => Effect.Effect<LivePull | null, Error>;
  /** Native Effect variant of `updatePull` that runs directly in the caller's Effect fiber. */
  readonly updatePullEffect?: (pr: number, patch: UpdatePullRequestPatch) => Effect.Effect<UpdatedPull, Error>;
}

/** Thrown by `PullOpener.openPull` or `updatePull` when GitHub rejects the payload with HTTP 422 and no existing PR matches. */
export class PullValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PullValidationError";
  }
}

const TokenResponse = Schema.Struct({
  token: Schema.NonEmptyString,
  expires_at: Schema.String.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value)))),
  permissions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

const RepoSchema = Schema.Struct({
  fork: Schema.Boolean,
  owner: Schema.Struct({ id: Schema.Number, login: Schema.String }),
  parent: Schema.optionalKey(Schema.NullOr(Schema.Struct({ full_name: Schema.String }))),
  source: Schema.optionalKey(Schema.NullOr(Schema.Struct({ full_name: Schema.String }))),
});

const CompareSchema = Schema.Struct({
  status: Schema.String,
  ahead_by: Schema.Number,
  commits: Schema.Array(Schema.Struct({
    sha: Schema.String,
    commit: Schema.optionalKey(Schema.NullOr(Schema.Struct({
      message: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }))),
  })),
  files: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({
    filename: Schema.String,
    previous_filename: Schema.optionalKey(Schema.NullOr(Schema.String)),
    status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  })))),
});

const PullCreatedSchema = Schema.Struct({
  number: Schema.Number,
  html_url: Schema.String,
  state: Schema.String,
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  head: Schema.Struct({
    sha: Schema.String,
    ref: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
});

const OpenPullListSchema = Schema.Array(PullCreatedSchema);

const PullDetailSchema = Schema.Struct({
  number: Schema.Number,
  html_url: Schema.String,
  state: Schema.String,
  title: Schema.String,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  head: Schema.Struct({
    ref: Schema.String,
    sha: Schema.String,
    repo: Schema.optionalKey(Schema.NullOr(Schema.Struct({
      fork: Schema.Boolean,
      owner: Schema.optionalKey(Schema.NullOr(Schema.Struct({
        id: Schema.Number,
        login: Schema.String,
      }))),
    }))),
  }),
  base: Schema.Struct({
    repo: Schema.Struct({
      full_name: Schema.String,
    }),
  }),
});

function brokerPullCredential(invoker: Invoker, functionName: string, now: () => number = Date.now, timeoutMs = PULL_OPENER_TIMEOUT_MS) {
  let cached: BrokerToken | undefined;
  const refresh = Effect.gen(function* () {
    const raw = yield* Effect.tryPromise({
      try: (signal) => invoker.invoke(functionName, { action: "token" }, signal),
      catch: (cause) => cause instanceof Error ? cause : new Error("broker-pulls: invoke failed"),
    });
    const result = yield* Schema.decodeUnknownEffect(TokenResponse)(raw).pipe(
      Effect.mapError(() => new Error("broker-pulls: malformed token response")),
    );
    cached = { ...result, permissions: result.permissions ?? {} };
    return cached;
  }).pipe(Effect.timeout(timeoutMs), Effect.cachedWithTTL(0), Effect.runSync);
  return {
    get: Effect.suspend(() => cached && Date.parse(cached.expires_at) - 5 * 60_000 > now() ? Effect.succeed(cached) : refresh),
    invalidate: (used: BrokerToken) => { if (cached === used) cached = undefined; },
  };
}

const FETCH_HTTP_CLIENT = Effect.runSync(
  Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer),
);

/** Runs an Effect-based pull opener operation behind a Promise + AbortSignal boundary. */
function runPullOpenerEffect<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return Effect.runPromise(effect, { signal });
}

export class BrokerPullOpener implements PullOpener {
  private readonly credential: ReturnType<typeof brokerPullCredential>;
  private readonly proxiedFetch: typeof fetch;

  constructor(
    invoker: Invoker,
    functionName: string,
    private readonly repo: string,
    private readonly opts: {
      fetch?: typeof fetch;
      now?: () => number;
      apiBase?: string;
      timeoutMs?: number;
      env?: Record<string, string | undefined>;
    } = {},
  ) {
    this.credential = brokerPullCredential(invoker, functionName, opts.now, opts.timeoutMs);
    const customTransport = opts.fetch;
    this.proxiedFetch = (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (customTransport) return customTransport(target, init);
      const proxy = proxyFor(target, this.opts.env ?? process.env);
      return fetch(target, proxy ? ({ ...init, proxy } as RequestInit) : init);
    };
  }

  private requestEffect<A>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    handle: (res: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, Error>,
    body?: unknown,
  ): Effect.Effect<A, Error> {
    const url = `${this.opts.apiBase ?? "https://api.github.com"}${path}`;
    return Effect.gen({ self: this }, function* () {
      const credential = yield* this.credential.get;
      const client = HttpClient.withScope(FETCH_HTTP_CLIENT);
      const headers = {
        Authorization: `Bearer ${credential.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "shrincs-review-api",
      };
      const jsonBody = body === undefined ? undefined : HttpBody.raw(JSON.stringify(body), { contentType: "application/json" });
      const res = yield* (
        method === "GET" ? client.get(url, { headers })
        : method === "POST" ? client.post(url, { headers, body: jsonBody! })
        : client.patch(url, { headers, body: jsonBody! })
      );
      if (res.status === 401) this.credential.invalidate(credential);
      return yield* handle(res);
    }).pipe(
      Effect.scoped,
      Effect.timeout(this.opts.timeoutMs ?? PULL_OPENER_TIMEOUT_MS),
      Effect.provideService(FetchHttpClient.Fetch, (input, init) => this.proxiedFetch(String(input), init)),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    );
  }

  hasPullsWriteEffect(): Effect.Effect<boolean, Error> {
    return this.credential.get.pipe(
      Effect.map((cred) => cred.permissions.pull_requests === "write" || cred.permissions.pulls === "write"),
    );
  }

  hasPullsWrite(signal?: AbortSignal): Promise<boolean> {
    return runPullOpenerEffect(this.hasPullsWriteEffect(), signal);
  }

  getForkEffect(owner: string, repoName: string): Effect.Effect<ForkInfo | null, Error> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
    return this.requestEffect("GET", path, (res) => {
      if (res.status === 404) return Effect.succeed(null);
      if (res.status < 200 || res.status >= 300) return Effect.fail(new Error(`github: GET ${path} -> ${res.status}`));
      return HttpClientResponse.schemaBodyJson(RepoSchema)(res).pipe(
        Effect.map((r) => ({
          fork: r.fork,
          ownerId: r.owner.id,
          ownerLogin: r.owner.login,
          parentFullName: r.parent?.full_name ?? r.source?.full_name ?? null,
        })),
        Effect.mapError(() => new Error("github: malformed fork metadata")),
      );
    });
  }

  getFork(owner: string, repoName: string, signal?: AbortSignal): Promise<ForkInfo | null> {
    return runPullOpenerEffect(this.getForkEffect(owner, repoName), signal);
  }

  compareBranchEffect(baseBranch: string, owner: string, headBranch: string): Effect.Effect<CompareInfo | null, Error> {
    const path = `/repos/${this.repo}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(owner)}:${encodeURIComponent(headBranch)}`;
    return this.requestEffect("GET", path, (res) => {
      if (res.status === 404) return Effect.succeed(null);
      if (res.status < 200 || res.status >= 300) return Effect.fail(new Error(`github: GET ${path.split("...")[0]} -> ${res.status}`));
      return HttpClientResponse.schemaBodyJson(CompareSchema)(res).pipe(
        Effect.map((r) => ({
          status: r.status,
          aheadBy: r.ahead_by,
          commits: r.commits.map((c) => ({ sha: c.sha, ...(c.commit?.message ? { message: c.commit.message } : {}) })),
          files: (r.files ?? []).map((f) => ({
            filename: f.filename,
            ...(f.previous_filename ? { previous_filename: f.previous_filename } : {}),
            ...(f.status ? { status: f.status } : {}),
          })),
        })),
        Effect.mapError(() => new Error("github: malformed compare response")),
      );
    });
  }

  compareBranch(baseBranch: string, owner: string, headBranch: string, signal?: AbortSignal): Promise<CompareInfo | null> {
    return runPullOpenerEffect(this.compareBranchEffect(baseBranch, owner, headBranch), signal);
  }

  openPullEffect(input: OpenPullRequestInput): Effect.Effect<OpenedPull, Error> {
    const path = `/repos/${this.repo}/pulls`;
    const listPath = `/repos/${this.repo}/pulls?state=open&head=${encodeURIComponent(input.owner)}:${encodeURIComponent(input.headBranch)}`;
    return Effect.gen({ self: this }, function* () {
      const created = yield* this.requestEffect<"422" | OpenedPull>("POST", path, (res) => {
        if (res.status === 422) return Effect.succeed("422" as const);
        if (res.status < 200 || res.status >= 300) return Effect.fail(new Error(`github: POST ${path} -> ${res.status}`));
        return HttpClientResponse.schemaBodyJson(PullCreatedSchema)(res).pipe(
          Effect.map((r) => ({ number: r.number, url: r.html_url, headSha: r.head.sha, state: r.state })),
          Effect.mapError(() => new Error("github: malformed pull response")),
        );
      }, {
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        maintainer_can_modify: false,
      });
      if (created !== "422") return created;
      // Idempotent retry: check whether an open PR already exists for `${owner}:${headBranch}`.
      const existing = yield* this.requestEffect("GET", listPath, (res) => {
        if (res.status < 200 || res.status >= 300) return Effect.fail(new Error(`github: GET ${path} -> ${res.status}`));
        return HttpClientResponse.schemaBodyJson(OpenPullListSchema)(res).pipe(
          Effect.mapError(() => new Error("github: malformed open-pulls response")),
        );
      });
      const match = existing[0];
      if (match) {
        return { number: match.number, url: match.html_url, headSha: match.head.sha, state: match.state, alreadyExisted: true };
      }
      return yield* Effect.fail(new PullValidationError("github rejected pull request creation (422)"));
    });
  }

  openPull(input: OpenPullRequestInput, signal?: AbortSignal): Promise<OpenedPull> {
    return runPullOpenerEffect(this.openPullEffect(input), signal);
  }

  getPullEffect(pr: number): Effect.Effect<LivePull | null, Error> {
    const path = `/repos/${this.repo}/pulls/${pr}`;
    return this.requestEffect("GET", path, (res) => {
      if (res.status === 404) return Effect.succeed(null);
      if (res.status < 200 || res.status >= 300) return Effect.fail(new Error(`github: GET ${path} -> ${res.status}`));
      return HttpClientResponse.schemaBodyJson(PullDetailSchema)(res).pipe(
        Effect.map((r) => ({
          number: r.number,
          url: r.html_url,
          state: r.state,
          title: r.title,
          body: r.body ?? "",
          headBranch: r.head.ref,
          headSha: r.head.sha,
          headRepoFork: r.head.repo?.fork === true,
          headOwnerId: r.head.repo?.owner?.id ?? null,
          headOwnerLogin: r.head.repo?.owner?.login ?? null,
          baseRepoFullName: r.base.repo.full_name,
        })),
        Effect.mapError(() => new Error("github: malformed pull detail")),
      );
    });
  }

  getPull(pr: number, signal?: AbortSignal): Promise<LivePull | null> {
    return runPullOpenerEffect(this.getPullEffect(pr), signal);
  }

  updatePullEffect(pr: number, patch: UpdatePullRequestPatch): Effect.Effect<UpdatedPull, Error> {
    const path = `/repos/${this.repo}/pulls/${pr}`;
    return this.requestEffect("PATCH", path, (res) => {
      if (res.status === 422) return Effect.fail(new PullValidationError("github rejected pull request update (422)"));
      if (res.status < 200 || res.status >= 300) return Effect.fail(new Error(`github: PATCH ${path} -> ${res.status}`));
      return HttpClientResponse.schemaBodyJson(PullCreatedSchema)(res).pipe(
        Effect.map((r) => ({
          number: r.number,
          url: r.html_url,
          state: r.state,
          title: r.title ?? patch.title ?? "",
          headSha: r.head.sha,
          headBranch: r.head.ref ?? "",
        })),
        Effect.mapError(() => new Error("github: malformed pull update response")),
      );
    }, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
      ...(patch.state !== undefined ? { state: patch.state } : {}),
    });
  }

  updatePull(pr: number, patch: UpdatePullRequestPatch, signal?: AbortSignal): Promise<UpdatedPull> {
    return runPullOpenerEffect(this.updatePullEffect(pr, patch), signal);
  }
}

/** On unless PULL_OPENER=0; needs BROKER_PULLS_FUNCTION_NAME. */
export function pullOpenerEnabled(env: Record<string, string | undefined>): string | null {
  if (env.PULL_OPENER === "0") return null;
  return env.BROKER_PULLS_FUNCTION_NAME?.trim() || null;
}

// ---- contributor validation & anti-encroachment guards -----------------------------------------------------

const CONTRIBUTOR_BRANCH_KINDS = new Set<BranchKind>(["deliverable", "finding", "review", "withdrawal", "amendment", "proposal"]);
const LEASED_BRANCH_KINDS = new Set<BranchKind>(["deliverable", "finding", "review"]);
const OPEN_PULL_KEYS = new Set([
  "branch", "title", "body", "head_sha", "lease", "claim", "evidence", "targets", "finding_id", "closing",
  "agent", "guardrail_encountered", "guardrail_note",
]);
const UPDATE_PULL_KEYS = new Set(["title", "body", "state"]);

function normalizeLeaseId(raw: string): string {
  const m = /^(?:LSE-)?(\d+)$/.exec(raw.trim());
  if (!m) throw new ApiError("invalid-input", `lease: invalid lease ID ${raw.slice(0, 40)}`);
  return `LSE-${(m[1] ?? "").padStart(6, "0")}`;
}

export interface ParsedOpenPullInput {
  ownerPrefix: string | null;
  headBranch: string;
  parsedBranch: NonNullable<ReturnType<typeof parseBranch>>;
  title: string;
  prBody: string;
  headSha?: string;
  leaseId: string | null;
  claim: string;
  evidence: string;
  targets: string[];
  findingId?: string;
  closing?: boolean;
  agent?: unknown;
  guardrailEncountered?: boolean;
  guardrailNote?: string;
}

export function validateOpenPullInput(body: Record<string, unknown>, routeLeaseId?: string): ParsedOpenPullInput {
  for (const k of Object.keys(body)) {
    if (!OPEN_PULL_KEYS.has(k)) throw new ApiError("invalid-input", `unknown field: ${k}`);
  }
  if (typeof body.branch !== "string" || !body.branch.trim() || body.branch.length > 250) {
    throw new ApiError("invalid-input", "branch: required non-empty string (<=250 chars)");
  }
  const rawBranch = body.branch.trim();
  const colon = rawBranch.indexOf(":");
  let ownerPrefix: string | null = null;
  let headBranch = rawBranch;
  if (colon >= 0) {
    ownerPrefix = rawBranch.slice(0, colon);
    headBranch = rawBranch.slice(colon + 1);
    if (!ownerPrefix || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(ownerPrefix) || !headBranch || headBranch.includes(":")) {
      throw new ApiError("invalid-input", "branch: expected '<branch>' or '<login>:<branch>'");
    }
  }
  if (headBranch.startsWith("m/") || headBranch.startsWith("orchestrator/")) {
    throw new ApiError("not-eligible", "branch-kind-not-allowed: maintainer and orchestrator branches cannot be opened through the contributor API");
  }
  const parsedBranch = parseBranch(headBranch);
  if (!parsedBranch) {
    throw new ApiError("invalid-input", "branch: matches no row of the naming table");
  }
  if (!CONTRIBUTOR_BRANCH_KINDS.has(parsedBranch.kind)) {
    throw new ApiError("not-eligible", "branch-kind-not-allowed: maintainer and orchestrator branches cannot be opened through the contributor API");
  }
  if (typeof body.title !== "string" || !body.title.trim() || [...body.title].length > 300) {
    throw new ApiError("invalid-input", "title: required string of 1-300 characters");
  }
  if (typeof body.body !== "string" || !body.body.trim() || Buffer.byteLength(body.body, "utf8") > 64_000) {
    throw new ApiError("invalid-input", "body: required string of at most 64000 bytes");
  }
  let headSha: string | undefined;
  if (body.head_sha !== undefined && body.head_sha !== null && body.head_sha !== "") {
    if (typeof body.head_sha !== "string" || !/^[0-9a-f]{40}$/.test(body.head_sha)) {
      throw new ApiError("invalid-input", "head_sha: 40-character lowercase hex commit SHA");
    }
    headSha = body.head_sha;
  }
  const leaseCandidates: string[] = [];
  if (routeLeaseId !== undefined) leaseCandidates.push(normalizeLeaseId(routeLeaseId));
  if (body.lease !== undefined && body.lease !== null && body.lease !== "") {
    if (typeof body.lease !== "string") throw new ApiError("invalid-input", "lease: must be a string");
    leaseCandidates.push(normalizeLeaseId(body.lease));
  }
  if (parsedBranch.lease) leaseCandidates.push(parsedBranch.lease);
  const form = parsePrForm(body.body);
  if (form.lease && (LEASED_BRANCH_KINDS.has(parsedBranch.kind) || leaseCandidates.length > 0)) {
    leaseCandidates.push(normalizeLeaseId(form.lease));
  }
  const uniqueLeases = [...new Set(leaseCandidates)];
  if (uniqueLeases.length > 1) {
    throw new ApiError("invalid-input", `lease-mismatch: ${uniqueLeases.join(" vs ")}`);
  }
  const leaseId = uniqueLeases[0] ?? null;
  if (LEASED_BRANCH_KINDS.has(parsedBranch.kind) && !leaseId) {
    throw new ApiError("invalid-input", `lease: required for ${parsedBranch.kind} branch`);
  }

  let findingId: string | undefined;
  if (body.finding_id !== undefined && body.finding_id !== null && body.finding_id !== "") {
    if (typeof body.finding_id !== "string" || !/^FND-\d{6,}$/.test(body.finding_id)) {
      throw new ApiError("invalid-input", "finding_id: expected FND-<digits>");
    }
    findingId = body.finding_id;
  }
  if (parsedBranch.finding && findingId && parsedBranch.finding !== findingId) {
    throw new ApiError("invalid-input", `finding_id-mismatch: branch names ${parsedBranch.finding}, body names ${findingId}`);
  }
  findingId = parsedBranch.finding ?? findingId;

  const claim = body.claim === undefined ? "" : typeof body.claim === "string" && body.claim.length <= 5000 ? body.claim : (() => {
    throw new ApiError("invalid-input", "claim: string of at most 5000 characters");
  })();
  const evidence = body.evidence === undefined ? "" : typeof body.evidence === "string" && body.evidence.length <= 10_000 ? body.evidence : (() => {
    throw new ApiError("invalid-input", "evidence: string of at most 10000 characters");
  })();
  if (body.targets !== undefined && (!isStringArray(body.targets) || body.targets.length > 40 || body.targets.some((t) => t.length > 120))) {
    throw new ApiError("invalid-input", "targets: array of up to 40 target IDs");
  }
  if (body.closing !== undefined && typeof body.closing !== "boolean") {
    throw new ApiError("invalid-input", "closing: boolean");
  }
  if (body.agent !== undefined) {
    if (!body.agent || typeof body.agent !== "object" || Array.isArray(body.agent)) {
      throw new ApiError("invalid-input", "agent: must be an object");
    }
    const raw = body.agent as Record<string, unknown>;
    const coreKeys = ["tool", "model", "autonomy", "operator_reviewed", "protocol_version", "subagents"];
    if (coreKeys.some((k) => raw[k] !== undefined)) {
      parseAgent(raw);
    } else {
      for (const k of Object.keys(raw)) {
        if (k !== "guardrail_encountered" && k !== "guardrail_note") {
          throw new ApiError("invalid-input", `agent.${k}: unknown field`);
        }
      }
      if (raw.guardrail_encountered !== undefined && typeof raw.guardrail_encountered !== "boolean" && raw.guardrail_encountered !== "yes" && raw.guardrail_encountered !== "no") {
        throw new ApiError("invalid-input", "agent.guardrail_encountered: boolean");
      }
      if (raw.guardrail_note !== undefined && raw.guardrail_note !== null && (typeof raw.guardrail_note !== "string" || !raw.guardrail_note.trim() || [...raw.guardrail_note.trim()].length > 500)) {
        throw new ApiError("invalid-input", "agent.guardrail_note: non-empty string of at most 500 characters");
      }
      if ((raw.guardrail_encountered === true || raw.guardrail_encountered === "yes") && (typeof raw.guardrail_note !== "string" || !raw.guardrail_note.trim())) {
        throw new ApiError("invalid-input", "agent.guardrail_note: required when guardrail_encountered is true");
      }
    }
  }
  const topEncountered = body.guardrail_encountered === "yes" ? true : body.guardrail_encountered === "no" ? false : body.guardrail_encountered;
  if (topEncountered !== undefined && typeof topEncountered !== "boolean") {
    throw new ApiError("invalid-input", "guardrail_encountered: boolean");
  }
  if (body.guardrail_note !== undefined && body.guardrail_note !== null && (typeof body.guardrail_note !== "string" || !body.guardrail_note.trim() || [...body.guardrail_note.trim()].length > 500)) {
    throw new ApiError("invalid-input", "guardrail_note: non-empty string of at most 500 characters");
  }
  if (topEncountered === true && (typeof body.guardrail_note !== "string" || !body.guardrail_note.trim())) {
    throw new ApiError("invalid-input", "guardrail_note: required when guardrail_encountered is true");
  }

  return {
    ownerPrefix,
    headBranch,
    parsedBranch,
    title: body.title.trim(),
    prBody: body.body,
    ...(headSha ? { headSha } : {}),
    leaseId,
    claim,
    evidence,
    targets: (body.targets as string[] | undefined) ?? [],
    ...(findingId ? { findingId } : {}),
    ...(typeof body.closing === "boolean" ? { closing: body.closing } : {}),
    ...(body.agent !== undefined ? { agent: body.agent } : {}),
    ...(typeof topEncountered === "boolean" ? { guardrailEncountered: topEncountered } : {}),
    ...(typeof body.guardrail_note === "string" ? { guardrailNote: body.guardrail_note.trim() } : {}),
  };
}

export function validateUpdatePullInput(body: Record<string, unknown>, allowedKeys: ReadonlySet<string> = UPDATE_PULL_KEYS): { title?: string; body?: string; state?: "closed" } {
  for (const k of Object.keys(body)) {
    if (!allowedKeys.has(k)) throw new ApiError("invalid-input", `unknown field: ${k}`);
  }
  const patch: { title?: string; body?: string; state?: "closed" } = {};
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim() || [...body.title].length > 300) {
      throw new ApiError("invalid-input", "title: non-empty string of at most 300 characters");
    }
    patch.title = body.title.trim();
  }
  if (body.body !== undefined) {
    if (typeof body.body !== "string" || !body.body.trim() || Buffer.byteLength(body.body, "utf8") > 64_000) {
      throw new ApiError("invalid-input", "body: non-empty string of at most 64000 bytes");
    }
    patch.body = body.body;
  }
  if (body.state !== undefined) {
    if (body.state !== "closed") {
      throw new ApiError("invalid-input", 'state: only "closed" is accepted');
    }
    patch.state = "closed";
  }
  if (patch.title === undefined && patch.body === undefined && patch.state === undefined) {
    throw new ApiError("invalid-input", "at least one of title, body, state is required");
  }
  return patch;
}

function checkContributorAccess(ctx: Ctx, person: number) {
  const p = requirePerson(ctx, person);
  if (p.suspended_reason) throw new ApiError("not-eligible", "suspended");
  if (ctx.policy.leases.refuse_org_admin_claims === true && orgAdminEntry(ctx, p)) {
    throw new ApiError("not-eligible", ORG_ADMIN_REFUSAL);
  }
  if (mode(ctx) === "paused") throw new ApiError("paused", "global-pause");
  if ((TIER_RANK[effectiveTier(ctx, p)] ?? 0) < 1 && !isConflicted(ctx, p)) throw new ApiError("not-eligible", "tier");
  return p;
}

function requireOpener(ctx: Ctx): PullOpener {
  if (ctx.pullOpener) return ctx.pullOpener;
  const why = ctx.pullOpenerAbsence === "disabled" ? "pull-opener-disabled" : "pull-opener-unconfigured";
  throw new ApiError("unavailable", why);
}

function mapProviderError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof PullValidationError) return new ApiError("invalid-input", err.message);
  return new ApiError("unavailable", "pull-opener-unavailable");
}

/** Runs a PullOpener step directly in the current Effect fiber when a native Effect method exists, otherwise adapts the Promise method. */
function runOpenerStep<A>(
  effectStep: Effect.Effect<A, Error> | undefined,
  promiseStep: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, ApiError> {
  return effectStep !== undefined
    ? effectStep.pipe(Effect.mapError(mapProviderError))
    : Effect.tryPromise({ try: (signal) => promiseStep(signal), catch: mapProviderError });
}

function repoParts(contentRepo: string): { repoName: string; baseBranch: string } {
  const parts = contentRepo.split("/");
  return { repoName: parts[1] ?? "shrincs.review", baseBranch: "main" };
}

export const openContributorPullEffect = Effect.fn("PullOpener.open")(function* (
  ctx: Ctx,
  person: number,
  body: Record<string, unknown>,
  requestId: string,
  routeLeaseId?: string,
) {
  const input = yield* Effect.try({ try: () => validateOpenPullInput(body, routeLeaseId), catch: mapProviderError });
  const { p, lease, opener } = yield* Effect.try({
    try: () => {
      const p = checkContributorAccess(ctx, person);
      if (input.ownerPrefix && input.ownerPrefix.toLowerCase() !== p.login.toLowerCase()) {
        throw new ApiError("not-eligible", `branch-owner-mismatch: branch prefix ${input.ownerPrefix} does not match ${p.login}`);
      }
      const lim = limits(ctx, p);
      const openCount = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM prs WHERE author = ? AND state = 'open'", p.id)?.n ?? 0;
      if (openCount >= lim.open_prs) {
        throw new ApiError("limit-reached", "open-prs");
      }
      let lease: LeaseRow | null = null;
      if (input.leaseId) {
        settleLease(ctx, input.leaseId);
        const l = leaseRow(ctx, input.leaseId);
        if (!l) throw notFound("lease");
        if (l.holder !== p.id) throw new ApiError("not-eligible", "not-lease-holder");
        const now = ctx.now();
        const linkable = l.state === "active" || l.state === "fulfilled"
          || ((l.state === "expired" || (l.state === "released" && l.release_reason === "submitted")) && inGrace(ctx, l, now));
        if (!linkable) throw new ApiError("invalid-input", `lease-${l.state}-outside-grace`, undefined, 409);
        if (input.parsedBranch.task && l.task !== input.parsedBranch.task) {
          throw new ApiError("invalid-input", `branch task ${input.parsedBranch.task} does not match lease task ${l.task}`);
        }
        if (input.findingId && !get(ctx.db, "SELECT 1 AS x FROM lease_ids WHERE id = ? AND lease = ?", input.findingId, l.id)) {
          throw new ApiError("invalid-input", "finding-id-not-reserved-under-lease");
        }
        if (input.parsedBranch.review && !get(ctx.db, "SELECT 1 AS x FROM lease_ids WHERE id = ? AND lease = ?", input.parsedBranch.review, l.id)) {
          throw new ApiError("invalid-input", "review-id-not-reserved-under-lease");
        }
        lease = l;
      }
      return { p, lease, opener: requireOpener(ctx) };
    },
    catch: mapProviderError,
  });

  const { repoName, baseBranch } = repoParts(ctx.config.contentRepo);

  const opened = yield* Effect.gen(function* () {
    if (!(yield* runOpenerStep(opener.hasPullsWriteEffect?.(), (s) => opener.hasPullsWrite(s)))) {
      return yield* Effect.fail(new ApiError("unavailable", "github-app-lacks-pulls-write"));
    }
    const fork = yield* runOpenerStep(opener.getForkEffect?.(p.login, repoName), (s) => opener.getFork(p.login, repoName, s));
    if (!fork) {
      return yield* Effect.fail(new ApiError("invalid-input", `fork-not-found: ${p.login}/${repoName}`, undefined, 404));
    }
    if (!fork.fork) {
      return yield* Effect.fail(new ApiError("not-eligible", "repo-is-not-a-fork"));
    }
    if (fork.ownerId !== p.id) {
      return yield* Effect.fail(new ApiError("not-eligible", "fork-owner-mismatch"));
    }
    if (fork.parentFullName && fork.parentFullName.toLowerCase() !== ctx.config.contentRepo.toLowerCase()) {
      return yield* Effect.fail(new ApiError("not-eligible", "fork-parent-mismatch"));
    }

    const cmp = yield* runOpenerStep(
      opener.compareBranchEffect?.(baseBranch, p.login, input.headBranch),
      (s) => opener.compareBranch(baseBranch, p.login, input.headBranch, s),
    );
    if (!cmp) {
      return yield* Effect.fail(new ApiError("invalid-input", `branch-not-found: ${p.login}:${input.headBranch}`, undefined, 404));
    }
    if (cmp.status !== "ahead" && cmp.status !== "diverged") {
      return yield* Effect.fail(new ApiError("invalid-input", `branch-not-ahead: ${cmp.status}`));
    }
    if (cmp.aheadBy !== 1 || cmp.commits.length !== 1) {
      return yield* Effect.fail(new ApiError("invalid-input", `single-commit-required: ahead_by=${cmp.aheadBy}, commits=${cmp.commits.length} (REQ-541)`));
    }
    const commitSha = cmp.commits[0]!.sha;
    if (input.headSha && commitSha !== input.headSha) {
      return yield* Effect.fail(new ApiError("invalid-input", `head-sha-mismatch: branch is at ${commitSha}, expected ${input.headSha}`, undefined, 409));
    }
    if (cmp.files.length === 0) {
      return yield* Effect.fail(new ApiError("invalid-input", "empty-diff: branch changes no files"));
    }
    if (cmp.files.length >= 300) {
      return yield* Effect.fail(new ApiError("not-eligible", "platform-paths-not-allowed"));
    }
    for (const f of cmp.files) {
      if (isPlatformPath(f.filename, ctx.policy) || (f.previous_filename ? isPlatformPath(f.previous_filename, ctx.policy) : false)) {
        return yield* Effect.fail(new ApiError("not-eligible", "platform-paths-not-allowed"));
      }
    }

    const pullInput: OpenPullRequestInput = {
      title: input.title,
      body: input.prBody,
      head: `${p.login}:${input.headBranch}`,
      base: baseBranch,
      owner: p.login,
      headBranch: input.headBranch,
    };
    const pr = yield* runOpenerStep(opener.openPullEffect?.(pullInput), (s) => opener.openPull(pullInput, s));
    return { pr, commitSha };
  }).pipe(
    Effect.timeoutOrElse({
      duration: PULL_OPENER_BUDGET_MS,
      orElse: () => Effect.fail(new ApiError("unavailable", "pull-opener-unavailable")),
    }),
  );

  return yield* Effect.try({
    try: () => tx(ctx.db, () => {
      const now = iso(ctx.now());
      const headSha = opened.pr.headSha || opened.commitSha;
      const fullBranch = `${p.login}:${input.headBranch}`;
      run(
        ctx.db,
        `INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (?, ?, 'open', ?, ?)
         ON CONFLICT(pr) DO UPDATE SET
           state = CASE WHEN prs.state = 'merged' THEN 'merged' ELSE 'open' END,
           lease = COALESCE(excluded.lease, prs.lease),
           updated_at = excluded.updated_at`,
        opened.pr.number, p.id, lease ? lease.id : null, now,
      );
      let linked: Record<string, unknown> | null = null;
      if (lease && LEASED_BRANCH_KINDS.has(input.parsedBranch.kind)) {
        const fresh = leaseRow(ctx, lease.id);
        if (fresh) {
          linked = linkSubmission(ctx, `u${p.id}`, fresh, {
            pr: opened.pr.number,
            pr_url: opened.pr.url,
            claim: input.claim,
            evidence: input.evidence,
            targets: input.targets,
            ...(input.findingId ? { finding_id: input.findingId } : {}),
            ...(input.closing !== undefined ? { closing: input.closing } : {}),
            ...(input.agent !== undefined ? { agent: input.agent } : {}),
            ...(input.guardrailEncountered !== undefined ? { guardrail_encountered: input.guardrailEncountered } : {}),
            ...(input.guardrailNote !== undefined ? { guardrail_note: input.guardrailNote } : {}),
          }, requestId);
        }
      }
      appendAudit(ctx.db, {
        at: now,
        actor: `u${p.id}`,
        op: "pr.opened.api",
        object: `PR#${opened.pr.number}`,
        new_state: "open",
        request_id: requestId,
        data: {
          pr: opened.pr.number,
          url: opened.pr.url,
          branch: fullBranch,
          head_sha: headSha,
          lease: lease?.id ?? null,
          lease_linked: linked !== null,
          ...(opened.pr.alreadyExisted ? { already_existed: true } : {}),
        },
      });
      return {
        pr: opened.pr.number,
        url: opened.pr.url,
        head_sha: headSha,
        branch: fullBranch,
        lease_linked: linked !== null,
        ...(linked ? { submission: linked } : {}),
      };
    }),
    catch: mapProviderError,
  });
});

export const updateContributorPullEffect = Effect.fn("PullOpener.update")(function* (
  ctx: Ctx,
  person: number,
  pr: number,
  body: Record<string, unknown>,
  requestId: string,
  allowedKeys?: ReadonlySet<string>,
) {
  if (!Number.isInteger(pr) || pr < 1) {
    return yield* Effect.fail(new ApiError("invalid-input", "pr: positive integer required"));
  }
  const patch = yield* Effect.try({ try: () => validateUpdatePullInput(body, allowedKeys), catch: mapProviderError });
  const { p, recorded, opener } = yield* Effect.try({
    try: () => {
      const p = checkContributorAccess(ctx, person);
      const recorded = get<{ author: number; state: string }>(ctx.db, "SELECT author, state FROM prs WHERE pr = ?", pr);
      if (recorded && recorded.author !== p.id) {
        throw new ApiError("not-eligible", "not-pull-author");
      }
      if (recorded && recorded.state !== "open") {
        throw new ApiError("invalid-input", `pull-${recorded.state}`, undefined, 409);
      }
      return { p, recorded, opener: requireOpener(ctx) };
    },
    catch: mapProviderError,
  });

  const { live, updated } = yield* Effect.gen(function* () {
    if (!(yield* runOpenerStep(opener.hasPullsWriteEffect?.(), (s) => opener.hasPullsWrite(s)))) {
      return yield* Effect.fail(new ApiError("unavailable", "github-app-lacks-pulls-write"));
    }
    const live = yield* runOpenerStep(opener.getPullEffect?.(pr), (s) => opener.getPull(pr, s));
    if (!live) {
      return yield* Effect.fail(notFound(`PR#${pr}`));
    }
    if (live.baseRepoFullName.toLowerCase() !== ctx.config.contentRepo.toLowerCase()) {
      return yield* Effect.fail(new ApiError("not-eligible", "base-repo-mismatch"));
    }
    if (!live.headRepoFork || live.headOwnerId !== p.id) {
      return yield* Effect.fail(new ApiError("not-eligible", "not-fork-pull-author"));
    }
    const parsed = parseBranch(live.headBranch);
    if (
      live.headBranch.startsWith("m/")
      || live.headBranch.startsWith("orchestrator/")
      || (parsed && (parsed.kind === "maintainer" || parsed.kind === "orchestrator"))
    ) {
      return yield* Effect.fail(new ApiError("not-eligible", "branch-kind-not-allowed"));
    }
    if (live.state !== "open") {
      return yield* Effect.fail(new ApiError("invalid-input", `pull-${live.state}`, undefined, 409));
    }
    const updated = yield* runOpenerStep(opener.updatePullEffect?.(pr, patch), (s) => opener.updatePull(pr, patch, s));
    return { live, updated };
  }).pipe(
    Effect.timeoutOrElse({
      duration: PULL_OPENER_BUDGET_MS,
      orElse: () => Effect.fail(new ApiError("unavailable", "pull-opener-unavailable")),
    }),
  );

  return yield* Effect.try({
    try: () => tx(ctx.db, () => {
      const now = iso(ctx.now());
      const nextState = patch.state === "closed" ? "closed" : (updated.state || "open");
      if (recorded) {
        if (nextState === "closed") {
          run(ctx.db, "UPDATE prs SET state = 'closed', failing_since = NULL, updated_at = ? WHERE pr = ?", now, pr);
        } else {
          run(ctx.db, "UPDATE prs SET updated_at = ? WHERE pr = ?", now, pr);
        }
      } else {
        run(ctx.db, "INSERT INTO prs (pr, author, state, updated_at) VALUES (?, ?, ?, ?)", pr, p.id, nextState, now);
      }
      appendAudit(ctx.db, {
        at: now,
        actor: `u${p.id}`,
        op: "pr.updated.api",
        object: `PR#${pr}`,
        prior_state: "open",
        new_state: nextState,
        request_id: requestId,
        data: {
          pr,
          url: updated.url || live.url,
          fields: Object.keys(patch),
          state: nextState,
        },
      });
      return {
        pr,
        url: updated.url || live.url,
        state: nextState,
        head_sha: updated.headSha || live.headSha,
        branch: `${p.login}:${updated.headBranch || live.headBranch}`,
      };
    }),
    catch: mapProviderError,
  });
});

/** Unauthenticated dry-run preview for MCP `open_pr` when called without a bearer token. */
export function previewOpenPull(ctx: Ctx, body: Record<string, unknown>) {
  const input = validateOpenPullInput(body);
  return {
    opened: false,
    dry_run: true,
    reason: "not-signed-in: pull requests are never opened anonymously; sign in and call open_pr with Authorization: Bearer <access token>",
    repo: ctx.config.contentRepo,
    base: "main",
    branch: input.ownerPrefix ? `${input.ownerPrefix}:${input.headBranch}` : input.headBranch,
    branch_kind: input.parsedBranch.kind,
    title: input.title,
    lease: input.leaseId,
  };
}

/** Unauthenticated dry-run preview for MCP `update_pr` when called without a bearer token. */
export function previewUpdatePull(ctx: Ctx, body: Record<string, unknown>) {
  const pr = body.pr;
  if (typeof pr !== "number" || !Number.isInteger(pr) || pr < 1) {
    throw new ApiError("invalid-input", "pr: positive integer required");
  }
  const patch = validateUpdatePullInput(body, new Set(["pr", "title", "body", "state"]));
  return {
    updated: false,
    dry_run: true,
    reason: "not-signed-in: pull requests are never updated anonymously; sign in and call update_pr with Authorization: Bearer <access token>",
    repo: ctx.config.contentRepo,
    pr,
    fields: Object.keys(patch),
  };
}
