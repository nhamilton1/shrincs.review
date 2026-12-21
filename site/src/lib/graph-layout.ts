// The Graph page's picture, worked out once per build: where every dot sits, the compact files the page loads, and
// the still picture shown with scripts off. Pure functions of the model (lib/graph-data.ts builds the model from the
// site's records), so the same records give the same bytes.
//
// The layout (one swarm, the specification at the centre):
//   1. Count link-steps from the specification records (kind SPEC), breadth first. Agents' links are left out of the
//      count, so an agent that worked all over the swarm is not a short path between distant records.
//   2. Give each dot a band: the centre, one band per step for steps 1 to 5, one band for six or more, and an outer
//      band for dots with no path to the specification.
//   3. Set each dot's angle from what it links to (rounds of averaging the directions of linked records), then
//      spread each band evenly by rank.
//   4. A force layout (Barnes-Hut, so every dot is handled): links pull, dots push apart, a spring holds each dot near
//      its band.
//   5. A soft pass: a seeded nudge along and across the band, then rounds of spacing, so the dots read as clouds and
//      not as beads on arcs; the specification records spread over the whole centre disc.
//   6. Agents last, at the mean direction of what they worked on, in the band one step outside it.
// Every random choice is seeded from a hash of the record's ID.
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { deflateSync, gzipSync } from "node:zlib";

/** Kinds of dot: the colour key of the page. */
export const KIND = {
  SPEC: 0, // the SHRINCS specification (the centre)
  ACCEPTED: 1, // accepted finding
  REVIEWING: 2, // finding under review (a hollow ring)
  CLOSED: 3, // refuted, duplicate or withdrawn finding
  HELD: 4, // held check (a null result)
  OPEN: 5, // open task
  LEAD: 6, // lead
  ANSWERED: 7, // answered task
  REVIEW: 8, // review or decision
  QUESTION: 9, // question a person asked
  AGENT: 10, // agent (a ring)
  SOURCE: 11, // code, concepts, pins and other sources
  COVERAGE: 12, // coverage note
  RECHECK: 13, // a failed refutation of an earlier held check
} as const;
export const KIND_COUNT = 14;

/** Finished/leaf dot kinds: placed analytically around their parent/neighbor centroid inside their band. */
export const FINISHED_LEAF_KINDS: ReadonlySet<number> = new Set<number>([
  KIND.CLOSED,
  KIND.HELD,
  KIND.ANSWERED,
  KIND.REVIEW,
  KIND.COVERAGE,
  KIND.RECHECK,
]);

/** Dot kinds whose titles are omitted from graph-text.json.gz to stay well under the 3 MB graph budget (card points to the record page). */
export const OMIT_TITLE_KINDS: ReadonlySet<number> = new Set<number>([
  ...FINISHED_LEAF_KINDS,
  KIND.OPEN,
  KIND.QUESTION,
]);

export interface GraphModel {
  ids: string[];
  kind: Uint8Array;
  /** Index into `states`. */
  state: Uint8Array;
  /** 0 Specification and proofs, 1 Consensus code, 2 Node (non-consensus), 3 Other software. */
  area: Uint8Array;
  /** 0 none, 1 informational .. 5 critical. */
  sev: Uint8Array;
  states: string[];
  titles: string[];
  hrefs: string[];
  /** Sort key of each specification record (document order); ignored for other kinds. */
  centreKey: Float64Array;
  /** Links, each once, from < to never required; no self links. */
  linkFrom: Int32Array;
  linkTo: Int32Array;
  linkType: Uint8Array;
  /** Merged reviews of a record: [agreeing, not agreeing]. */
  reviews: Map<number, [number, number]>;
  /** Coverage notes: the task they report on and the findings they list. */
  cov: Map<number, [string, string[]]>;
}

export interface Layout {
  x: Float64Array;
  y: Float64Array;
  /** Largest distance of a dot from the centre, in world units. */
  radius: number;
  /** Link-steps from the specification (255: no path; agents carry their band's step). */
  hop: Uint8Array;
  band: Uint8Array;
  /** Helper threads that shared the force layout. */
  threads: number;
}

export const NO_PATH = 255;
const TAU = Math.PI * 2;

/** FNV-1a, 32-bit. */
export function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** xorshift32 in [0, 1), seeded. */
function rng(seed: number): () => number {
  let x = seed || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}

const len = (x: number, y: number) => Math.sqrt(x * x + y * y);

export interface LayoutOptions {
  /** Rounds of the force layout (300 for the page). */
  iterations?: number;
  /** Width of the soft pass, as a share of a band's width. */
  soft?: number;
  /** Helper threads for the force layout (default: up to four for a large swarm). The result is the same for any
   *  number. */
  threads?: number;
}

