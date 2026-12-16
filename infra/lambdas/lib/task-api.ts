// Task API client for the `/internal/*` routes (01 §6.1, ADR 0007/4002, ADR 5022).
// Every internal call is signed with `signInternalNow` from checker/src/internal-hmac.ts (the one implementation).
// The HMAC key comes from a secret getter (Secrets Manager `INTERNAL_HMAC_SECRET_ARN` in production).
// Retries: only for calls that are idempotent on the server. Mutating routes deduplicate on the delivery ID, so a
// retry re-sends the SAME signed request (same timestamp + delivery); a 409 `duplicate-delivery` on a retry means the
// earlier attempt was applied.
import { randomUUID } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type {
  ApproverInvolvementRequest,
  ApproverInvolvementResult,
  HeldIdsResult,
  LeaseVerifyResult,
  OrchestratorCredentialResponse,
  QuotaRequest,
  QuotaResult,
  ReassignableLeaseInfo,
  ReassignablePage,
} from "../../../checker/src/internal-dto.ts";
import { signInternalNow } from "../../../checker/src/internal-hmac.ts";
import { httpAttempt, HttpAttemptTimeout, HttpPortFailure, retryDelay, runHttpClient } from "./http-attempt.ts";
import type { FetchLike, Sleep } from "./ports.ts";

export class TaskApiError extends Error {
  readonly _tag = "Lambda.TaskApiError";
  constructor(
    readonly status: number,
    readonly path: string,
    readonly error: string,
    readonly reason: string,
  ) {
    super(`task-api ${path} -> ${status} ${error}${reason ? ` (${reason})` : ""}`);
    this.name = "TaskApiError";
  }
}

export type TaskApiClientError = TaskApiError | HttpPortFailure;

export interface TaskApiResponse<T> {
  status: number;
  data: T;
  duplicate: boolean;
}

export interface TaskApiClientOptions {
  /** https origin of the Task API (through CloudFront). */
  base: string;
  /** HMAC key (cached by the SecretStore). */
  secret: () => Promise<string>;
  fetch?: FetchLike;
  sleep?: Sleep;
  timeoutMs?: number;
  retries?: number;
  now?: () => Date;
  /**
   * Shared absolute epoch-millisecond deadline for every call made by this client (a gate evaluation's Task API
   * lookup budget). Calls started at or after it fail immediately, and an in-flight attempt is bounded to the
   * remaining time so lookups return wait reasons well before the Lambda timeout instead of timing out the invocation.
   */
  deadline?: () => number;
  /** Synchronous, terminal signed event timeout only. Elapsed time includes retries but excludes signing. */
  onPostEventTimeout?: (event: {
    phase: "waiting_headers" | "reading_body";
    retryCount: number;
    timeoutMs: number;
    elapsedMs: number;
  }) => void;
}

const RETRY_BASE_DELAY_MS = 250;
const REPLAYABLE_POST_PATHS = new Set([
  "/internal/events",
  "/internal/quotas/consume",
  "/internal/approvals/involvement",
]);

function isRetryableTaskApiError(error: TaskApiClientError): boolean {
  return error instanceof HttpPortFailure
    ? error.phase === "fetch" || error.phase === "body"
    : error.status >= 500 || error.status === 429;
}

