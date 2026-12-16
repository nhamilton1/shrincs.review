// Ports for the reconciler. GitHub access goes only through `broker-reconciler` (BROKER_MODE=reconciler), which
// runs the App-JWT calls itself and returns results, never a JWT (03 §2.3 D item 3). Names follow the REST
// operations `GET /app/hook/deliveries`, `POST /app/hook/deliveries/{id}/attempts`, `GET /repos/{o}/{r}/issues`.
import type { NormalizedEvent } from "../webhook-ingest/core.ts";

export interface HookDelivery {
  /** Decimal digits exactly as GitHub sent them (int64; may exceed 2^53, so never a JS number). */
  id: string;
  guid: string; // X-GitHub-Delivery; redeliveries keep the guid
  delivered_at: string;
  redelivery: boolean;
  status_code: number; // 0 when GitHub got no response
  event: string;
  action: string | null;
}

export interface ReconcilerBrokerPort {
  /** GET /app/hook/deliveries?per_page=&cursor= (newest first). */
  listHookDeliveries(q: { remainingPages: number; cursor?: string }): Promise<{ deliveries: HookDelivery[]; next_cursor?: string; truncated?: boolean; pages?: number }>;
  /**
   * POST /app/hook/deliveries/{delivery_id}/attempts. Throws RedeliveryRefusedError when GitHub answered with an
   * error status; any other error means the broker itself could not be used.
   */
  redeliverHookDelivery(id: string): Promise<void>;
  /** GET /repos/{owner}/{repo}/issues?state=open&labels=hygiene:lease-unverified (PRs carry `pull_request`), run by broker-reconciler. */
  listIssues(q: { state: "open"; labels: string; per_page: number; page: number }): Promise<{ number: number; pull_request?: unknown }[]>;
}

/** GitHub refused one redelivery (`status` from the broker; undefined when GitHub gave none). */
export class RedeliveryRefusedError extends Error {
  override name = "RedeliveryRefusedError";
  constructor(
    readonly id: string,
    readonly status: number | undefined,
  ) {
    super(`redelivery of ${id} refused by GitHub (${status ?? "no status"})`);
  }
}

export interface ResyncFailureState {
  /** Consecutive failed hygiene dispatches for this PR since its last successful dispatch. */
  attempts: number;
  /** ISO time of the last failed dispatch; rotates a failed PR behind ones attempted earlier. */
  last_at: string;
  /** ISO time before which a backed-off PR is not dispatched again. */
  retry_at?: string;
}

export interface ReconcilerCheckpoint {
  version: 1;
  /** guid → ISO time we asked GitHub to redeliver it. */
  redelivered: Record<string, string>;
  /** PR number → ISO time we last triggered a hygiene resync (prevents starving later PRs). */
  resynced?: Record<string, string>;
  /** Resync label → next forward GitHub issues page to read, so pages beyond one run's budget are reached across runs. */
  resync_pages?: Record<string, number>;
  /** Resync label → pages with deferred work to re-list, kept separate so revisits never rewind forward scans. */
  resync_revisit_pages?: Record<string, number[]>;
  /** Resync label → kind of its last listed page, alternating forward scans and revisit pages fairly. */
  resync_last_kind?: Record<string, "forward" | "revisit">;
  /** Resync label to read first next run, rotating turns so a one-page shared budget serves both labels. */
  resync_next_label?: string;
  /** PR number → bounded retry state for failed hygiene dispatches, cleared on a successful dispatch. */
  resync_failures?: Record<string, ResyncFailureState>;
  last_run?: string;
  /** Start of the last successful delivery scan, independent of failed runs. */
  scanned_at?: string;
  backfill_cursor?: string;
  pending?: HookDelivery[];
  /** Successful retries can precede their original failures by several scan batches. */
  recovered?: Record<string, string>;
}

export interface ReconcilerDeps {
  config: {
    lookbackHours: number;
    maxRedeliveriesPerRun: number;
    maxPages: number;
    maxResyncPerRun: number;
    pageSize: number;
    /** Hard ceiling on issue-listing pages (matches broker clamp of 10). */
    maxIssuePages?: number;
    /** Minimum wait before resyncing the same lease-unverified PR again (default 30m). */
    resyncCooldownMs?: number;
  };
  broker: ReconcilerBrokerPort;
  /** S3 GetObject/PutObject of one JSON checkpoint (undefined when absent). */
  checkpoint: { getObject(): Promise<string | undefined>; putObject(body: string): Promise<void> };
  /** True when the Task API `/healthz` reports `{ ok: true }`. */
  taskApiReachable(): Promise<boolean>;
  /** Invoke `hygiene` asynchronously with a synthetic event so it re-verifies the lease and re-posts intake. */
  invokeHygiene(ev: NormalizedEvent): Promise<void>;
  now(): Date;
  /** Optional timer override for healthz retry backoff (defaults to real sleep). */
  sleep?(ms: number): Promise<void>;
  /** Lambda time remaining in milliseconds; absent in local runs. */
  remainingMs?: () => number;
  log(msg: string, data?: Record<string, unknown>): void;
  /** warn/error lines (default: `log`). */
  warn?(msg: string, data?: Record<string, unknown>): void;
  error?(msg: string, data?: Record<string, unknown>): void;
}