export function layoutGraph(m: GraphModel, opts: LayoutOptions = {}): Layout {
  const N = m.ids.length;
  const ITER = opts.iterations ?? 300;
  const SOFT = opts.soft ?? 0.2;
  const kind = m.kind;
  const isAgent = (i: number) => kind[i] === KIND.AGENT;
  const rand = m.ids.map((id) => rng(fnv(id)));
  const M = m.linkFrom.length;

  // Links without agents, both ways (CSR).
  const deg = new Int32Array(N);
  for (let e = 0; e < M; e++) {
    const a = m.linkFrom[e]!, b = m.linkTo[e]!;
    if (isAgent(a) || isAgent(b)) continue;
    deg[a]!++;
    deg[b]!++;
  }
  const off = new Int32Array(N + 1);
  for (let i = 0; i < N; i++) off[i + 1] = off[i]! + deg[i]!;
  const nb = new Int32Array(off[N]!);
  const fill = off.slice(0, N);
  for (let e = 0; e < M; e++) {
    const a = m.linkFrom[e]!, b = m.linkTo[e]!;
    if (isAgent(a) || isAgent(b)) continue;
    nb[fill[a]!++] = b;
    nb[fill[b]!++] = a;
  }

  // The centre, in document order.
  const centre: number[] = [];
  for (let i = 0; i < N; i++) if (kind[i] === KIND.SPEC) centre.push(i);
  centre.sort((a, b) => m.centreKey[a]! - m.centreKey[b]! || (m.ids[a]! < m.ids[b]! ? -1 : m.ids[a]! > m.ids[b]! ? 1 : 0));
  const centreRank = new Int32Array(N).fill(-1);
  centre.forEach((s, k) => { centreRank[s] = k; });

  // Link-steps from the centre.
  const hop = new Uint8Array(N).fill(NO_PATH);
  let queue = centre.slice();
  for (const s of centre) hop[s] = 0;
  while (queue.length) {
    const next: number[] = [];
    for (const u of queue) {
      for (let k = off[u]!; k < off[u + 1]!; k++) {
        const v = nb[k]!;
        if (hop[v] === NO_PATH && !isAgent(v)) {
          hop[v] = Math.min(254, hop[u]! + 1);
          next.push(v);
        }
      }
    }
    queue = next;
  }

  // Bands: 0 the centre; 1..5 one per step; 6 six or more steps; 7 no path.
  const BAND_NOPATH = 7;
  const bandOf = (h: number) => (h === NO_PATH ? BAND_NOPATH : Math.min(h, 6));
  const band = new Uint8Array(N);
  for (let i = 0; i < N; i++) band[i] = isAgent(i) ? 0 : bandOf(hop[i]!);
  const agentLinks = new Map<number, number[]>();
  for (let e = 0; e < M; e++) {
    const a = m.linkFrom[e]!, b = m.linkTo[e]!;
    const [ag, other] = isAgent(a) && !isAgent(b) ? [a, b] : isAgent(b) && !isAgent(a) ? [b, a] : [-1, -1];
    if (ag < 0) continue;
    let list = agentLinks.get(ag);
    if (!list) agentLinks.set(ag, (list = []));
    list.push(other);
  }
  for (let i = 0; i < N; i++) {
    if (!isAgent(i)) continue;
    let h = NO_PATH;
    for (const v of agentLinks.get(i) ?? []) if (hop[v] !== NO_PATH) h = Math.min(h, hop[v]! + 1);
    hop[i] = h;
    band[i] = bandOf(h);
  }
  const bandCount = Array.from({ length: 8 }, () => 0);
  for (let i = 0; i < N; i++) bandCount[band[i]!]!++;

  const R0 = 70, GAP = 10, WSCALE = 1.08;
  const rin = Array.from({ length: 8 }, () => 0), rout = Array.from({ length: 8 }, () => 0);
  rout[0] = R0;
  for (let b = 1; b < 8; b++) {
    rin[b] = rout[b - 1]! + GAP;
    rout[b] = rin[b]! + Math.max(b === 7 ? 60 : 14, WSCALE * Math.sqrt(bandCount[b]!));
  }
  const RMAX0 = rout[7]!;

  const X = new Float64Array(N), Y = new Float64Array(N);

  // Angles.
  const theta = new Float64Array(N);
  centre.forEach((s, k) => { theta[s] = -Math.PI / 2 + (TAU * (k + 0.5)) / centre.length; });
  const order: number[] = [];
  for (let i = 0; i < N; i++) if (!isAgent(i) && hop[i] !== 0) order.push(i);
  order.sort((a, b) => hop[a]! - hop[b]! || a - b);
  for (const i of order) {
    let sx = 0, sy = 0;
    if (hop[i] !== NO_PATH) {
      for (let k = off[i]!; k < off[i + 1]!; k++) {
        const v = nb[k]!;
        if (hop[v] === hop[i]! - 1) { sx += Math.cos(theta[v]!); sy += Math.sin(theta[v]!); }
      }
    }
    theta[i] = sx * sx + sy * sy > 1e-9 ? Math.atan2(sy, sx) : rand[i]!() * TAU;
  }
  const tx = new Float64Array(N), ty = new Float64Array(N);
  for (let r = 0; r < 40; r++) {
    for (let i = 0; i < N; i++) { tx[i] = Math.cos(theta[i]!); ty[i] = Math.sin(theta[i]!); }
    for (const i of order) {
      let sx = tx[i]!, sy = ty[i]!;
      for (let k = off[i]!; k < off[i + 1]!; k++) {
        const v = nb[k]!;
        const w = hop[v]! < hop[i]! ? 1.0 : hop[v] === hop[i] ? 0.6 : 0.35;
        sx += w * tx[v]!;
        sy += w * ty[v]!;
      }
      if (sx * sx + sy * sy > 1e-12) theta[i] = Math.atan2(sy, sx);
    }
  }
  const SPREAD = 0.3;
  for (let b = 1; b < 8; b++) {
    const ids: number[] = [];
    for (let i = 0; i < N; i++) if (band[i] === b && !isAgent(i)) ids.push(i);
    if (!ids.length) continue;
    ids.sort((p, q) => theta[p]! - theta[q]! || p - q);
    let cx = 0, cy = 0;
    ids.forEach((i, k) => { const ra = -Math.PI + (TAU * (k + 0.5)) / ids.length; cx += Math.cos(theta[i]! - ra); cy += Math.sin(theta[i]! - ra); });
    const rot = Math.atan2(cy, cx);
    ids.forEach((i, k) => {
      const ra = -Math.PI + (TAU * (k + 0.5)) / ids.length + rot;
      let d = ra - theta[i]!;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      theta[i] = theta[i]! + SPREAD * d;
    });
  }

  // Positions.
  const target = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    if (hop[i] === 0 && !isAgent(i)) {
      const k = centreRank[i]!;
      const r = R0 * (0.3 + 0.62 * ((k * 0.6180339887) % 1));
      X[i] = r * Math.cos(theta[i]!);
      Y[i] = r * Math.sin(theta[i]!);
      target[i] = r;
      continue;
    }
    if (isAgent(i)) continue;
    const R = rand[i]!;
    const b = band[i]!;
    const u = R();
    const r = rin[b]! + (rout[b]! - rin[b]!) * (0.04 + 0.92 * Math.pow(u, 0.85));
    const jit = (R() - 0.5) * 2 * (6 / Math.max(r, 60));
    const a = theta[i]! + jit;
    X[i] = r * Math.cos(a);
    Y[i] = r * Math.sin(a);
    target[i] = r;
  }

  const isLeaf = (i: number) => FINISHED_LEAF_KINDS.has(kind[i]!);
  const skipForce = (i: number) => isAgent(i) || isLeaf(i);
  const threads = forceLayout(m, X, Y, hop, band, target, rin, rout, skipForce, ITER, opts.threads);

  // Place finished leaf kinds analytically around their neighbor/parent centroid inside their band.
  const placed = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (!skipForce(i)) placed[i] = 1;
  const leafOrder: number[] = [];
  for (let i = 0; i < N; i++) if (isLeaf(i)) leafOrder.push(i);
  leafOrder.sort((a, b) => hop[a]! - hop[b]! || a - b);
  for (const i of leafOrder) {
    let sx = 0, sy = 0, sw = 0;
    for (let k = off[i]!; k < off[i + 1]!; k++) {
      const v = nb[k]!;
      if (!placed[v]) continue;
      const w = hop[v]! < hop[i]! ? 2.0 : 1.0;
      sx += X[v]! * w;
      sy += Y[v]! * w;
      sw += w;
    }
    const R = rand[i]!;
    const b = band[i]!;
    const bw = rout[b]! - rin[b]!;
    let ang: number;
    let r = target[i]!;
    if (sw > 0) {
      const cx = sx / sw, cy = sy / sw;
      const cr = len(cx, cy);
      ang = cr > 1e-6 ? Math.atan2(cy, cx) : theta[i]!;
      ang += (R() - 0.5) * 2 * (10 / Math.max(r, 60));
      r = Math.max(rin[b]! + bw * 0.04, Math.min(rout[b]! - bw * 0.04, r + (R() - 0.5) * bw * 0.18));
    } else {
      ang = theta[i]! + (R() - 0.5) * 2 * (8 / Math.max(r, 60));
    }
    X[i] = r * Math.cos(ang);
    Y[i] = r * Math.sin(ang);
    placed[i] = 1;
  }

  if (SOFT > 0) softPass(m, X, Y, hop, band, rin, rout, centre, isAgent, SOFT, R0);

  // Agents: the mean direction of what they link to, in their band.
  for (let i = 0; i < N; i++) {
    if (!isAgent(i)) continue;
    let sx = 0, sy = 0;
    for (const v of agentLinks.get(i) ?? []) { const r = len(X[v]!, Y[v]!) || 1; sx += X[v]! / r; sy += Y[v]! / r; }
    const a = sx * sx + sy * sy > 1e-9 ? Math.atan2(sy, sx) : rand[i]!() * TAU;
    const b = band[i]!;
    const r = (rin[b]! + rout[b]!) / 2 + (rand[i]!() - 0.5) * (rout[b]! - rin[b]!) * 0.6;
    X[i] = r * Math.cos(a);
    Y[i] = r * Math.sin(a);
  }
  let radius = RMAX0;
  for (let i = 0; i < N; i++) radius = Math.max(radius, len(X[i]!, Y[i]!));

  return { x: X, y: Y, radius, hop, band, threads };
}

