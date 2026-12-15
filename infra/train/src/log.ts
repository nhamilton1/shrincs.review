// The train daemon's log format (ADR 5098): one flat JSON object per line, which host monitoring and the runbook
// (docs/runbooks/merge-train.md) read with `jq -c 'select(.msg=="train.cycle")'`. Keys: level, msg, the log
// annotations, and `cause` (a one-line summary) when the log carries a non-empty cause.
import * as Cause from "effect/Cause";
import * as Logger from "effect/Logger";
import * as References from "effect/References";

/** Longest `cause` summary written to a log line. */
export const CAUSE_SUMMARY_MAX = 500;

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

/** Flat JSON log line matching docs/runbooks/merge-train.md (`jq -c 'select(.msg=="train.cycle")'`). */
export const flatJsonLogger = Logger.make(({ logLevel, message, fiber, cause }) => {
  const annotations = fiber.getRef(References.CurrentLogAnnotations);
  const msg = Array.isArray(message) ? message.map(String).join(" ") : String(message);
  const summary = causeSummary(cause);
  console.log(JSON.stringify({ level: logLevel.toLowerCase(), msg, ...annotations, ...(summary ? { cause: summary } : {}) }));
});

export * as TrainLog from "./log.ts";
