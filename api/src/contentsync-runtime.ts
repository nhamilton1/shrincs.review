// Process and filesystem boundary for ContentSync and GitHubContentFetcher: isolates open, rm,
// tar spawn, PID probing, and async repo loading so tests inject a runtime/layer instead of vi.mock / vi.spyOn.
import { spawn, type ChildProcessByStdio, type SpawnOptionsWithStdioTuple, type StdioNull, type StdioPipe } from "node:child_process";
import { open, rm } from "node:fs/promises";
import type { Readable } from "node:stream";
import { loadRepoAsync } from "@shrincs/checker";
import { Context, Layer } from "effect";

export type TarChildProcess = ChildProcessByStdio<null, null, Readable>;

export interface Interface {
  readonly open: typeof open;
  readonly rm: typeof rm;
  readonly spawn: (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithStdioTuple<StdioNull, StdioNull, StdioPipe>,
  ) => TarChildProcess;
  readonly probePid: (pid: number) => void;
  readonly loadRepoAsync: typeof loadRepoAsync;
}

export class Service extends Context.Service<Service, Interface>()(
  "@shrincs/api/ContentSyncRuntime",
) {}

export const live: Interface = Service.of({
  open,
  rm,
  spawn,
  probePid: (pid) => { process.kill(pid, 0); },
  loadRepoAsync,
});

export const make = (overrides: Partial<Interface> = {}): Interface =>
  Service.of({ ...live, ...overrides });

export const layer = Layer.succeed(Service, live);

export const testLayer = (overrides: Partial<Interface> = {}) =>
  Layer.succeed(Service, make(overrides));

export * as ContentSyncRuntime from "./contentsync-runtime.ts";