/** The arrays the repulsion reads and writes; shared memory when worker threads help (see forceLayout). */
interface RepelArrays {
  X: Float64Array; Y: Float64Array; PM: Int32Array; fixed: Uint8Array; jx: Float64Array; jy: Float64Array;
  qm: Float64Array; qx: Float64Array; qy: Float64Array; qs: Float64Array; qc: Int32Array; qlo: Int32Array; qhi: Int32Array; qleaf: Uint8Array;
  FX: Float64Array; FY: Float64Array;
}

/**
 * Every dot pushes every other, within CHARGE_MAX (Barnes-Hut over the quadtree): the force on the dots PM[lo..hi),
 * written to FX and FY. Each dot's sum is worked out alone and in a fixed order, so the result is the same whichever
 * thread does it. Self-contained (no outside names): worker threads run its source.
 */
function repel(lo: number, hi: number, root: number, a: RepelArrays, stack: Int32Array): void {
  const CHARGE = -4, CHARGE_MAX = 140, THETA2 = 0.81, CM2 = CHARGE_MAX * CHARGE_MAX;
  const { X, Y, PM, fixed, jx, jy, qm, qx, qy, qs, qc, qlo, qhi, qleaf, FX, FY } = a;
  for (let k = lo; k < hi; k++) {
    const i = PM[k]!;
    if (fixed[i]) { FX[i] = 0; FY[i] = 0; continue; }
    const xi = X[i]!, yi = Y[i]!;
    let fx = 0, fy = 0, sp = 0;
    stack[sp++] = root;
    while (sp) {
      const n = stack[--sp]!;
      const dx = qx[n]! - xi, dy = qy[n]! - yi;
      let d2 = dx * dx + dy * dy;
      const s = qs[n]!;
      if (qleaf[n]) {
        if (d2 > (CHARGE_MAX + s) * (CHARGE_MAX + s)) continue;
        for (let p = qlo[n]!, pe = qhi[n]!; p < pe; p++) {
          const j = PM[p]!;
          if (j === i) continue;
          let ex = X[j]! - xi, ey = Y[j]! - yi;
          let e2 = ex * ex + ey * ey;
          if (e2 >= CM2) continue;
          if (e2 < 1e-6) { ex = jx[j]!; ey = jy[j]!; e2 = 1e-4; }
          if (e2 < 1) e2 = Math.sqrt(e2);
          const w = CHARGE / e2;
          fx += ex * w;
          fy += ey * w;
        }
        continue;
      }
      if (s * s < THETA2 * d2) {
        if (d2 < CM2) {
          if (d2 < 1) d2 = Math.sqrt(d2);
          const w = (CHARGE * qm[n]!) / d2;
          fx += dx * w;
          fy += dy * w;
        }
        continue;
      }
      if (d2 > (CHARGE_MAX + s * 1.5) * (CHARGE_MAX + s * 1.5)) continue;
      const c = n * 4;
      let ch = qc[c]!;
      if (ch >= 0) stack[sp++] = ch;
      ch = qc[c + 1]!;
      if (ch >= 0) stack[sp++] = ch;
      ch = qc[c + 2]!;
      if (ch >= 0) stack[sp++] = ch;
      ch = qc[c + 3]!;
      if (ch >= 0) stack[sp++] = ch;
    }
    FX[i] = fx;
    FY[i] = fy;
  }
}

// Control words shared with the helper threads.
const C_GEN = 0, C_DONE = 1, C_ROOT = 2, C_QUIT = 3, C_COUNT = 4, C_CHUNK = 5, C_NEXT = 6;
const REPEL_CHUNK = 256;
/** One round takes well under a second; a helper silent for two minutes has stopped. */
const HELPER_TIMEOUT_MS = 120_000;

