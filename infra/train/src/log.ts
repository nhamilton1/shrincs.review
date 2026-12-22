// The train daemon's log format (ADR 5098): one flat JSON object per line, which host monitoring and the runbook
// (docs/runbooks/merge-train.md) read with `jq -c 'select(.msg=="train.cycle")'`. Keys: level, msg, the log
// annotations, and `cause` (a one-line summary) when the log carries a non-empty cause.
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import { TrainAws } from "./aws.ts";

/** Longest `cause` summary written to a log line. */
export const CAUSE_SUMMARY_MAX = 500;

/** Max buffered CloudWatch log events held in memory before dropping the oldest. */
export const MAX_LOG_BUFFER = 500;
/** Max UTF-8 byte length of one CloudWatch log event message (64 KiB). */
export const MAX_LOG_ENTRY_BYTES = 64 * 1024;
/** Max payload byte budget per CloudWatch `PutLogEvents` batch (200 KiB). */
export const MAX_LOG_BATCH_BYTES = 200 * 1024;
/** Max events per CloudWatch `PutLogEvents` batch. */
export const MAX_LOG_BATCH_EVENTS = 1000;
/** CloudWatch `PutLogEvents` per-event framing overhead in bytes. */
export const CW_EVENT_OVERHEAD_BYTES = 26;
/** Max timestamp span (ms) allowed within a single CloudWatch `PutLogEvents` batch (24 h). */
const CW_MAX_BATCH_SPAN_MS = 24 * 60 * 60 * 1000;
/** Flush cadence for buffered CloudWatch log events. */
export const LOG_FLUSH_EVERY = Duration.seconds(5);
/** Minimum interval between stderr diagnostics for CloudWatch flush failures. */
export const LOG_ERROR_THROTTLE_MS = 60_000;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

const describeFailure = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    const tag = (error as { _tag?: unknown })._tag;
    const message = (error as { message?: unknown }).message;
    const text = typeof message === "string" ? oneLine(message) : "";
    if (typeof tag === "string") return text ? `${tag}: ${text}` : tag;
    if (error instanceof Error) return text ? `${error.name}: ${text}` : error.name;
  }
  return oneLine(String(error));
};

const describeDefect = (defect: unknown): string =>
  defect instanceof Error ? `${defect.name}: ${oneLine(defect.message)}` : oneLine(String(defect));

/**
 * One line for a cause: each failure as "Tag: message", each defect as "defect Name: message", and the number of
 * interruptions; at most `CAUSE_SUMMARY_MAX` characters. Empty for an empty cause.
 */
export const causeSummary = (cause: Cause.Cause<unknown>, max = CAUSE_SUMMARY_MAX): string => {
  const parts: string[] = [];
  let interrupts = 0;
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) parts.push(describeFailure(reason.error));
    else if (Cause.isDieReason(reason)) parts.push(`defect ${describeDefect(reason.defect)}`);
    else if (Cause.isInterruptReason(reason)) interrupts++;
  }
  if (interrupts > 0) parts.push(`interrupted x${interrupts}`);
  const line = parts.join("; ");
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
};

/** Format one Effect log record as the flat JSON line expected by host monitoring and CloudWatch Logs. */
export const formatFlatJsonLine = ({ logLevel, message, fiber, cause }: Logger.Options<unknown>): string => {
  const annotations = fiber.getRef(References.CurrentLogAnnotations);
  const msg = Array.isArray(message) ? message.map(String).join(" ") : String(message);
  const summary = causeSummary(cause);
  return JSON.stringify({ level: logLevel.toLowerCase(), msg, ...annotations, ...(summary ? { cause: summary } : {}) });
};

/** Flat JSON log line matching docs/runbooks/merge-train.md (`jq -c 'select(.msg=="train.cycle")'`). */
export const flatJsonLogger = Logger.make((options) => {
  console.log(formatFlatJsonLine(options));
});

/** Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting multi-byte code points. */
export const truncateUtf8 = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "...";
  if (maxBytes <= suffix.length) return suffix.slice(0, maxBytes);
  const limit = maxBytes - suffix.length;
  const buf = Buffer.from(text, "utf8");
  let end = limit;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return `${buf.subarray(0, end).toString("utf8")}${suffix}`;
};

export interface CloudWatchLogEvent {
  readonly timestamp: number;
  readonly message: string;
}

export interface CloudWatchLogBuffer {
  readonly push: (event: CloudWatchLogEvent) => void;
  readonly drain: () => CloudWatchLogEvent[];
  readonly size: () => number;
}

/** Bounded ring buffer for CloudWatch log events: drops oldest on overflow and caps each message at 64 KiB. */
export const makeCloudWatchLogBuffer = (
  maxEntries = MAX_LOG_BUFFER,
  maxEntryBytes = MAX_LOG_ENTRY_BYTES,
): CloudWatchLogBuffer => {
  const cap = Math.max(1, Math.floor(maxEntries));
  const ring: CloudWatchLogEvent[] = [];
  return {
    push(event) {
      const message = truncateUtf8(event.message, maxEntryBytes);
      if (ring.length >= cap) ring.shift();
      ring.push({ timestamp: event.timestamp, message });
    },
    drain() {
      return ring.splice(0, ring.length);
    },
    size() {
      return ring.length;
    },
  };
};

/**
 * Sort events chronologically and split them into `PutLogEvents` batches bounded by byte size (200 KiB including
 * CloudWatch's 26-byte per-event overhead), event count (1,000), and CloudWatch's 24-hour batch span limit.
 */