// Empty and non-JSON responses both leave data absent, including on HTTP errors.
function parseTaskBody(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

export interface TaskCallOptions {
  body?: unknown;
  query?: Record<string, string | number | undefined>;
  idempotent: boolean;
  delivery?: string;
  signed?: boolean;
}

export class TaskApiClient {
  private readonly base: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly retries: number;

  constructor(private readonly o: TaskApiClientOptions) {
    this.base = o.base.replace(/\/+$/, "");
    this.fetchFn = o.fetch ?? ((u, i) => fetch(u, i));
    this.timeoutMs = o.timeoutMs ?? 8000;
    this.retries = o.retries ?? 2;
  }

  /** Absolute epoch-millisecond lookup deadline shared by this client, or undefined when it has none. */
  deadlineAt(): number | undefined {
    return this.o.deadline?.();
  }

  // Each execution owns its delivery and attempt count. Only the send is retried, never signing.
  private readonly runCall = Effect.fn("TaskApiClient.call")(function* (
    self: TaskApiClient,
    method: "GET" | "POST",
    path: string,
    o: TaskCallOptions,
  ): Effect.fn.Return<TaskApiResponse<unknown>, TaskApiClientError> {
    const url = new URL(`${self.base}${path}`);
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const body = method === "GET" ? "" : JSON.stringify(o.body ?? {});
    const headers: Record<string, string> = { accept: "application/json", "user-agent": "shrincs-review-lambda" };
    if (method !== "GET") headers["content-type"] = "application/json";
    const signed = o.signed !== false;
    if (signed) {
      const secret = yield* Effect.tryPromise({
        try: () => self.o.secret(),
        catch: (cause) => new HttpPortFailure("token", cause),
      });
      const signingNow = self.o.now ? self.o.now() : new Date(yield* Clock.currentTimeMillis);
      Object.assign(
        headers,
        signInternalNow(secret, body, {
          now: signingNow,
          delivery: o.delivery ?? randomUUID(),
          req: { method, pathWithQuery: `${url.pathname}${url.search}` },
        }),
      );
    }

    const onTimeout = signed && method === "POST" && path === "/internal/events" ? self.o.onPostEventTimeout : undefined;
    const started = onTimeout ? yield* Clock.monotonicTimeNanos : 0n;
    let headersSeen = false;
    const sleep = self.o.sleep;
    let attempts = 0;
    let stopRetries = false;
    const attempt = Effect.gen(function* () {
      const i = attempts++;
      const deadline = self.o.deadline;
      const remaining = () => deadline === undefined ? undefined : deadline() - Date.now();
      if (i > 0) {
        const delayMs = RETRY_BASE_DELAY_MS * 2 ** (i - 1);
        const left = remaining();
        if (left !== undefined) {
          if (left <= 0) {
            stopRetries = true;
            return yield* Effect.fail(new HttpAttemptTimeout());
          }
          yield* retryDelay(Math.min(delayMs, left), sleep);
          const afterSleep = remaining();
          if (afterSleep !== undefined && afterSleep <= 0) {
            stopRetries = true;
            return yield* Effect.fail(new HttpAttemptTimeout());
          }
        } else {
          yield* retryDelay(delayMs, sleep);
        }
      }
      headersSeen = false;
      const now = yield* Clock.currentTimeMillis;
      const remainingMs = deadline === undefined ? undefined : deadline() - now;
      if (remainingMs !== undefined && remainingMs <= 0) {
        stopRetries = true;
        return yield* Effect.fail(new HttpAttemptTimeout());
      }
      const send = httpAttempt(self.fetchFn, url.toString(), {
        method, headers, body: method === "GET" ? undefined : body, redirect: "manual",
      }, remainingMs === undefined ? self.timeoutMs : Math.min(self.timeoutMs, remainingMs), onTimeout ? { onHeaders: () => { headersSeen = true; } } : undefined);
      const { res, text } = yield* send;
      const data = parseTaskBody(text);
      if (res.ok) return { status: res.status, data, duplicate: false };
      const err = (data ?? {}) as { error?: string; reason?: string };
      // Only a supplied delivery can have been applied before the first attempt.
      if (res.status === 409 && err.reason === "duplicate-delivery" && (i > 0 || o.delivery !== undefined)) {
        return { status: 409, data: undefined, duplicate: true };
      }
      return yield* Effect.fail(new TaskApiError(res.status, path, String(err.error ?? "http"), String(err.reason ?? "")));
    });

    const replayable = method === "GET" || (signed && REPLAYABLE_POST_PATHS.has(path));
    const request = !o.idempotent || !replayable || self.retries === 0
      ? attempt
      : Effect.retry(attempt, {
          times: self.retries,
          while: (error) => !stopRetries && isRetryableTaskApiError(error),
        });
    if (!onTimeout) return yield* request;
    return yield* Effect.tapError(request, (error) => {
      if (!(error instanceof HttpAttemptTimeout)) return Effect.void;
      return Effect.map(Clock.monotonicTimeNanos, (end) => {
        try {
          onTimeout({
            phase: headersSeen ? "reading_body" : "waiting_headers",
            retryCount: attempts - 1,
            timeoutMs: self.timeoutMs,
            elapsedMs: Number((end - started) / 1_000_000n),
          });
        } catch {
          // A broken diagnostic sink must not replace the original rejection.
        }
      });
    });
  });

  private readonly runPostEvent = Effect.fn("TaskApiClient.postEvent")(function* (
    self: TaskApiClient,
    ev: Record<string, unknown>,
    delivery?: string,
  ): Effect.fn.Return<{ duplicate: boolean; result?: unknown }, TaskApiClientError> {
    const r = yield* self.callEffect<{ result?: unknown }>("POST", "/internal/events", { body: ev, idempotent: true, delivery });
    return { duplicate: r.duplicate, result: r.data?.result };
  });

  private readonly runConsumeQuota = Effect.fn("TaskApiClient.consumeQuota")(function* (
    self: TaskApiClient,
    q: QuotaRequest,
  ): Effect.fn.Return<QuotaResult, TaskApiClientError> {
    const path = "/internal/quotas/consume";
    const delivery = `quota-${q.job_id}`.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 100);
    const result = yield* self.callEffect<QuotaResult>("POST", path, { body: q, idempotent: true, delivery });
    if (!result.duplicate) return result.data;
    // New delivery, same job: recover the stored decision exactly once.
    return (yield* self.callEffect<QuotaResult>("POST", path, { body: q, idempotent: false })).data;
  });

  private readonly runVerifyLease = Effect.fn("TaskApiClient.verifyLease")(function* (
    self: TaskApiClient,
    q: { lease: string; holder: number; finding?: string },
  ): Effect.fn.Return<LeaseVerifyResult, TaskApiClientError> {
    return (yield* self.callEffect<LeaseVerifyResult>("GET", "/internal/leases/verify", {
      query: { lease: q.lease, holder: q.holder, finding: q.finding },
      idempotent: true,
    })).data;
  });

  private readonly runHeldIds = Effect.fn("TaskApiClient.heldIds")(function* (
    self: TaskApiClient,
    holder: number,
  ): Effect.fn.Return<HeldIdsResult, TaskApiClientError> {
    return (yield* self.callEffect<HeldIdsResult>("GET", "/internal/ids/held", {
      query: { holder },
      idempotent: true,
    })).data;
  });

  private readonly runPeople = Effect.fn("TaskApiClient.people")(function* (
    self: TaskApiClient,
  ): Effect.fn.Return<{ people?: unknown[] }, TaskApiClientError> {
    return (yield* self.callEffect<{ people?: unknown[] }>("GET", "/internal/people", { idempotent: true })).data;
  });

  private readonly runDesignations = Effect.fn("TaskApiClient.designations")(function* (
    self: TaskApiClient,
  ): Effect.fn.Return<{ designations?: unknown[] }, TaskApiClientError> {
    return (yield* self.callEffect<{ designations?: unknown[] }>("GET", "/internal/designations", { idempotent: true })).data;
  });

  private readonly runLeasesWithGrace = Effect.fn("TaskApiClient.leasesWithGrace")(function* (
    self: TaskApiClient,
  ): Effect.fn.Return<{ leases: Record<string, unknown>[] }, TaskApiClientError> {
    return (yield* self.callEffect<{ leases: Record<string, unknown>[] }>("GET", "/api/v1/leases", {
      query: { include_grace: 1 },
      idempotent: true,
    })).data;
  });

  private readonly runApproverInvolvement = Effect.fn("TaskApiClient.approverInvolvement")(function* (
    self: TaskApiClient,
    q: ApproverInvolvementRequest,
  ): Effect.fn.Return<ApproverInvolvementResult, TaskApiClientError> {
    return (yield* self.callEffect<ApproverInvolvementResult>("POST", "/internal/approvals/involvement", {
      body: q,
      idempotent: true,
    })).data;
  });

  private readonly runReassignableLeases = Effect.fn("TaskApiClient.reassignableLeases")(function* (
    self: TaskApiClient,
    query: { after?: string; limit?: number },
  ): Effect.fn.Return<ReassignablePage, TaskApiClientError> {
    return (yield* self.callEffect<ReassignablePage>("GET", "/internal/leases/reassignable", {
      query: { after: query.after, limit: query.limit },
      idempotent: true,
    })).data;
  });

  private readonly runAllReassignableLeases = Effect.fn("TaskApiClient.allReassignableLeases")(function* (
    self: TaskApiClient,
    o: { limit?: number; maxPages?: number },
  ): Effect.fn.Return<ReassignableLeaseInfo[], TaskApiClientError> {
    const out: ReassignableLeaseInfo[] = [];
    let after: string | undefined;
    for (let i = 0; i < (o.maxPages ?? 10); i++) {
      const page = yield* self.reassignableLeasesEffect({ after, limit: o.limit ?? 500 });
      out.push(...page.leases);
      if (!page.next_after) break;
      after = page.next_after;
    }
    return out;
  });

  private readonly runOrchestratorCredential = Effect.fn("TaskApiClient.orchestratorCredential")(function* (
    self: TaskApiClient,
    runId: string,
  ): Effect.fn.Return<OrchestratorCredentialResponse, TaskApiClientError> {
    return (yield* self.callEffect<OrchestratorCredentialResponse>("POST", "/internal/orchestrator/credential", {
      body: { run_id: runId },
      idempotent: false,
    })).data;
  });

  private readonly runPublicGet = Effect.fn("TaskApiClient.publicGet")(function* (
    self: TaskApiClient,
    path: string,
  ): Effect.fn.Return<unknown, TaskApiClientError | Error> {
    if (!path.startsWith("/api/v1/")) {
      return yield* Effect.fail(new Error("task-api: publicGet is for /api/v1/* only"));
    }
    return (yield* self.callEffect<unknown>("GET", path, { idempotent: true, signed: false })).data;
  });

  private readonly runHealthz = Effect.fn("TaskApiClient.healthz")(function* (
    self: TaskApiClient,
  ): Effect.fn.Return<boolean> {
    return yield* self.callEffect<{ ok?: unknown }>("GET", "/healthz", { idempotent: false, signed: false }).pipe(
      Effect.map((r) => r.status === 200 && r.data?.ok === true),
      Effect.catch(() => Effect.succeed(false)),
    );
  });

  /**
   * One signed call (Effect). `idempotent` enables retries on network errors, timeouts and 5xx/429.
   * `delivery` defaults to a fresh UUID and is reused across retries.
   */
  callEffect<T>(method: "GET" | "POST", path: string, o: TaskCallOptions): Effect.Effect<TaskApiResponse<T>, TaskApiClientError> {
    return this.runCall(this, method, path, o) as Effect.Effect<TaskApiResponse<T>, TaskApiClientError>;
  }

  /**
   * One signed call. `idempotent` enables retries on network errors, timeouts and 5xx/429.
   * `delivery` defaults to a fresh UUID and is reused across retries.
   */
  call<T>(method: "GET" | "POST", path: string, o: TaskCallOptions): Promise<TaskApiResponse<T>> {
    return runHttpClient(this.callEffect<T>(method, path, o));
  }

  /** POST /internal/events (Effect). Pass the upstream delivery ID (e.g. X-GitHub-Delivery) to make re-sends no-ops. */
  postEventEffect(ev: Record<string, unknown>, delivery?: string): Effect.Effect<{ duplicate: boolean; result?: unknown }, TaskApiClientError> {
    return this.runPostEvent(this, ev, delivery);
  }

  /** POST /internal/events. Pass the upstream delivery ID (e.g. X-GitHub-Delivery) to make re-sends no-ops. */
  postEvent(ev: Record<string, unknown>, delivery?: string): Promise<{ duplicate: boolean; result?: unknown }> {
    return runHttpClient(this.postEventEffect(ev, delivery));
  }

  /** POST /internal/quotas/consume (Effect; idempotent by job_id on the server). */
  consumeQuotaEffect(q: QuotaRequest): Effect.Effect<QuotaResult, TaskApiClientError> {
    return this.runConsumeQuota(this, q);
  }

  /** POST /internal/quotas/consume (idempotent by job_id on the server). */
  consumeQuota(q: QuotaRequest): Promise<QuotaResult> {
    return runHttpClient(this.consumeQuotaEffect(q));
  }

  /** GET /internal/leases/verify (Effect). */
  verifyLeaseEffect(q: { lease: string; holder: number; finding?: string }): Effect.Effect<LeaseVerifyResult, TaskApiClientError> {
    return this.runVerifyLease(this, q);
  }

  /** GET /internal/leases/verify. */
  verifyLease(q: { lease: string; holder: number; finding?: string }): Promise<LeaseVerifyResult> {
    return runHttpClient(this.verifyLeaseEffect(q));
  }

  /** GET /internal/ids/held (Effect). */
  heldIdsEffect(holder: number): Effect.Effect<HeldIdsResult, TaskApiClientError> {
    return this.runHeldIds(this, holder);
  }

  /** GET /internal/ids/held. */
  heldIds(holder: number): Promise<HeldIdsResult> {
    return runHttpClient(this.heldIdsEffect(holder));
  }

  /** GET /internal/people (Effect; HMAC-signed lightweight people list, avoiding the full /api/v1/snapshot payload). */
  peopleEffect<T = Record<string, unknown>>(): Effect.Effect<{ people?: T[] }, TaskApiClientError> {
    return this.runPeople(this) as Effect.Effect<{ people?: T[] }, TaskApiClientError>;
  }

  /** GET /internal/people (HMAC-signed lightweight people list, avoiding the full /api/v1/snapshot payload). */
  people<T = Record<string, unknown>>(): Promise<{ people?: T[] }> {
    return runHttpClient(this.peopleEffect<T>());
  }

  /** GET /internal/designations (Effect; HMAC-signed live auto-review designations). */
  designationsEffect<T = Record<string, unknown>>(): Effect.Effect<{ designations?: T[] }, TaskApiClientError> {
    return this.runDesignations(this) as Effect.Effect<{ designations?: T[] }, TaskApiClientError>;
  }

  /** GET /internal/designations (HMAC-signed live auto-review designations). */
  designations<T = Record<string, unknown>>(): Promise<{ designations?: T[] }> {
    return runHttpClient(this.designationsEffect<T>());
  }

  /** GET /api/v1/leases?include_grace=1 (Effect; HMAC-signed read: active leases plus those inside the grace period). */
  leasesWithGraceEffect(): Effect.Effect<{ leases: Record<string, unknown>[] }, TaskApiClientError> {
    return this.runLeasesWithGrace(this);
  }

  /** GET /api/v1/leases?include_grace=1 (HMAC-signed read: active leases plus those inside the grace period). */
  leasesWithGrace(): Promise<{ leases: Record<string, unknown>[] }> {
    return runHttpClient(this.leasesWithGraceEffect());
  }

  /**
   * POST /internal/approvals/involvement (Effect; ADR 5014): tier and REQ-813 involvement per approver. Read-only on
   * the server (no delivery dedupe), so it is retried.
   */
  approverInvolvementEffect(q: ApproverInvolvementRequest): Effect.Effect<ApproverInvolvementResult, TaskApiClientError> {
    return this.runApproverInvolvement(this, q);
  }

  /**
   * POST /internal/approvals/involvement (ADR 5014): tier and REQ-813 involvement per approver. Read-only on the
   * server (no delivery dedupe), so it is retried.
   */
  approverInvolvement(q: ApproverInvolvementRequest): Promise<ApproverInvolvementResult> {
    return runHttpClient(this.approverInvolvementEffect(q));
  }

  /** GET /internal/leases/reassignable (Effect; ADR 5014): one page of expired/released, not-yet-reassigned leases. */
  reassignableLeasesEffect(q: { after?: string; limit?: number } = {}): Effect.Effect<ReassignablePage, TaskApiClientError> {
    return this.runReassignableLeases(this, q);
  }

  /** GET /internal/leases/reassignable (ADR 5014): one page of expired/released, not-yet-reassigned leases. */
  reassignableLeases(q: { after?: string; limit?: number } = {}): Promise<ReassignablePage> {
    return runHttpClient(this.reassignableLeasesEffect(q));
  }

  /** All pages of reassignable leases (Effect), bounded by `maxPages` (default 10 × 500). */
  allReassignableLeasesEffect(o: { limit?: number; maxPages?: number } = {}): Effect.Effect<ReassignableLeaseInfo[], TaskApiClientError> {
    return this.runAllReassignableLeases(this, o);
  }

  /** All pages of reassignable leases, bounded by `maxPages` (default 10 × 500). */
  allReassignableLeases(o: { limit?: number; maxPages?: number } = {}): Promise<ReassignableLeaseInfo[]> {
    return runHttpClient(this.allReassignableLeasesEffect(o));
  }

  /** POST /internal/orchestrator/credential (Effect). Not retried: a lost response cannot be recovered. */
  orchestratorCredentialEffect(runId: string): Effect.Effect<OrchestratorCredentialResponse, TaskApiClientError> {
    return this.runOrchestratorCredential(this, runId);
  }

  /** POST /internal/orchestrator/credential. Not retried: a lost response cannot be recovered. */
  orchestratorCredential(runId: string): Promise<OrchestratorCredentialResponse> {
    return runHttpClient(this.orchestratorCredentialEffect(runId));
  }

  /** Public, unsigned read (Effect; e.g. `/api/v1/snapshot`). */
  publicGetEffect<T>(path: string): Effect.Effect<T, TaskApiClientError | Error> {
    return this.runPublicGet(this, path) as Effect.Effect<T, TaskApiClientError | Error>;
  }

  /** Public, unsigned read (e.g. `/api/v1/snapshot`). */
  publicGet<T>(path: string): Promise<T> {
    return runHttpClient(this.publicGetEffect<T>(path));
  }

  /** Unsigned liveness check (Effect; `GET /healthz`). Returns true only on HTTP 200 with `{ ok: true }`. */
  healthzEffect(): Effect.Effect<boolean> {
    return this.runHealthz(this);
  }

  /** Unsigned liveness check (`GET /healthz`). Returns true only on HTTP 200 with `{ ok: true }`. */
  healthz(): Promise<boolean> {
    return runHttpClient(this.healthzEffect());
  }
}