/** A helper thread: waits for each round, takes chunks of dots until none are left, says it is done. */
const HELPER_SOURCE = (repelSource: string) => `
const { workerData } = require("node:worker_threads");
const repel = (${repelSource});
const s = workerData;
const a = {};
for (const k of ["X", "Y", "qm", "qx", "qy", "qs", "jx", "jy", "FX", "FY"]) a[k] = new Float64Array(s[k]);
for (const k of ["PM", "qc", "qlo", "qhi"]) a[k] = new Int32Array(s[k]);
for (const k of ["fixed", "qleaf"]) a[k] = new Uint8Array(s[k]);
const ctl = new Int32Array(s.ctl);
const stack = new Int32Array(4096);
let gen = 0;
for (;;) {
  Atomics.wait(ctl, ${C_GEN}, gen);
  gen = Atomics.load(ctl, ${C_GEN});
  if (Atomics.load(ctl, ${C_QUIT})) break;
  const root = ctl[${C_ROOT}], count = ctl[${C_COUNT}], chunk = ctl[${C_CHUNK}];
  for (;;) {
    const lo = Atomics.add(ctl, ${C_NEXT}, chunk);
    if (lo >= count) break;
    repel(lo, Math.min(count, lo + chunk), root, a, stack);
  }
  Atomics.add(ctl, ${C_DONE}, 1);
  Atomics.notify(ctl, ${C_DONE});
}
`;

/** How many helper threads to start for N dots: as asked; else none for a small swarm, and up to eight. None where
 *  shared memory is missing. */
function helperCount(n: number, asked: number | undefined): number {
  if (typeof SharedArrayBuffer === "undefined" || typeof Atomics === "undefined") return 0;
  if (asked !== undefined) return Math.max(0, Math.floor(asked));
  return n < 4000 ? 0 : Math.min(8, Math.max(1, availableParallelism() - 1));
}

/** Links pull, every dot pushes every other (Barnes-Hut, within CHARGE_MAX), a radial spring holds each dot near its
 *  band. Returns the number of helper threads that shared the work. */
