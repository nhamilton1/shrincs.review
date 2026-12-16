// reconciler (03 §2.3 D step 2a; 01 REQ-564, REQ-732; T-09; ADR 5035). Every 15 minutes:
//   1. redeliver webhook deliveries that never got a 2xx inside the lookback window, each guid at most once
//      (checkpointed), bounded per run;
//   2. when the Task API is reachable again, re-run `hygiene` on open PRs labelled `hygiene:lease-unverified` or
//      `hygiene:author-unverified` so the lease/author is verified and the PR linked (REQ-564). At most
//      `maxResyncPerRun` attempts per run (including failed dispatches): the PRs never asked first, then the ones
//      asked longest ago, each at most once per cooldown. Forward scan and revisit page cursors alternate fairly so
//      later pages always get a turn; deferred work is re-listed for current open+held membership, and repeated
//      dispatch failures back off with bounded retries.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
// Failures (ADR 5061): a redelivery GitHub refuses for good (404/410/422: unknown or too old) is logged, counted and
// checkpointed; any other failure of one redelivery is logged + counted and retried next run, and a broken broker
// (invoke error) stops this run's redeliveries. The run always finishes (checkpoint, re-sync) and only then throws
// ReconcilerRunError if anything failed, so the `-errors` alarm still means "redelivery/re-sync is not working".
import { RedeliveryRefusedError, type HookDelivery, type ReconcilerCheckpoint, type ReconcilerDeps, type ResyncFailureState } from "./ports.ts";

export const UNVERIFIED_LABEL = "hygiene:lease-unverified";
export const AUTHOR_UNVERIFIED_LABEL = "hygiene:author-unverified";
/** Labels whose open PRs are re-evaluated when the Task API answers again. */
export const UNVERIFIED_LABELS: readonly string[] = [UNVERIFIED_LABEL, AUTHOR_UNVERIFIED_LABEL];
/** Maximum GitHub issues pages walked in a resync pass (matches broker's page clamp). */
export const MAX_ISSUE_PAGES = 10;
/** Default cooldown before re-triggering hygiene for the same lease-unverified PR. */
export const DEFAULT_RESYNC_COOLDOWN_MS = 30 * 60_000;
/** Failed dispatches for one PR before retrying backs off instead of holding its listing page every run. */
export const RESYNC_FAILURE_BACKOFF_AFTER = 2;
/** Ceiling for the failure retry backoff (the first backoff equals the resync cooldown). */
export const MAX_RESYNC_FAILURE_BACKOFF_MS = 6 * 3_600_000;
/** Health-check attempts and delay before skipping a 15-minute resync pass. */
export const HEALTHZ_ATTEMPTS = 3;
export const HEALTHZ_RETRY_DELAY_MS = 2_000;
/** GitHub statuses after which redelivering the same delivery again cannot succeed. */
export const PERMANENT_REFUSAL = new Set([404, 410, 422]);

export interface ReconcilerResult {
  deliveries_scanned: number;
  delivery_scan_truncated: boolean;
  pending_redeliveries: number;
  redelivered: string[];
  resynced: number[];
  api_reachable: boolean;
  truncated: boolean;
  /** Redeliveries GitHub refused for good (checkpointed, not retried). */
  redeliver_refused: number;
  /** Redeliveries that failed and will be retried next run. */
  redeliver_failed: number;
  /** Short error summaries of this run (listing, broker, re-sync); non-empty makes the run fail at the end. */
  errors: string[];
}

export class ReconcilerRunError extends Error {
  override name = "ReconcilerRunError";
  constructor(readonly result: ReconcilerResult) {
    super(`reconciler: ${result.errors.length} error(s): ${result.errors.slice(0, 3).join("; ")}`.slice(0, 500));
  }
}

const msg = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 300);

export function parseCheckpoint(raw: string | undefined): ReconcilerCheckpoint {
  if (!raw) return { version: 1, redelivered: {}, resynced: {} };
  try {
    const v = JSON.parse(raw) as ReconcilerCheckpoint;
    if (v && v.version === 1 && v.redelivered && typeof v.redelivered === "object") {
      const resynced = v.resynced && typeof v.resynced === "object" ? v.resynced : {};
      return { ...v, resynced };
    }
  } catch {
    // fall through: a corrupt checkpoint is replaced (worst case: one extra redelivery per guid)
  }
  return { version: 1, redelivered: {}, resynced: {} };
}