export const batchLogEvents = (
  events: readonly CloudWatchLogEvent[],
  maxBytes = MAX_LOG_BATCH_BYTES,
  maxEvents = MAX_LOG_BATCH_EVENTS,
): CloudWatchLogEvent[][] => {
  if (events.length === 0) return [];
  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  const batches: CloudWatchLogEvent[][] = [];
  let current: CloudWatchLogEvent[] = [];
  let currentBytes = 0;
  let firstTs = 0;

  for (const ev of sorted) {
    const evBytes = Buffer.byteLength(ev.message, "utf8") + CW_EVENT_OVERHEAD_BYTES;
    const exceedsBytes = current.length > 0 && currentBytes + evBytes > maxBytes;
    const exceedsCount = current.length >= maxEvents;
    const exceedsSpan = current.length > 0 && ev.timestamp - firstTs >= CW_MAX_BATCH_SPAN_MS;
    if (exceedsBytes || exceedsCount || exceedsSpan) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    if (current.length === 0) firstTs = ev.timestamp;
    current.push(ev);
    currentBytes += evBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
};

/**
 * Flat JSON logger that writes every line to stdout (matching `flatJsonLogger`) and enqueues a bounded copy into
 * `buffer` for asynchronous best-effort delivery to CloudWatch Logs. Never blocks inside `Logger.make`.
 */
export const makeCloudWatchLogger = (
  buffer: CloudWatchLogBuffer,
  writeStdout: (line: string) => void = (line) => console.log(line),
): Logger.Logger<unknown, void> =>
  Logger.make((options) => {
    const line = formatFlatJsonLine(options);
    writeStdout(line);
    const ts = options.date.getTime();
    buffer.push({
      timestamp: Number.isFinite(ts) ? ts : Date.now(),
      message: line,
    });
  });

const isAwsErrorNamed = (err: unknown, name: string): boolean =>
  typeof err === "object" &&
  err !== null &&
  (err as { _tag?: unknown })._tag === "TrainAws.RequestError" &&
  typeof (err as { body?: unknown }).body === "string" &&
  (err as { body: string }).body.includes(name);

export interface CloudWatchLogsOptions {
  readonly logGroup: string;
  readonly logStream: string;
  readonly flushEvery?: Duration.Duration;
  readonly maxBuffer?: number;
  readonly maxEntryBytes?: number;
  readonly maxBatchBytes?: number;
  readonly maxBatchEvents?: number;
  readonly errorThrottleMs?: number;
  readonly writeStdout?: (line: string) => void;
  readonly onError?: (line: string) => void;
}

/**
 * Run `work` with a flat-JSON logger that also ships logs to CloudWatch Logs (`LOG_GROUP`) on a child fiber every
 * `LOG_FLUSH_EVERY` and performs a final best-effort flush on exit or interruption. Typed AWS failures are caught
 * without recursing into Effect logging (throttled stderr diagnostic at most once per minute) and never crash `work`.
 */
export const withCloudWatchLogs = <A, E, R>(
  opts: CloudWatchLogsOptions,
  work: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | TrainAws.Service> =>
  Effect.gen(function* () {
    const aws = yield* TrainAws.Service;
    const host = `logs.${aws.region}.amazonaws.com`;
    const streamName = opts.logStream.replace(/[:*]/g, "-").slice(0, 512) || "train";
    const flushEvery = opts.flushEvery ?? LOG_FLUSH_EVERY;
    const maxBatchBytes = opts.maxBatchBytes ?? MAX_LOG_BATCH_BYTES;
    const maxBatchEvents = opts.maxBatchEvents ?? MAX_LOG_BATCH_EVENTS;
    const errorThrottleMs = opts.errorThrottleMs ?? LOG_ERROR_THROTTLE_MS;
    const onError = opts.onError ?? ((line: string) => console.error(line));
    const buffer = makeCloudWatchLogBuffer(
      opts.maxBuffer ?? MAX_LOG_BUFFER,
      opts.maxEntryBytes ?? MAX_LOG_ENTRY_BYTES,
    );
    const cwLogger = makeCloudWatchLogger(buffer, opts.writeStdout);
    let streamCreated = false;
    let lastErrorAtMs = -Infinity;

    const reportError = (op: string, err: unknown) =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        if (nowMs - lastErrorAtMs < errorThrottleMs) return;
        lastErrorAtMs = nowMs;
        onError(
          JSON.stringify({
            level: "warn",
            msg: "train.cloudwatch-logs-failed",
            op,
            log_group: opts.logGroup,
            error: causeSummary(Cause.fail(err)),
          }),
        );
      });

    const ensureStream = Effect.gen(function* () {
      if (streamCreated) return true;
      return yield* aws
        .json<unknown>("logs", host, "Logs_20140328.CreateLogStream", "1.1", {
          logGroupName: opts.logGroup,
          logStreamName: streamName,
        })
        .pipe(
          Effect.as(true),
          Effect.catch((err) => {
            if (isAwsErrorNamed(err, "ResourceAlreadyExistsException")) {
              return Effect.succeed(true);
            }
            return reportError("CreateLogStream", err).pipe(Effect.as(false));
          }),
          Effect.tap((ok) =>
            Effect.sync(() => {
              if (ok) streamCreated = true;
            }),
          ),
        );
    });

    const flushOnce = Effect.gen(function* () {
      if (buffer.size() === 0) return;
      const ready = yield* ensureStream;
      if (!ready) return;
      const drained = buffer.drain();
      if (drained.length === 0) return;
      const batches = batchLogEvents(drained, maxBatchBytes, maxBatchEvents);
      for (const batch of batches) {
        yield* aws
          .json<unknown>("logs", host, "Logs_20140328.PutLogEvents", "1.1", {
            logGroupName: opts.logGroup,
            logStreamName: streamName,
            logEvents: batch,
          })
          .pipe(
            Effect.asVoid,
            Effect.catch((err) => {
              if (isAwsErrorNamed(err, "ResourceNotFoundException")) {
                streamCreated = false;
              }
              return reportError("PutLogEvents", err);
            }),
          );
      }
    });

    const flushFiber = yield* Effect.forkChild(
      Effect.gen(function* () {
        for (;;) {
          yield* Effect.sleep(flushEvery);
          yield* flushOnce;
        }
      }),
    );

    return yield* work.pipe(
      Effect.provide(Logger.layer([cwLogger])),
      Effect.ensuring(
        Fiber.interrupt(flushFiber).pipe(
          Effect.andThen(flushOnce),
        ),
      ),
    );
  });

export * as TrainLog from "./log.ts";