function forceLayout(
  m: GraphModel, X0: Float64Array, Y0: Float64Array, hop: Uint8Array, band: Uint8Array, target: Float64Array,
  rin: number[], rout: number[], isAgent: (i: number) => boolean, ITER: number, threads: number | undefined,
): number {
  const N = m.ids.length;
  const LINK_D = 9, RADIAL = 0.3, HUB = 1.6, HUBEXP = 0.5, EDGE = 5;
  const vx = new Float64Array(N), vy = new Float64Array(N);
  const LS: number[] = [], LT: number[] = [];
  for (let e = 0; e < m.linkFrom.length; e++) {
    const a = m.linkFrom[e]!, b = m.linkTo[e]!;
    if (isAgent(a) || isAgent(b) || a === b) continue;
    LS.push(a);
    LT.push(b);
  }
  const ls = Int32Array.from(LS), lt = Int32Array.from(LT), NL = ls.length;
  const cnt = new Float64Array(N);
  for (let k = 0; k < NL; k++) { cnt[ls[k]!]!++; cnt[lt[k]!]!++; }
  const lbias = new Float64Array(NL), lstr = new Float64Array(NL), lrest = new Float64Array(NL);
  for (let k = 0; k < NL; k++) {
    const a = ls[k]!, b = lt[k]!;
    lbias[k] = cnt[a]! / (cnt[a]! + cnt[b]!);
    lstr[k] = 1 / Math.min(cnt[a]!, cnt[b]!);
    const u = (fnv(`${m.ids[a]}|${m.ids[b]}`) % 10007) / 10007;
    lrest[k] = (LINK_D + HUB * Math.pow(Math.max(cnt[a]!, cnt[b]!), HUBEXP)) * (0.3 + 1.1 * u);
  }
  const perm: number[] = [];
  for (let i = 0; i < N; i++) if (!isAgent(i)) perm.push(i);
  const NP = perm.length;
  if (!NP) return 0;

  // Memory the helper threads can see (plain memory when there are none).
  const helpers = helperCount(NP, threads);
  const shared: Record<string, SharedArrayBuffer | ArrayBuffer> = {};
  const mem = <T>(name: string, bytes: number, make: (b: ArrayBufferLike) => T): T => {
    const b = helpers ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes);
    shared[name] = b;
    return make(b);
  };
  const f64 = (name: string, n: number) => mem(name, n * 8, (b) => new Float64Array(b));
  const i32 = (name: string, n: number) => mem(name, n * 4, (b) => new Int32Array(b));
  const u8 = (name: string, n: number) => mem(name, n, (b) => new Uint8Array(b));
  // The quadtree, in flat arrays: mass, centre of mass, size, children, the run of PM it holds, leaf or not.
  const CAP = NP * 4 + 64, B = 6;
  const a: RepelArrays = {
    X: f64("X", N), Y: f64("Y", N), PM: i32("PM", NP), fixed: u8("fixed", N), jx: f64("jx", N), jy: f64("jy", N),
    qm: f64("qm", CAP), qx: f64("qx", CAP), qy: f64("qy", CAP), qs: f64("qs", CAP), qc: i32("qc", CAP * 4), qlo: i32("qlo", CAP), qhi: i32("qhi", CAP),
    qleaf: u8("qleaf", CAP), FX: f64("FX", N), FY: f64("FY", N),
  };
  const ctl = i32("ctl", 8);
  const { X, Y, PM, fixed, jx, jy, qm, qx, qy, qs, qc, qlo, qhi, qleaf, FX, FY } = a;
  X.set(X0);
  Y.set(Y0);
  PM.set(perm);
  // Fixed dots (the centre) do not move.
  for (let i = 0; i < N; i++) fixed[i] = hop[i] === 0 && !isAgent(i) ? 1 : 0;
  for (let i = 0; i < N; i++) { const ang = (fnv(m.ids[i]!) % 6283) / 1000; jx[i] = Math.cos(ang) * 1e-2; jy[i] = Math.sin(ang) * 1e-2; }

  const workers: Worker[] = [];
  if (helpers) {
    try {
      const source = HELPER_SOURCE(repel.toString());
      for (let w = 0; w < helpers; w++) workers.push(new Worker(source, { eval: true, workerData: shared }));
      for (const w of workers) w.unref();
    } catch {
      for (const w of workers) void w.terminate();
      workers.length = 0;
    }
  }

  const tmp = new Int32Array(NP), quad = new Uint8Array(N);
  let nq = 0;
  function build(lo: number, hi: number, x0: number, y0: number, size: number, depth: number): number {
    const id = nq++;
    qs[id] = size;
    qlo[id] = lo;
    qhi[id] = hi;
    const c = id * 4;
    qc[c] = qc[c + 1] = qc[c + 2] = qc[c + 3] = -1;
    let sx = 0, sy = 0;
    for (let k = lo; k < hi; k++) { const i = PM[k]!; sx += X[i]!; sy += Y[i]!; }
    const n = hi - lo;
    qm[id] = n;
    qx[id] = n ? sx / n : 0;
    qy[id] = n ? sy / n : 0;
    if (n <= B || depth > 22) { qleaf[id] = 1; return id; }
    qleaf[id] = 0;
    const h = size / 2, mx = x0 + h, my = y0 + h;
    let c0 = 0, c1 = 0, c2 = 0;
    for (let k = lo; k < hi; k++) {
      const i = PM[k]!;
      const q = (X[i]! >= mx ? 1 : 0) + (Y[i]! >= my ? 2 : 0);
      quad[i] = q;
      if (q === 0) c0++;
      else if (q === 1) c1++;
      else if (q === 2) c2++;
    }
    const s0 = lo, s1 = lo + c0, s2 = s1 + c1, s3 = s2 + c2;
    let a0 = s0, a1 = s1, a2 = s2, a3 = s3;
    for (let k = lo; k < hi; k++) {
      const i = PM[k]!;
      const q = quad[i]!;
      if (q === 0) tmp[a0++] = i;
      else if (q === 1) tmp[a1++] = i;
      else if (q === 2) tmp[a2++] = i;
      else tmp[a3++] = i;
    }
    for (let k = lo; k < hi; k++) PM[k] = tmp[k]!;
    if (s0 < s1) qc[c] = build(s0, s1, x0, y0, h, depth + 1);
    if (s1 < s2) qc[c + 1] = build(s1, s2, mx, y0, h, depth + 1);
    if (s2 < s3) qc[c + 2] = build(s2, s3, x0, my, h, depth + 1);
    if (s3 < hi) qc[c + 3] = build(s3, hi, mx, my, h, depth + 1);
    return id;
  }
  const stack = new Int32Array(4096);
  try {
    for (let it = 0; it < ITER; it++) {
      const alpha = Math.max(0.02, Math.pow(1 - it / ITER, 1.5));
      for (let k = 0; k < NL; k++) {
        const p = ls[k]!, q = lt[k]!;
        let dx = X[q]! + vx[q]! - X[p]! - vx[p]!, dy = Y[q]! + vy[q]! - Y[p]! - vy[p]!;
        let l = Math.sqrt(dx * dx + dy * dy) || 1e-3;
        l = ((l - lrest[k]!) / l) * alpha * lstr[k]!;
        dx *= l;
        dy *= l;
        const bb = lbias[k]!;
        if (!fixed[q]) { vx[q] = vx[q]! - dx * bb; vy[q] = vy[q]! - dy * bb; }
        if (!fixed[p]) { vx[p] = vx[p]! + dx * (1 - bb); vy[p] = vy[p]! + dy * (1 - bb); }
      }
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = 0; k < NP; k++) {
        const i = PM[k]!;
        const x = X[i]!, y = Y[i]!;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
      nq = 0;
      const root = build(0, NP, x0 - 1, y0 - 1, Math.max(x1 - x0, y1 - y0) + 2, 0);
      if (workers.length) {
        // Share the dots out in chunks: this thread and every helper take chunks until none are left.
        ctl[C_ROOT] = root;
        ctl[C_COUNT] = NP;
        ctl[C_CHUNK] = REPEL_CHUNK;
        Atomics.store(ctl, C_NEXT, 0);
        Atomics.store(ctl, C_DONE, 0);
        Atomics.add(ctl, C_GEN, 1);
        Atomics.notify(ctl, C_GEN);
        for (;;) {
          const lo = Atomics.add(ctl, C_NEXT, REPEL_CHUNK);
          if (lo >= NP) break;
          repel(lo, Math.min(NP, lo + REPEL_CHUNK), root, a, stack);
        }
        // A helper that stopped (out of memory, say) would leave this thread waiting for ever: fail the build instead.
        for (let done = Atomics.load(ctl, C_DONE); done < workers.length; done = Atomics.load(ctl, C_DONE)) {
          if (Atomics.wait(ctl, C_DONE, done, HELPER_TIMEOUT_MS) === "timed-out") throw new Error("graph: a layout helper thread stopped responding");
        }
      } else {
        repel(0, NP, root, a, stack);
      }
      for (let k = 0; k < NP; k++) {
        const i = PM[k]!;
        if (fixed[i]) { vx[i] = vy[i] = 0; continue; }
        vx[i] = vx[i]! + FX[i]! * alpha;
        vy[i] = vy[i]! + FY[i]! * alpha;
        const r = Math.sqrt(X[i]! * X[i]! + Y[i]! * Y[i]!) || 1e-6;
        const b = band[i]!;
        const kk = ((target[i]! - r) / r) * RADIAL * alpha;
        vx[i] = (vx[i]! + X[i]! * kk) * 0.6;
        vy[i] = (vy[i]! + Y[i]! * kk) * 0.6;
        X[i] = X[i]! + vx[i]!;
        Y[i] = Y[i]! + vy[i]!;
        const r2 = Math.sqrt(X[i]! * X[i]! + Y[i]! * Y[i]!) || 1e-6;
        const over = r2 < rin[b]! ? rin[b]! - r2 : b < 7 && r2 > rout[b]! ? rout[b]! - r2 : 0;
        if (over) {
          const k2 = (over / r2) * RADIAL * (EDGE - 1) * alpha;
          vx[i] = vx[i]! + X[i]! * k2;
          vy[i] = vy[i]! + Y[i]! * k2;
        }
      }
    }
  } finally {
    if (workers.length) {
      Atomics.store(ctl, C_QUIT, 1);
      Atomics.add(ctl, C_GEN, 1);
      Atomics.notify(ctl, C_GEN);
      for (const w of workers) void w.terminate();
    }
  }
  X0.set(X);
  Y0.set(Y);
  return workers.length;
}

