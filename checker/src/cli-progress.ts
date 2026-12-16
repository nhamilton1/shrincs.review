// Time-gated progress lines for long local checker runs. Always stderr (writeStderrLine, unbuffered), never stdout,
// so JSON and other machine output stay untouched. Fast runs print nothing; a run that crosses the delay prints its
// current phase and a heartbeat every 10 s.
//
// SHRINCS_CHECKER_PROGRESS_SECONDS  seconds before the first line and between phase lines (default: 2; 0 = immediate;
//                                    "off" disables progress)
import { writeStderrLine } from "./validation-slot.ts";

const DEFAULT_DELAY_MS = 2_000;
const HEARTBEAT_MS = 10_000;
const PHASE_THROTTLE_MS = 1_000;

type Env = Record<string, string | undefined>;

export interface ProgressReporter {
  /** Write an immediate diagnostic line (used once at startup before slow imports or a slot wait). */
  announce(text: string): void;
  /** Set the current phase. Prints immediately only after the delay and at most once per second; `force` bypasses the throttle for stage boundaries. */
  phase(text: string, force?: boolean): void;
  /** Stop the heartbeat timer. Safe to call more than once. */
  stop(): void;
}

export function progressDelayMs(env: Env = process.env): number | undefined {
  const raw = env.SHRINCS_CHECKER_PROGRESS_SECONDS?.trim().toLowerCase();
  if (raw === "off" || raw === "false" || raw === "disabled") return undefined;
  if (raw === undefined || raw === "") return DEFAULT_DELAY_MS;
  if (/^\d+(\.\d+)?$/.test(raw)) return Number(raw) * 1000;
  return DEFAULT_DELAY_MS;
}

export function startProgress(
  command: string,
  {
    env = process.env,
    now = Date.now,
    write = writeStderrLine,
  }: { env?: Env; now?: () => number; write?: (line: string) => void } = {},
): ProgressReporter {
  const delayMs = progressDelayMs(env);
  if (delayMs === undefined) return { announce() {}, phase() {}, stop() {} };

  const started = now();
  let current = "";
  let lastEmit = -1;
  let emitted = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const elapsed = () => Math.max(0, now() - started);
  const emit = () => {
    if (!current || stopped) return;
    const ms = elapsed();
    write(`checker: ${command}: ${current} (${(ms / 1000).toFixed(1)} s)`);
    lastEmit = now();
    emitted = true;
  };
  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const schedule = () => {
    if (stopped || timer !== undefined) return;
    const wait = emitted
      ? Math.max(1, HEARTBEAT_MS - Math.max(0, now() - lastEmit))
      : Math.max(1, delayMs - elapsed());
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      emit();
      schedule();
    }, wait);
    timer.unref?.();
  };

  schedule();
  return {
    announce(text: string) {
      if (stopped) return;
      write(`checker: ${command}: ${text}`);
      lastEmit = now();
      emitted = true;
    },
    phase(text: string, force = false) {
      if (stopped) return;
      current = text;
      if (elapsed() < delayMs) return;
      if (!force && emitted && delayMs > 0 && now() - lastEmit < PHASE_THROTTLE_MS) return;
      clearTimer();
      emit();
      schedule();
    },
    stop() {
      stopped = true;
      clearTimer();
    },
  };
}