/** Guids with no successful attempt, oldest first, each with the newest attempt's delivery ID. */
export function failedDeliveries(ds: HookDelivery[], sinceMs: number): { guid: string; id: string }[] {
  const byGuid = new Map<string, { ok: boolean; id: string; at: number; first: number }>();
  for (const d of ds) {
    const at = Date.parse(d.delivered_at);
    if (!(at >= sinceMs)) continue;
    const ok = d.status_code >= 200 && d.status_code < 300;
    const cur = byGuid.get(d.guid);
    if (!cur) byGuid.set(d.guid, { ok, id: d.id, at, first: at });
    else {
      cur.ok ||= ok;
      if (at > cur.at) Object.assign(cur, { id: d.id, at });
      cur.first = Math.min(cur.first, at);
    }
  }
  return [...byGuid.entries()].filter(([, v]) => !v.ok).sort((a, b) => a[1].first - b[1].first).map(([guid, v]) => ({ guid, id: v.id }));
}

function resyncEvent(pr: number, now: Date): NormalizedEvent {
  return {
    kind: "pull_request.edited", delivery: `reconciler-${pr}-${now.getTime()}`, repo: null, sender: { id: null, login: null },
    // hygiene re-reads every PR fact from GitHub; only the number and `open` state are taken from here.
    pr: { number: pr, head_sha: "", base_ref: "", head_ref: "", head_repo: null, title: "", author_id: 0, author_login: "", state: "open", merged: false, merge_commit_sha: null },
  };
}

/** One run; throws ReconcilerRunError (after saving the checkpoint and doing the re-sync) when anything failed. */
export function reconcile(d: ReconcilerDeps): Promise<ReconcilerResult> {
  return Effect.runPromise(Effect.flatMap(reconcileRun(d), (res) =>
    res.errors.length ? Effect.fail(new ReconcilerRunError(res)) : Effect.succeed(res)));
}

// Preserve the broker's refusal class and checkpoint error identity across the Promise boundary.
const port = <A>(call: () => Promise<A>) => Effect.tryPromise({ try: call, catch: (e) => e });

// Check new arrivals with a minute of overlap, then spend spare pages on the older backlog.
const scanDeliveries = Effect.fnUntraced(function* (d: ReconcilerDeps, cp: ReconcilerCheckpoint, now: Date, since: number) {
  const boundary = cp.scanned_at ? Math.max(since, Date.parse(cp.scanned_at) - 60_000) : since;
  const all: HookDelivery[] = [];
  let remainingPages = d.config.maxPages;
  let cursor: string | undefined;
  let backfilling = false;
  while (remainingPages > 0) {
    const r = yield* port(() => d.broker.listHookDeliveries({ remainingPages, ...(cursor ? { cursor } : {}) }));
    remainingPages -= r.pages ?? 1;
    all.push(...r.deliveries);
    const oldest = r.deliveries.at(-1);
    if (r.truncated && !r.next_cursor) {
      // Older brokers can report truncation without a continuation. Never mark that gap covered.
      delete cp.scanned_at;
      delete cp.backfill_cursor;
      return { all, truncated: true };
    }
    if (!r.next_cursor || (oldest && Date.parse(oldest.delivered_at) < since)) {
      cursor = undefined;
      break;
    }
    if (cursor === r.next_cursor) return yield* Effect.fail(new Error("reconciler: delivery cursor did not advance"));
    cursor = r.next_cursor;
    if (!backfilling && oldest && Date.parse(oldest.delivered_at) < boundary) {
      cursor = cp.backfill_cursor;
      if (!cursor) break;
      backfilling = true;
    }
    // Allow for one more 30s broker call plus retries, health check and checkpoint.
    if (d.remainingMs && d.remainingMs() < 90_000) break;
  }
  if (cursor) cp.backfill_cursor = cursor;
  else delete cp.backfill_cursor;
  cp.scanned_at = now.toISOString();
  return { all, truncated: !!cursor };
});