/** Seeded nudges along and across each band, then rounds of spacing so no two dots stack. */
function softPass(
  m: GraphModel, X: Float64Array, Y: Float64Array, hop: Uint8Array, band: Uint8Array, rin: number[], rout: number[],
  centre: number[], isAgent: (i: number) => boolean, SOFT: number, R0: number,
): void {
  const N = m.ids.length;
  // The specification: spread over the whole centre disc (same angles, document order), so the core has no hole.
  centre.forEach((i, k) => {
    const a = Math.atan2(Y[i]!, X[i]!);
    const r = R0 * (0.12 + 0.8 * Math.sqrt((k * 0.6180339887) % 1));
    X[i] = r * Math.cos(a);
    Y[i] = r * Math.sin(a);
  });
  const gauss = (R: () => number) => {
    let u = 0;
    while (u === 0) u = R();
    const v = R();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * v);
  };
  for (let i = 0; i < N; i++) {
    if (isAgent(i) || hop[i] === 0) continue;
    const R = rng(fnv(`soft|${m.ids[i]}`));
    const b = band[i]!, w = rout[b]! - rin[b]!;
    const r = len(X[i]!, Y[i]!) || 1e-6, ux = X[i]! / r, uy = Y[i]! / r;
    const dr = gauss(R) * SOFT * w * 0.5, dt = gauss(R) * SOFT * w * 0.5;
    X[i] = X[i]! + ux * dr - uy * dt;
    Y[i] = Y[i]! + uy * dr + ux * dt;
  }
  const MIN_GAP = 1.6, CELL = MIN_GAP;
  const fixedFactor = (i: number) => (hop[i] === 0 ? 0 : 1);
  for (let round = 0; round < 12; round++) {
    const grid = new Map<number, number[]>();
    for (let i = 0; i < N; i++) {
      if (isAgent(i)) continue;
      const key = (Math.floor(X[i]! / CELL) + 4096) * 8192 + (Math.floor(Y[i]! / CELL) + 4096);
      let a = grid.get(key);
      if (!a) grid.set(key, (a = []));
      a.push(i);
    }
    let moves = 0;
    for (const [key, cellA] of grid) {
      const gx = Math.floor(key / 8192), gy = key % 8192;
      for (let dx = 0; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          if (dx === 0 && dy < 0) continue;
          const cellB = dx === 0 && dy === 0 ? cellA : grid.get((gx + dx) * 8192 + (gy + dy));
          if (!cellB) continue;
          for (let p = 0; p < cellA.length; p++) {
            const i = cellA[p]!;
            for (let s = cellB === cellA ? p + 1 : 0; s < cellB.length; s++) {
              const j = cellB[s]!;
              let ddx = X[j]! - X[i]!, ddy = Y[j]! - Y[i]!;
              let d2 = ddx * ddx + ddy * ddy;
              if (d2 >= MIN_GAP * MIN_GAP) continue;
              if (d2 < 1e-8) {
                const a = (fnv(`${m.ids[i]}|${m.ids[j]}`) % 6283) / 1000;
                ddx = Math.cos(a) * 0.01;
                ddy = Math.sin(a) * 0.01;
                d2 = 1e-4;
              }
              const d = Math.sqrt(d2), push = ((MIN_GAP - d) / d) * 0.5;
              const fi = fixedFactor(i), fj = fixedFactor(j), sum = fi + fj || 1;
              X[i] = X[i]! - (ddx * push * fi * 2) / sum;
              Y[i] = Y[i]! - (ddy * push * fi * 2) / sum;
              X[j] = X[j]! + (ddx * push * fj * 2) / sum;
              Y[j] = Y[j]! + (ddy * push * fj * 2) / sum;
              moves++;
            }
          }
        }
      }
    }
    if (!moves) break;
  }
}

// ---------------------------------------------------------------- the files the page loads

/** IDs of the form PREFIX-123456 are stored as a number; the rest go in the text file. */
const ID_PREFIXES = ["TASK", "GRV", "REV", "FND", "ASK", "COV-LSE", "QST", "DEC", "SPC"] as const;
const ID_RE = /^(TASK|GRV|REV|FND|ASK|QST|DEC|SPC)-(\d{6})$/;
const COV_RE = /^COV-LSE-(\d{6})$/;

/** The page's own link for an ID when the text file does not name one (public/js/graph.js, hrefOf). */
export function defaultHref(id: string): string {
  const p = id.slice(0, id.indexOf("-"));
  if (p === "FND") return `/findings/${id}/`;
  if (p === "LEAD") return `/leads/${id}/`;
  if (p === "ASK" || p === "QST") return `/questions/${id}/`;
  if (id.startsWith("GRV-auto-")) return `/graveyard/#${id}`;
  return `/node/${id}/`;
}

export const GRAPH_MAGIC = 0x4d525753; // "SWRM"
export const GRAPH_VERSION = 5;

export interface EncodedGraph {
  /** gzip of the binary layout (positions, codes, links). */
  bin: Uint8Array;
  /** gzip of the JSON words (IDs, titles, states, review counts). */
  text: Uint8Array;
  links: number;
}

/**
 * graph.bin (little-endian). After the header, each array of 2- or 4-byte numbers is stored in byte planes (every
 * number's low byte, then every next byte), and IDs and link ends are stored as differences: both compress far better
 * (the data files must stay under 3 MB in all).
 *   Uint32[8]  header: magic "SWRM", format 5, N dots, L links, scale, radius, data version, 0
 *   Uint32[N]  ID code minus the previous dot's (mod 2^32). ID code: (prefix number << 24) | number for IDs
 *              PREFIX-123456; 0xFFFFFFFF when the ID is in the text file
 *   Uint32[L]  links, each stored once at its lower-numbered end, sorted by that end, then by the other end: the other
 *              end minus this end for a dot's first link, else minus the previous link's other end
 *   Uint8[L]   link type
 *   Int16[N] x, Int16[N] y   world units times scale; the specification sits round (0, 0)
 *   Uint16[N]  number of links stored at each dot
 *   Uint8[N]   kind, state (index into "states"), area, severity
 */
function planes(a: Uint32Array | Uint16Array | Int16Array): Uint8Array {
  const w = a.BYTES_PER_ELEMENT, n = a.length, src = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const out = new Uint8Array(src.length);
  for (let p = 0; p < w; p++) for (let i = 0; i < n; i++) out[p * n + i] = src[i * w + p]!;
  return out;
}

/**
 * `version` (a 32-bit number, graph-data.ts graphSummary) is written into both files and onto the page, so the page
 * draws only when all three agree (a cached file from an earlier build never pairs with the page's words).
 */
