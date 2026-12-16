// Where the API's main thread goes: one `api.load` line a minute (api-workers.ts), safe to leave on.
//
// Keys are route patterns and job names, never a URL, parameter, login or address. Per key:
// - `ms`: wall time from entry to the response (or the end of the job). It includes every await, so for a handler
//   that waits (a read worker, a body, GitHub) it is latency, not cost.
// - `cpu_ms`: main-thread CPU from the last boundary (any `begin` or `end`) to this `end`. A handler that never
//   awaits runs between its own two boundaries, so this is its whole cost. One that awaits is credited only with its
//   last stretch, plus whatever untracked work ran on the thread just before it. Nothing is counted twice, so
//   `cpu_ms.main` minus the routes and jobs is the CPU nothing here claims (Bun's HTTP work, response streaming,
//   garbage collection between requests, the earlier stretches of awaiting handlers, untracked timers).

interface Stat { n: number; ms: number; cpu_ms: number; max_ms: number }
type Stats = Map<string, Stat>;

const TOP_ROUTES = 15;
/** Registered routes number about a hundred. Past this, new keys share one entry. */
const MAX_KEYS = 256;
const OVERFLOW = "(overflow)";
/** One window holds 120 samples; a late flush overwrites the oldest. */
const LAG_SAMPLES = 512;

export interface LoadSummary {
  msg: "api.load";
  window_s: number;
  routes: Array<{ route: string } & Stat>;
  other: Stat;
  jobs: Record<string, Stat>;
  loop_lag_ms: { p50: number; p99: number; max: number };
  cpu_ms: { main: number; routes: number; jobs: number; process: number };
}

export interface LoadClocks {
  /** Monotonic milliseconds. */
  now: () => number;
  /** CPU milliseconds this thread has used. */
  threadCpu: () => number;
  /** CPU milliseconds the whole process has used, read once a window. */
  processCpu: () => number;
}

const threadCpuUsage = (process as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage?.bind(process);
const systemClocks: LoadClocks = {
  now: () => performance.now(),
  // Absent before Node 23.9: every cpu_ms is then 0 and only wall time is reported.
  threadCpu: threadCpuUsage ? () => { const u = threadCpuUsage(); return (u.user + u.system) / 1000; } : () => 0,
  processCpu: () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; },
};

const round = (ms: number) => Math.round(ms * 10) / 10;
const rounded = (s: Stat): Stat => ({ n: s.n, ms: round(s.ms), cpu_ms: round(s.cpu_ms), max_ms: round(s.max_ms) });

export class ApiLoad {
  private routes: Stats = new Map();
  private jobs: Stats = new Map();
  private readonly lags = new Float64Array(LAG_SAMPLES);
  private lagCount = 0;
  private boundaryCpu: number;
  private windowStart: number;
  private windowCpu: number;
  private windowProcessCpu: number;

  constructor(private readonly clocks: LoadClocks = systemClocks) {
    this.windowStart = clocks.now();
    this.boundaryCpu = this.windowCpu = clocks.threadCpu();
    this.windowProcessCpu = clocks.processCpu();
  }

  /** Start of a request or job on this thread. Pass the result to `route` or `job`. */
  begin(): number {
    this.boundaryCpu = this.clocks.threadCpu();
    return this.clocks.now();
  }

  /** `route` is the registered pattern ("GET /api/v1/tasks/:id"), never the requested path. */
  route(route: string, startedAt: number): void {
    this.end(this.routes, route, startedAt);
  }

  job(name: string, startedAt: number): void {
    this.end(this.jobs, name, startedAt);
  }

  /** How late a timer fired. */
  lag(ms: number): void {
    this.lags[this.lagCount++ % LAG_SAMPLES] = Math.max(0, ms);
  }

  private end(stats: Stats, key: string, startedAt: number): void {
    const cpu = this.clocks.threadCpu();
    const ms = this.clocks.now() - startedAt;
    let stat = stats.get(key);
    if (!stat) {
      if (stats.size >= MAX_KEYS && key !== OVERFLOW) return this.end(stats, OVERFLOW, startedAt);
      stats.set(key, stat = { n: 0, ms: 0, cpu_ms: 0, max_ms: 0 });
    }
    stat.n++;
    stat.ms += ms;
    stat.cpu_ms += cpu - this.boundaryCpu;
    if (ms > stat.max_ms) stat.max_ms = ms;
    this.boundaryCpu = cpu;
  }

  /** The window since the last flush, and a fresh one. */
  flush(): LoadSummary {
    const now = this.clocks.now();
    const cpu = this.clocks.threadCpu();
    const processCpu = this.clocks.processCpu();
    // By main-thread CPU, the thing this line is for; wall time breaks ties and ranks where thread CPU is unavailable.
    const ranked = [...this.routes].sort((a, b) => b[1].cpu_ms - a[1].cpu_ms || b[1].ms - a[1].ms);
    const other: Stat = { n: 0, ms: 0, cpu_ms: 0, max_ms: 0 };
    let routeCpu = 0;
    ranked.forEach(([, s], i) => {
      routeCpu += s.cpu_ms;
      if (i < TOP_ROUTES) return;
      other.n += s.n;
      other.ms += s.ms;
      other.cpu_ms += s.cpu_ms;
      other.max_ms = Math.max(other.max_ms, s.max_ms);
    });
    let jobCpu = 0;
    const jobs: Record<string, Stat> = {};
    for (const [name, s] of this.jobs) {
      jobCpu += s.cpu_ms;
      jobs[name] = rounded(s);
    }
    const lags = this.lags.subarray(0, Math.min(this.lagCount, LAG_SAMPLES)).slice().sort();
    const at = (q: number) => lags.length === 0 ? 0 : lags[Math.min(lags.length - 1, Math.ceil(q * lags.length) - 1)]!;
    const summary: LoadSummary = {
      msg: "api.load",
      window_s: Math.round((now - this.windowStart) / 1000),
      routes: ranked.slice(0, TOP_ROUTES).map(([route, s]) => ({ route, ...rounded(s) })),
      other: rounded(other),
      jobs,
      loop_lag_ms: { p50: round(at(0.5)), p99: round(at(0.99)), max: round(lags.at(-1) ?? 0) },
      cpu_ms: {
        main: round(cpu - this.windowCpu), routes: round(routeCpu), jobs: round(jobCpu),
        process: round(processCpu - this.windowProcessCpu),
      },
    };
    this.routes = new Map();
    this.jobs = new Map();
    this.lagCount = 0;
    this.windowStart = now;
    this.windowCpu = cpu;
    this.windowProcessCpu = processCpu;
    return summary;
  }
}