const reconcileRun = Effect.fnUntraced(function* (d: ReconcilerDeps) {
  const now = d.now();
  const c = d.config;
  const warn = d.warn ?? d.log;
  const error = d.error ?? d.log;
  const res: ReconcilerResult = {
    deliveries_scanned: 0, delivery_scan_truncated: false, pending_redeliveries: 0,
    redelivered: [], resynced: [], api_reachable: false, truncated: false, redeliver_refused: 0, redeliver_failed: 0, errors: [],
  };
  const cp = parseCheckpoint(yield* port(() => d.checkpoint.getObject()));
  const resyncedMap = (cp.resynced ??= {});
  const since = now.getTime() - c.lookbackHours * 3_600_000;
  const redeliver = Effect.gen(function* () {
    // A synchronous failure processing a page invalidates the scan just like a rejected broker call.
    const listing = yield* Effect.exit(Effect.gen(function* () {
      const { all, truncated } = yield* scanDeliveries(d, cp, now, since);
      res.deliveries_scanned = all.length;
      res.delivery_scan_truncated = res.truncated = truncated;
      if (res.truncated) warn("reconciler.deliveries-truncated", { fetched: all.length, max_pages: c.maxPages });
      const recovered = cp.recovered ??= {};
      for (const row of all) {
        if (row.redelivery && row.status_code >= 200 && row.status_code < 300) recovered[row.guid] = row.delivered_at;
      }
      const candidates = (cp.pending ?? []).concat(all);
      const byId = new Map(candidates.map((row) => [row.id, row]));
      cp.pending = failedDeliveries(candidates, since)
        .filter(({ guid }) => !cp.redelivered[guid] && !recovered[guid])
        .map(({ id }) => byId.get(id)!);
    }));
    if (Exit.isFailure(listing)) {
      if (Cause.hasInterrupts(listing.cause)) return yield* listing;
      const e = Cause.squash(listing.cause);
      // Restart the window rather than repeatedly requesting a stale cursor.
      delete cp.backfill_cursor;
      delete cp.scanned_at;
      res.errors.push(`list-deliveries: ${msg(e)}`);
      error("reconciler.list-failed", { error: msg(e) });
      return;
    }
    for (const f of cp.pending ?? []) {
      if (res.redelivered.length + res.redeliver_refused + res.redeliver_failed >= c.maxRedeliveriesPerRun || (d.remainingMs && d.remainingMs() < 50_000)) {
        res.truncated = true;
        break;
      }
      const attempt = yield* Effect.result(port(() => d.broker.redeliverHookDelivery(f.id)));
      if (Result.isSuccess(attempt)) {
        cp.redelivered[f.guid] = now.toISOString();
        res.redelivered.push(f.guid);
      } else {
        const e = attempt.failure;
        if (e instanceof RedeliveryRefusedError && e.status !== undefined && PERMANENT_REFUSAL.has(e.status)) {
          res.redeliver_refused++;
          cp.redelivered[f.guid] = now.toISOString(); // asking again cannot succeed
          warn("reconciler.redeliver-refused", { guid: f.guid, id: f.id, status: e.status });
          continue;
        }
        res.redeliver_failed++;
        res.errors.push(`redeliver ${f.id}: ${msg(e)}`);
        error("reconciler.redeliver-failed", { guid: f.guid, id: f.id, error: msg(e) });
        // GitHub refused this one (rate limit, 5xx): try the others. Anything else: the broker is unusable this run.
        if (!(e instanceof RedeliveryRefusedError)) break;
      }
    }
  });

  const resync = Effect.gen(function* () {
    if (d.remainingMs && d.remainingMs() < 45_000) {
      res.truncated = true;
      return;
    }
    let reachable = false;
    for (let attempt = 1; attempt <= HEALTHZ_ATTEMPTS; attempt++) {
      reachable = yield* port(() => d.taskApiReachable().catch(() => false));
      if (reachable) break;
      if (attempt < HEALTHZ_ATTEMPTS) {
        yield* d.sleep ? port(() => d.sleep!(HEALTHZ_RETRY_DELAY_MS)) : Effect.sleep(HEALTHZ_RETRY_DELAY_MS);
      }
    }
    res.api_reachable = reachable;
    if (res.api_reachable) {
      const maxIssuePages = c.maxIssuePages ?? MAX_ISSUE_PAGES;
      const cooldownMs = c.resyncCooldownMs ?? DEFAULT_RESYNC_COOLDOWN_MS;
      const failureBackoffBaseMs = cooldownMs > 0 ? cooldownMs : DEFAULT_RESYNC_COOLDOWN_MS;
      const seenPrs = new Set<number>();
      const placements = new Map<number, { label: string; page: number }[]>();
      const rawFailures = cp.resync_failures;
      const failures: Record<string, ResyncFailureState> =
        rawFailures && typeof rawFailures === "object" && !Array.isArray(rawFailures) ? rawFailures : {};
      if (rawFailures !== undefined && failures !== rawFailures) delete cp.resync_failures;
      const failureFor = (pr: number) => {
        const f = failures[String(pr)];
        return f && typeof f === "object" && Number.isInteger(f.attempts) && f.attempts >= 1 && typeof f.last_at === "string" ? f : undefined;
      };
      const atMs = (value: unknown) => {
        const n = typeof value === "string" ? Date.parse(value) : NaN;
        return Number.isFinite(n) ? n : 0;
      };
      const clearFailure = (pr: number) => {
        if (!failures[String(pr)]) return;
        delete failures[String(pr)];
        if (Object.keys(failures).length > 0) cp.resync_failures = failures;
        else delete cp.resync_failures;
      };
      const recordFailure = (pr: number, at: number): ResyncFailureState => {
        const prev = failureFor(pr);
        const attempts = (prev?.attempts ?? 0) + 1;
        const state: ResyncFailureState = { attempts, last_at: new Date(at).toISOString() };
        if (attempts >= RESYNC_FAILURE_BACKOFF_AFTER) {
          const backoff = Math.min(MAX_RESYNC_FAILURE_BACKOFF_MS, failureBackoffBaseMs * 2 ** Math.min(attempts - RESYNC_FAILURE_BACKOFF_AFTER, 10));
          state.retry_at = new Date(at + backoff).toISOString();
        }
        failures[String(pr)] = state;
        cp.resync_failures = failures;
        return state;
      };
      // Read the whole bounded listing before choosing. Taking PRs in listing order let the first `maxResyncPerRun`
      // come out of cooldown and fill the next run again, so PRs further down the listing never had a turn
      // (issue 13252). Deferred work is carried as a page number, never as a raw PR id: its next turn re-lists the
      // page so closed PRs and removed labels are gone from the current open+held membership before dispatch.
      const eligible = new Map<number, { pr: number; lastAt: number }>();
      const savedPage = (label: string) => {
        const raw = cp.resync_pages?.[label];
        return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= MAX_ISSUE_PAGES ? raw : 1;
      };
      const savedRevisitPages = (label: string) => {
        const raw = cp.resync_revisit_pages?.[label];
        const pages = new Set<number>();
        if (Array.isArray(raw)) {
          for (const page of raw) {
            if (typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= MAX_ISSUE_PAGES) pages.add(page);
          }
        }
        return pages;
      };
      const savedKind = (label: string): "forward" | "revisit" => {
        const raw = cp.resync_last_kind?.[label];
        return raw === "forward" || raw === "revisit" ? raw : "revisit";
      };
      const savedLabel = () => {
        const raw = cp.resync_next_label;
        return typeof raw === "string" && UNVERIFIED_LABELS.includes(raw) ? raw : UNVERIFIED_LABELS[0]!;
      };
      // Stage cursor, revisit and turn moves so a failed page listing leaves the saved scan state alone and retries
      // the same page next run.
      const forwardPages = new Map(UNVERIFIED_LABELS.map((label) => [label, savedPage(label)]));
      const revisitPages = new Map(UNVERIFIED_LABELS.map((label) => [label, savedRevisitPages(label)]));
      const lastKind = new Map(UNVERIFIED_LABELS.map((label) => [label, savedKind(label)]));
      const finishedForward = new Map(UNVERIFIED_LABELS.map((label) => [label, false]));
      const listedPages = new Map(UNVERIFIED_LABELS.map((label) => [label, new Map<number, number>()]));
      const wantsRevisit = (label: string) => (revisitPages.get(label)?.size ?? 0) > 0 && lastKind.get(label) === "forward";
      const hasTurn = (label: string) => !finishedForward.get(label) || wantsRevisit(label);
      let nextLabel = savedLabel();
      const pages = yield* Effect.exit(Effect.gen(function* () {
        // Walk both labels a page at a time in lockstep: a full lease-unverified backlog cannot spend the whole
        // shared page budget before any author-unverified hold is read, and exhausting the budget while a label is
        // unfinished (even after a short final page) is reported rather than silently dropping that label.
        // Each label alternates forward pages and revisit pages, so forward scanning reaches later pages on a
        // guaranteed turn independent of retries/deferrals, while deferred work is still re-listed and retried.
        // Start from the saved label and rotate turns after each page so a one-page budget alternates between labels.
        const start = UNVERIFIED_LABELS.indexOf(savedLabel());
        const orderedLabels = [...UNVERIFIED_LABELS.slice(start), ...UNVERIFIED_LABELS.slice(0, start)];
        const logSkipped = (reason: "pages-capped" | "time") => {
          for (const label of orderedLabels) {
            if (hasTurn(label)) warn("reconciler.resync-label-skipped", { label, reason, max_issue_pages: maxIssuePages });
          }
        };
        let pagesLeft = maxIssuePages;
        let timeUp = false;
        let pageCap = false;
        while (pagesLeft > 0 && !timeUp && orderedLabels.some(hasTurn)) {
          for (const label of orderedLabels) {
            if (pagesLeft <= 0) break;
            if (!hasTurn(label)) continue;
            if (d.remainingMs && d.remainingMs() < 35_000) {
              res.truncated = true;
              timeUp = true;
              break;
            }
            const kind: "forward" | "revisit" = wantsRevisit(label) ? "revisit" : "forward";
            const page = kind === "revisit" ? Math.min(...revisitPages.get(label)!) : forwardPages.get(label)!;
            // If the forward cursor catches a revisit in this run, its PRs are already in the candidate set.
            const previousSize = listedPages.get(label)!.get(page);
            const items = previousSize === undefined
              ? yield* port(() => d.broker.listIssues({ state: "open", labels: label, per_page: c.pageSize, page }))
              : [];
            if (previousSize === undefined) {
              pagesLeft--;
              listedPages.get(label)!.set(page, items.length);
            }
            revisitPages.get(label)!.delete(page);
            lastKind.set(label, kind);
            const labelIndex = UNVERIFIED_LABELS.indexOf(label);
            nextLabel = UNVERIFIED_LABELS[(labelIndex + 1) % UNVERIFIED_LABELS.length]!;
            for (const i of items) {
              if (!i.pull_request) continue;
              let where = placements.get(i.number);
              if (!where) placements.set(i.number, where = []);
              where.push({ label, page });
              if (seenPrs.has(i.number)) continue;
              seenPrs.add(i.number);
              const successAt = atMs(resyncedMap[String(i.number)]); // 0: never asked successfully
              if (cooldownMs > 0 && successAt > 0 && now.getTime() - successAt < cooldownMs) continue;
              const failure = failureFor(i.number);
              if (failure && atMs(failure.retry_at) > now.getTime()) continue;
              const lastAt = Math.max(successAt, atMs(failure?.last_at));
              eligible.set(i.number, { pr: i.number, lastAt });
            }
            if (kind === "forward") {
              if ((previousSize ?? items.length) < c.pageSize) {
                finishedForward.set(label, true);
                forwardPages.set(label, 1);
              } else if (page >= MAX_ISSUE_PAGES) {
                // The broker clamps requests to MAX_ISSUE_PAGES; wrap to page 1 next run instead of looping on it.
                finishedForward.set(label, true);
                pageCap = true;
                forwardPages.set(label, 1);
              } else {
                forwardPages.set(label, page + 1);
              }
            }
          }
        }
        let warnedPagesCapped = false;
        if (timeUp) logSkipped("time");
        else if (pagesLeft === 0 && orderedLabels.some(hasTurn)) {
          res.truncated = true;
          warn("reconciler.resync-pages-capped", { max_issue_pages: maxIssuePages });
          warnedPagesCapped = true;
          logSkipped("pages-capped");
        }
        if (pageCap) {
          res.truncated = true;
          if (!warnedPagesCapped) warn("reconciler.resync-pages-capped", { max_issue_pages: maxIssuePages });
        }
      }));
      if (Exit.isFailure(pages) && Cause.hasInterrupts(pages.cause)) return yield* pages;
      // PRs never asked first, then the ones asked longest ago (success or failure); listing order breaks ties.
      const queue = [...eligible.values()].sort((x, y) => x.lastAt - y.lastAt);
      const attempted = new Set<number>();
      let attempts = 0;
      let next = 0;
      for (; next < queue.length; next++) {
        const { pr } = queue[next]!;
        if (attempts >= c.maxResyncPerRun || (d.remainingMs && d.remainingMs() < 10_000)) {
          res.truncated = true;
          break;
        }
        attempts++;
        attempted.add(pr);
        const invoked = yield* Effect.result(port(() => d.invokeHygiene(resyncEvent(pr, now))));
        if (Result.isSuccess(invoked)) {
          resyncedMap[String(pr)] = now.toISOString();
          clearFailure(pr);
          res.resynced.push(pr);
          // The async invoke only confirms dispatch; the hold clears when hygiene re-evaluates the PR and removes its label.
          d.log("reconciler.resync-pr", { pr, outcome: "invoked" });
        } else {
          const e = invoked.failure;
          const state = recordFailure(pr, now.getTime());
          res.errors.push(`resync pr ${pr}: ${msg(e)}`);
          error("reconciler.resync-pr-failed", { pr, error: msg(e), attempts: state.attempts });
        }
      }
      // Keep failed/deferred pages queued for a fresh re-list on a later revisit turn; they do not rewind the
      // forward cursor. A page whose eligible PRs were all dispatched or are cooling down leaves the queue.
      const neededRevisit = new Map(UNVERIFIED_LABELS.map((label) => [label, new Set<number>()]));
      const revisit = (pr: number) => {
        for (const where of placements.get(pr) ?? []) neededRevisit.get(where.label)!.add(where.page);
      };
      for (let i = 0; i < queue.length; i++) {
        const { pr } = queue[i]!;
        if (!attempted.has(pr)) {
          revisit(pr);
          continue;
        }
        const failure = failureFor(pr);
        if (failure && atMs(failure.retry_at) <= now.getTime()) revisit(pr);
      }
      if (Exit.isSuccess(pages)) {
        const nextRevisitPages: Record<string, number[]> = {};
        for (const label of UNVERIFIED_LABELS) {
          const pending = revisitPages.get(label)!;
          for (const page of listedPages.get(label)!.keys()) {
            if (neededRevisit.get(label)!.has(page)) pending.add(page);
            else pending.delete(page);
          }
          for (const page of neededRevisit.get(label)!) pending.add(page);
          if (pending.size > 0) nextRevisitPages[label] = [...pending].sort((a, b) => a - b);
        }
        const nextPages: Record<string, number> = {};
        for (const label of UNVERIFIED_LABELS) {
          const page = forwardPages.get(label)!;
          if (page > 1) nextPages[label] = page;
        }
        if (Object.keys(nextPages).length > 0) cp.resync_pages = nextPages;
        else delete cp.resync_pages;
        if (Object.keys(nextRevisitPages).length > 0) cp.resync_revisit_pages = nextRevisitPages;
        else delete cp.resync_revisit_pages;
        const nextKinds: Record<string, "forward" | "revisit"> = {};
        for (const label of UNVERIFIED_LABELS) {
          if ((nextRevisitPages[label]?.length ?? 0) > 0 && lastKind.get(label) === "forward") nextKinds[label] = "forward";
        }
        if (Object.keys(nextKinds).length > 0) cp.resync_last_kind = nextKinds;
        else delete cp.resync_last_kind;
        if (nextLabel !== UNVERIFIED_LABELS[0]) cp.resync_next_label = nextLabel;
        else delete cp.resync_next_label;
      }
      // A failed page fails this pass after the PRs listed before it had their turn.
      if (Exit.isFailure(pages)) {
        const e = Cause.squash(pages.cause);
        res.errors.push(`resync: ${msg(e)}`);
        error("reconciler.resync-failed", { error: msg(e) });
      }
    }
  });

  const saveCheckpoint = Effect.gen(function* () {
    cp.pending = (cp.pending ?? []).filter((row) => !cp.redelivered[row.guid] && Date.parse(row.delivered_at) >= since);
    res.pending_redeliveries = cp.pending.length;
    if (cp.recovered) {
      for (const [guid, at] of Object.entries(cp.recovered)) if (Date.parse(at) < since) delete cp.recovered[guid];
    }
    // Keep entries a day past the window so a late listing cannot trigger a second redelivery.
    const keep = since - 86_400_000;
    for (const [g, at] of Object.entries(cp.redelivered)) if (Date.parse(at) < keep) delete cp.redelivered[g];
    for (const [prNum, at] of Object.entries(resyncedMap)) if (Date.parse(at) < keep) delete resyncedMap[prNum];
    if (cp.resync_failures) {
      for (const [prNum, state] of Object.entries(cp.resync_failures)) {
        const at = Date.parse(state?.last_at ?? "");
        if (!Number.isFinite(at) || at < keep) delete cp.resync_failures[prNum];
      }
      if (Object.keys(cp.resync_failures).length === 0) delete cp.resync_failures;
    }
    cp.last_run = now.toISOString();
    yield* port(() => d.checkpoint.putObject(JSON.stringify(cp)));
  });

  // Settle every dispatched mutation before saving once. As with finally, a save failure takes precedence.
  const outcome = yield* Effect.exit(Effect.andThen(redeliver, resync));
  yield* saveCheckpoint;
  yield* outcome;
  return res;
});

/** One run that never throws for a GitHub/broker failure; failures are logged and counted in the result. */
export function reconcileOnce(d: ReconcilerDeps): Promise<ReconcilerResult> {
  return Effect.runPromise(reconcileRun(d));
}