export function encodeGraph(m: GraphModel, lay: Layout, version: number): EncodedGraph {
  const N = m.ids.length;
  const idCode = new Uint32Array(N).fill(0xffffffff);
  const textIds: Record<number, string> = {};
  for (let i = 0; i < N; i++) {
    const id = m.ids[i]!;
    let mm = ID_RE.exec(id);
    if (mm) idCode[i] = ((ID_PREFIXES.indexOf(mm[1] as (typeof ID_PREFIXES)[number]) << 24) | Number(mm[2])) >>> 0;
    else if ((mm = COV_RE.exec(id))) idCode[i] = ((5 << 24) | Number(mm[1])) >>> 0;
    else textIds[i] = id;
  }
  const hrefs: Record<number, string> = {};
  for (let i = 0; i < N; i++) if (m.hrefs[i] !== defaultHref(m.ids[i]!)) hrefs[i] = m.hrefs[i]!;

  const links: [number, number, number][] = [];
  for (let e = 0; e < m.linkFrom.length; e++) {
    let a = m.linkFrom[e]!, b = m.linkTo[e]!;
    if (a === b) continue;
    if (a > b) [a, b] = [b, a];
    links.push([a, b, m.linkType[e]!]);
  }
  links.sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2]);
  const L = links.length;
  const lend = new Uint32Array(L), ltype = new Uint8Array(L), lcount = new Uint16Array(N);
  for (let k = 0; k < L; k++) {
    const [a, b, t] = links[k]!;
    const prev = links[k - 1];
    lend[k] = prev && prev[0] === a ? b - prev[1] : b - a;
    ltype[k] = t;
    if (lcount[a] === 65535) throw new Error(`graph: too many links at ${m.ids[a]}`);
    lcount[a]!++;
  }
  const idDelta = new Uint32Array(N);
  for (let i = 0; i < N; i++) idDelta[i] = (idCode[i]! - (i ? idCode[i - 1]! : 0)) >>> 0;
  // World units to Int16: coarsely quantized for compact byte-plane compression, up to 30 steps per unit.
  const scale = Math.max(1, Math.min(30, Math.floor(8000 / Math.max(1, lay.radius))));
  const xi = new Int16Array(N), yi = new Int16Array(N);
  for (let i = 0; i < N; i++) {
    xi[i] = Math.round(lay.x[i]! * scale);
    yi[i] = Math.round(lay.y[i]! * scale);
  }
  const header = new Uint32Array([GRAPH_MAGIC, GRAPH_VERSION, N, L, scale, Math.ceil(lay.radius), version >>> 0, 0]);
  const parts: ArrayBufferView[] = [header, planes(idDelta), planes(lend), ltype, planes(xi), planes(yi), planes(lcount), m.kind, m.state, m.area, m.sev];
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const raw = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    raw.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), o);
    o += p.byteLength;
  }
  const reviews: Record<number, [number, number]> = {};
  for (const [i, c] of [...m.reviews.entries()].sort((a, b) => a[0] - b[0])) reviews[i] = c;
  const cov: Record<number, [string, string[]]> = {};
  for (const [i, c] of [...m.cov.entries()].sort((a, b) => a[0] - b[0])) cov[i] = c;
  const titles = m.titles.map((title, i) => (OMIT_TITLE_KINDS.has(m.kind[i]!) ? "" : title));
  const json = JSON.stringify({ n: N, v: version >>> 0, prefixes: ID_PREFIXES, states: m.states, ids: textIds, hrefs, titles, reviews, cov });
  const textRaw = new TextEncoder().encode(json);
  // mtime 0 and no file name in the gzip header: the same model gives the same bytes.
  return {
    bin: new Uint8Array(gzipSync(raw, { level: 9 })),
    text: new Uint8Array(gzipSync(textRaw, { level: 9 })),
    links: L,
  };
}

// ---------------------------------------------------------------- the still picture

/** Dot colours of the still picture: the dark theme's (styles/graph.css, .gr-stage). */
export const STILL_PAPER = "#0E1013";
export const STILL_KIND_COLOURS: readonly string[] = [
  "#2EC4B6", // specification (the proof teal)
  "#E5574F", // accepted (--color-bad)
  "#E5574F", // under review, a ring (--color-bad)
  "#A0A6AD", // refuted or duplicate (--color-muted)
  "#63B97F", // held (--color-good)
  "#60A5FA", // open task
  "#60A5FA", // lead
  "#4A5058", // answered task (--color-spent)
  "#4A5058", // review (--color-spent)
  "#E6E4DF", // question (--color-ink)
  "#E6E4DF", // agent, a ring (--color-ink)
  "#7A8189", // code and sources (--color-graphic)
  "#4A5058", // coverage note (--color-spent)
  "#4A5058", // re-check (--color-spent)
];
/** Base radius of each kind at a scale of 0.5 px per unit (public/js/graph.js, BASE_R). */
export const BASE_R: readonly number[] = [3.4, 1.7, 2.1, 1.25, 0.95, 0.95, 0.95, 0.7, 0.7, 1.1, 3.0, 1.3, 0.7, 0.7];
/** Drawing order: finished work first (dim, small), rare and important kinds on top. */
export const DRAW_ORDER: readonly number[] = [7, 8, 12, 13, 4, 5, 6, 9, 11, 3, 2, 1, 0, 10];
const RINGS = new Set<number>([KIND.REVIEWING, KIND.AGENT]);

const hexRgb = (h: string): [number, number, number] => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

export interface StillOptions {
  width?: number;
  height?: number;
  /** Background colour, #RRGGBB (default: the dark theme's paper). */
  paper?: string;
  /** Dot colour of each kind, #RRGGBB. */
  colours?: readonly string[];
}

