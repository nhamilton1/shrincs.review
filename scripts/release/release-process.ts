import { spawn } from "node:child_process";
import { ReleaseError } from "./release-json.ts";

/** Stop a POSIX process group on cancellation, including helpers that outlive the direct child. */
export function runReleaseProcess(tool: string, argv: string[], options: {
  cwd: string; env?: NodeJS.ProcessEnv; signal: AbortSignal; capture?: boolean; graceMs?: number;
}): Promise<string> {
  const { cwd, env, signal, capture = false, graceMs = 30_000 } = options;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(tool, argv, {
      cwd, env, detached: true, stdio: capture ? ["ignore", "pipe", "ignore"] : "inherit",
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let escalation: NodeJS.Timeout | undefined;
    const failure = new ReleaseError(`${tool} ${argv[0]} interrupted or failed; inspect live state before retry`);

    function notifyGroup(sig: NodeJS.Signals | 0) {
      if (!child.pid) return false;
      try {
        process.kill(-child.pid, sig);
        return true;
      } catch {
        return false;
      }
    }

    function stop() {
      if (escalation) return;
      if (!notifyGroup("SIGTERM")) child.kill("SIGTERM");
      escalation = setTimeout(() => {
        if (!notifyGroup("SIGKILL") && child.exitCode === null) child.kill("SIGKILL");
        signal.removeEventListener("abort", stop);
        child.stdout?.destroy();
        child.unref();
        reject(failure);
      }, graceMs);
    }

    signal.addEventListener("abort", stop, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 256 * 1024 * 1024) stop();
      else chunks.push(chunk);
    });
    child.on("error", () => {
      if (!escalation) reject(failure);
    });
    child.on("close", code => {
      signal.removeEventListener("abort", stop);
      if (escalation && notifyGroup(0)) return; // A descendant is still running. Keep the deadline.
      clearTimeout(escalation);
      if (code !== 0 || escalation || signal.aborted) reject(failure);
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}
