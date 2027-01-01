// The merge-train status API (ADR 5098): three public JSON documents the host writes to the site bucket after every
// cycle, served by the site distribution under /data/api/merge-train/ (the behaviour that serves the API exports),
// `Cache-Control: max-age=15`. Everything in them is already public on GitHub; no secret, no token.
//   status.json   mode, hold reason, eligible count, skip reasons, the last cycle's timings, GitHub budget left
//   prs.json      every open PR the train has seen: eligible | skipped (why) | would-merge | merged | dropped (why)
//   batches.json  the last 100 cycles that built a batch: PRs, drops, checks, verdict, tip, pushed or not
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { s3ObjectUrl } from "../../host/src/aws.ts";
import { TrainAws } from "./aws.ts";
import type { CycleReport } from "./train.ts";

export const STATUS_PREFIX = "data/api/merge-train/";
export const SCHEMA = "shrincs-merge-train-status/1";

export class PublishError extends Schema.TaggedError<PublishError>()(
  "TrainPublish.Error",
  {
    document: Schema.String,
    status: Schema.Number,
  },
) {}

/** The installed release, read from RELEASE_FILE (release.json's version and git_commit). */
export interface ReleaseInfo {
  readonly version: string;
  readonly commit: string;
}

export interface PrEntry {
  readonly state: "eligible" | "skipped" | "would-merge" | "merged" | "dropped";
  readonly reason?: string;
  readonly waiting?: true;
  readonly head?: string;
  readonly tip?: string;
  readonly checked_at?: string;
  readonly at: string;
}

export class StatusBook {
  readonly prs = new Map<number, PrEntry>();
  readonly batches: CycleReport[] = [];
  last: CycleReport | undefined;

  /** Final states (merged, would-merge, dropped) win over what the next scan says until the PR changes. */
  set(n: number, e: Omit<PrEntry, "at">, nowMs: number): void {
    this.prs.set(n, { ...e, at: new Date(nowMs).toISOString() });
  }

  cycle(r: CycleReport): void {
    this.last = r;
    if (r.batch) {
      this.batches.unshift(r);
      this.batches.length = Math.min(this.batches.length, 100);
    }
  }

  /** Merged, would-merge and dropped PRs stay listed for a day; eligible and skipped while the PR is open. */
  private fresh(e: PrEntry, nowMs: number): boolean {
    if (e.state === "eligible" || e.state === "skipped") return true;
    return nowMs - Date.parse(e.at) < 24 * 3600_000;
  }

  documents(
    fields: {
      readonly mode: string;
      readonly eligible: number;
      readonly skips: Record<string, number>;
      readonly graphqlRemaining?: number;
      readonly release?: ReleaseInfo | null;
    },
    nowMs: number,
  ): Record<string, unknown> {
    const at = new Date(nowMs).toISOString();
    const r = this.last;
    return {
      "status.json": {
        schema: SCHEMA,
        updated_at: at,
        release: fields.release ?? null,
        mode: fields.mode,
        eligible: fields.eligible,
        skipped: fields.skips,
        graphql_remaining: fields.graphqlRemaining ?? null,
        last_cycle: r
          ? {
            at: r.at,
            held: r.held ?? null,
            candidates: r.candidates,
            batch: r.batch?.prs.length ?? 0,
            dropped: r.batch?.dropped.length ?? 0,
            pushed: r.pushed ? { prs: r.pushed.prs.length, tip: r.pushed.tip, dry_run: r.pushed.dryRun } : null,
            base_failure: r.batch?.baseFailure ?? null,
            checks_timed_out: r.batch?.checksTimedOut ?? null,
            ms: r.ms,
          }
          : null,
      },
      "prs.json": {
        schema: SCHEMA,
        updated_at: at,
        prs: Object.fromEntries([...this.prs].filter(([, e]) => this.fresh(e, nowMs)).sort((a, b) => a[0] - b[0])),
      },
      "batches.json": {
        schema: SCHEMA,
        updated_at: at,
        batches: this.batches.map((b) => ({
          at: b.at,
          held: b.held ?? null,
          base: b.batch?.base,
          tip: b.batch?.tip,
          prs: b.batch?.prs,
          dropped: b.batch?.dropped,
          checks: b.batch?.checks,
          failures: b.batch?.failures,
          verdict: b.batch?.verdict,
          rebuilds: b.batch?.rebuilds,
          pushed: b.pushed ?? null,
          ms: b.ms,
        })),
      },
    };
  }
}

/** PUT each document to s3://<bucket>/data/api/merge-train/<name> through the S3 gateway endpoint. */
export const publish = Effect.fn("TrainPublish.publish")(function* (bucket: string, docs: Record<string, unknown>) {
  const aws = yield* TrainAws.Service;
  for (const [name, doc] of Object.entries(docs)) {
    const url = s3ObjectUrl(bucket, aws.region, `${STATUS_PREFIX}${name}`);
    const r = yield* aws.request(
      "s3",
      url,
      "PUT",
      { "content-type": "application/json", "cache-control": "public, max-age=15" },
      JSON.stringify(doc),
    );
    if (r.status !== 200) {
      return yield* new PublishError({ document: name, status: r.status });
    }
  }
});

export * as TrainPublish from "./publish.ts";