/** The whole swarm, no interface and no words: an RGB PNG (1600 x 1000 on the dark paper unless told otherwise). */
export function renderStill(m: GraphModel, lay: Layout, opts: StillOptions = {}): Uint8Array {
  const W = opts.width ?? 1600, H = opts.height ?? 1000, colours = opts.colours ?? STILL_KIND_COLOURS;
  const buf = new Float32Array(W * H * 3);
  const paper = hexRgb(opts.paper ?? STILL_PAPER);
  for (let p = 0; p < W * H; p++) { buf[p * 3] = paper[0]; buf[p * 3 + 1] = paper[1]; buf[p * 3 + 2] = paper[2]; }
  const sc = Math.min(W, H) / (2 * lay.radius * 1.02);
  const f = Math.min(3.6, Math.max(0.72, Math.sqrt(sc / 0.5)));
  const rgb = colours.map(hexRgb);
  const byKind: number[][] = Array.from({ length: KIND_COUNT }, () => []);
  for (let i = 0; i < m.ids.length; i++) byKind[m.kind[i]!]!.push(i);
  const blend = (px: number, py: number, c: [number, number, number], a: number) => {
    if (px < 0 || py < 0 || px >= W || py >= H || a <= 0) return;
    const o = (py * W + px) * 3;
    buf[o] = buf[o]! + (c[0] - buf[o]!) * a;
    buf[o + 1] = buf[o + 1]! + (c[1] - buf[o + 1]!) * a;
    buf[o + 2] = buf[o + 2]! + (c[2] - buf[o + 2]!) * a;
  };
  for (const k of DRAW_ORDER) {
    const ring = RINGS.has(k);
    const c = rgb[k]!;
    for (const i of byKind[k]!) {
      let r = BASE_R[k]! * f;
      if (k === KIND.ACCEPTED && m.sev[i]! >= 3) r *= 1.3;
      const cx = (lay.x[i]! * sc) + W / 2, cy = (lay.y[i]! * sc) + H / 2;
      const lw = k === KIND.AGENT ? 1.5 : Math.max(1.1, 0.5 * r);
      const reach = r + (ring ? lw : 0) + 1;
      const x0 = Math.floor(cx - reach), x1 = Math.ceil(cx + reach), y0 = Math.floor(cy - reach), y1 = Math.ceil(cy + reach);
      for (let py = y0; py <= y1; py++) {
        for (let px = x0; px <= x1; px++) {
          const d = len(px + 0.5 - cx, py + 0.5 - cy);
          let a: number;
          if (ring) a = Math.min(1, Math.max(0, lw / 2 + 0.5 - Math.abs(d - r)));
          else if (r < 0.9) {
            // Tiny dots are drawn as squares, as on the page: the overlap of the square with the pixel.
            const ox = Math.max(0, Math.min(px + 1, cx + r) - Math.max(px, cx - r));
            const oy = Math.max(0, Math.min(py + 1, cy + r) - Math.max(py, cy - r));
            a = ox * oy;
          } else a = Math.min(1, Math.max(0, r + 0.5 - d));
          blend(px, py, c, a);
        }
      }
    }
  }
  const rgb8 = new Uint8Array(W * H * 3);
  for (let p = 0; p < rgb8.length; p++) rgb8[p] = Math.max(0, Math.min(255, Math.round(buf[p]!)));
  return encodePng(rgb8, W, H);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * An 8-bit PNG. Few colours (the paper, the kinds and their soft edges), so it is written with a palette when the
 * picture has at most 256 colours, else as RGB. Each row takes the filter that leaves the smallest sum.
 */
export function encodePng(rgb: Uint8Array, W: number, H: number): Uint8Array {
  const palette = new Map<number, number>();
  for (let p = 0; p < W * H && palette.size <= 256; p++) {
    const key = (rgb[p * 3]! << 16) | (rgb[p * 3 + 1]! << 8) | rgb[p * 3 + 2]!;
    if (!palette.has(key)) palette.set(key, palette.size);
  }
  const indexed = palette.size <= 256;
  const bpp = indexed ? 1 : 3;
  const rowLen = W * bpp;
  const rows = new Uint8Array(H * rowLen);
  if (indexed) {
    for (let p = 0; p < W * H; p++) rows[p] = palette.get((rgb[p * 3]! << 16) | (rgb[p * 3 + 1]! << 8) | rgb[p * 3 + 2]!)!;
  } else rows.set(rgb);
  const out = new Uint8Array(H * (rowLen + 1));
  const cand = Array.from({ length: 5 }, () => new Uint8Array(rowLen));
  for (let y = 0; y < H; y++) {
    const cur = rows.subarray(y * rowLen, (y + 1) * rowLen);
    const prev = y ? rows.subarray((y - 1) * rowLen, y * rowLen) : new Uint8Array(rowLen);
    let best = 0, bestSum = Infinity;
    for (let ft = 0; ft < 5; ft++) {
      const c = cand[ft]!;
      let sum = 0;
      for (let x = 0; x < rowLen; x++) {
        const a = x >= bpp ? cur[x - bpp]! : 0, b = prev[x]!, cc = x >= bpp ? prev[x - bpp]! : 0;
        let pred = 0;
        if (ft === 1) pred = a;
        else if (ft === 2) pred = b;
        else if (ft === 3) pred = (a + b) >> 1;
        else if (ft === 4) {
          const pp = a + b - cc, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - cc);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : cc;
        }
        const v = (cur[x]! - pred) & 0xff;
        c[x] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) { bestSum = sum; best = ft; }
      if (indexed) break; // palette images compress best unfiltered
    }
    out[y * (rowLen + 1)] = best;
    out.set(cand[best]!, y * (rowLen + 1) + 1);
  }
  const chunks: Uint8Array[] = [];
  const chunk = (type: string, data: Uint8Array) => {
    const head = new Uint8Array(8);
    new DataView(head.buffer).setUint32(0, data.length);
    for (let i = 0; i < 4; i++) head[4 + i] = type.charCodeAt(i);
    const body = new Uint8Array(4 + data.length);
    body.set(head.subarray(4), 0);
    body.set(data, 4);
    const crc = new Uint8Array(4);
    new DataView(crc.buffer).setUint32(0, crc32(body));
    chunks.push(head.subarray(0, 4), body, crc);
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W);
  dv.setUint32(4, H);
  ihdr[8] = 8;
  ihdr[9] = indexed ? 3 : 2;
  chunks.push(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  chunk("IHDR", ihdr);
  if (indexed) {
    const plte = new Uint8Array(palette.size * 3);
    for (const [key, idx] of palette) { plte[idx * 3] = key >> 16; plte[idx * 3 + 1] = (key >> 8) & 0xff; plte[idx * 3 + 2] = key & 0xff; }
    chunk("PLTE", plte);
  }
  chunk("IDAT", new Uint8Array(deflateSync(out, { level: 9 })));
  chunk("IEND", new Uint8Array(0));
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const png = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { png.set(c, o); o += c.length; }
  return png;
}
