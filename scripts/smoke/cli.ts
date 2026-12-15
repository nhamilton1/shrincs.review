// `bun run smoke -- --base https://staging.shrincs.review [--artifacts https://artifacts.shrincs.review --log-path /logs/<job>/log.txt] [--json]`
// `bun run smoke -- phase-exit --phase 1|2 --base https://staging.shrincs.review [--device-flow] [--json]`
// `bun run smoke -- phase-exit --phase 2 --post-main [--finding FND-000123] --base https://staging.shrincs.review`
//   adds the checks that need `main` (docs/runbooks/creating-main.md).
// Exit status: 0 when every check passes, 1 on any failure, 2 on bad usage.
import { resolve } from "node:path";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { PHASE_MANUAL, POST_MAIN_MANUAL, phaseChecks, postMainChecks, smoke, type CheckResult, type ManualItem } from "./checks.ts";
import { SmokeRuntime } from "./runtime.ts";

export interface SmokeArgs {
  mode: "smoke" | "phase-exit";
  base: string;
  artifacts?: string;
  logPath?: string;
  phase?: 1 | 2;
  json: boolean;
  allowHttp: boolean;
  deviceFlow: boolean;
  postMain: boolean;
  finding?: string;
  timeoutMs?: number;
}

export function parseArgs(argv: string[]): SmokeArgs {
  const args = argv.filter((a) => a !== "--");
  let mode: SmokeArgs["mode"] = "smoke";
  if (args[0] === "phase-exit" || args[0] === "smoke") mode = args.shift() as SmokeArgs["mode"];
  const a: Partial<SmokeArgs> & { json: boolean; allowHttp: boolean; deviceFlow: boolean; postMain: boolean } = { json: false, allowHttp: false, deviceFlow: false, postMain: false };
  for (let i = 0; i < args.length; i++) {
    const k = args[i] as string;
    const val = (): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${k} needs a value`);
      return v;
    };
    switch (k) {
      case "--base": a.base = val(); break;
      case "--artifacts": a.artifacts = val(); break;
      case "--log-path": a.logPath = val(); break;
      case "--phase": {
        const p = Number(val());
        if (p !== 1 && p !== 2) throw new Error("--phase must be 1 or 2");
        a.phase = p;
        break;
      }
      case "--timeout-ms": a.timeoutMs = Number(val()); break;
      case "--json": a.json = true; break;
      case "--allow-http": a.allowHttp = true; break;
      case "--device-flow": a.deviceFlow = true; break;
      case "--post-main": a.postMain = true; break;
      case "--finding": {
        const f = val();
        if (!/^FND-\d{6}$/.test(f)) throw new Error("--finding must look like FND-000123");
        a.finding = f;
        break;
      }
      default: throw new Error(`unknown option ${k}`);
    }
  }
  if (!a.base) throw new Error("--base <origin> is required");
  const u = new URL(a.base);
  if (u.pathname !== "/" || u.search) throw new Error("--base must be an origin without a path");
  if (a.logPath && !a.logPath.startsWith("/")) throw new Error("--log-path must start with /");
  if (mode === "phase-exit" && !a.phase) throw new Error("phase-exit needs --phase 1|2");
  if (a.postMain && !(mode === "phase-exit" && a.phase === 2)) throw new Error("--post-main needs phase-exit --phase 2");
  if (a.finding && !a.postMain) throw new Error("--finding needs --post-main");
  return { mode, base: u.origin, artifacts: a.artifacts ? new URL(a.artifacts).origin : undefined, logPath: a.logPath, phase: a.phase, json: a.json, allowHttp: a.allowHttp, deviceFlow: a.deviceFlow, postMain: a.postMain, finding: a.finding, timeoutMs: a.timeoutMs };
}

export interface Report {
  mode: SmokeArgs["mode"];
  base: string;
  phase?: 1 | 2;
  postMain?: boolean;
  ok: boolean;
  passed: number;
  failed: number;
  results: CheckResult[];
  manual: ManualItem[];
  /** Things the run could not check, e.g. --artifacts without --log-path. */
  notes: string[];
}

export const runSmoke = Effect.fn("Smoke.runSmoke")(function* (a: SmokeArgs) {
  const opts = { base: a.base, artifacts: a.artifacts, logPath: a.logPath, timeoutMs: a.timeoutMs };
  const results: CheckResult[] = a.mode === "phase-exit" ? yield* phaseChecks(a.phase as 1 | 2, { ...opts, allowHttp: a.allowHttp, deviceFlow: a.deviceFlow }) : yield* smoke(opts);
  if (a.postMain) results.push(...(yield* postMainChecks({ ...opts, finding: a.finding })));
  const failed = results.filter((r) => !r.ok).length;
  const notes: string[] = [];
  if (a.artifacts && !a.logPath) notes.push(`--artifacts ${a.artifacts} given without --log-path: the artifacts host was NOT checked (pass --log-path /logs/<job>/<file> of an existing log)`);
  if (a.logPath && !a.artifacts) notes.push("--log-path given without --artifacts: the artifacts host was NOT checked");
  if (a.postMain && !a.finding) notes.push("--post-main without --finding: the leased test PR's intake page was NOT checked (pass --finding FND-…)");
  const manual = a.mode === "phase-exit" ? [...PHASE_MANUAL[a.phase as 1 | 2], ...(a.postMain ? POST_MAIN_MANUAL : [])] : [];
  const report: Report = { mode: a.mode, base: a.base, phase: a.phase, postMain: a.postMain || undefined, ok: failed === 0, passed: results.length - failed, failed, results, manual, notes };
  return report;
});

export function renderHuman(r: Report): string {
  const lines = [`${r.mode === "phase-exit" ? `Phase ${r.phase} exit${r.postMain ? " (post-main)" : ""}` : "Smoke"} against ${r.base}`];
  for (const c of r.results) lines.push(`  ${c.ok ? "PASS" : "FAIL"}  ${c.name} — ${c.detail}`);
  for (const n of r.notes) lines.push(`  NOTE  ${n}`);
  lines.push(`${r.passed} passed, ${r.failed} failed: ${r.ok ? "OK" : "FAILED"}`);
  if (r.manual.length) {
    lines.push("", "Evidence the operator must capture by hand (paste the output under infra/ per 03 §5):");
    r.manual.forEach((m, i) => lines.push(`  [ ] ${i + 1}. ${m.criterion}`, `        ${m.evidence}`));
  }
  return `${lines.join("\n")}\n`;
}

export const main = Effect.fn("Smoke.main")(function* (argv: string[]) {
  let a: SmokeArgs;
  try {
    a = parseArgs(argv);
  } catch (e) {
    yield* Console.error(`smoke: ${(e as Error).message}`);
    return 2;
  }
  const r = yield* runSmoke(a);
  const { writeStdout } = yield* SmokeRuntime.Service;
  writeStdout(a.json ? `${JSON.stringify(r, null, 2)}\n` : renderHuman(r));
  return r.ok ? 0 : 1;
});

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  Effect.runPromise(main(process.argv.slice(2)).pipe(Effect.provide(SmokeRuntime.layer))).then((code) => process.exit(code), (e: unknown) => {
    console.error(`smoke: ${(e as Error).message}`);
    process.exit(1);
  });
}
