// The Graph page (/atlas/graph/): the build-time layout and files (site/src/lib/graph-layout.ts) and the colours of
// its dots (site/src/styles/graph.css, "graph:colours"). The site data itself is not loaded here: a small swarm made
// up for the test stands in for it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  FINISHED_LEAF_KINDS,
  GRAPH_MAGIC,
  GRAPH_VERSION,
  KIND,
  BASE_R,
  DRAW_ORDER,
  KIND_COUNT,
  NO_PATH,
  STILL_KIND_COLOURS,
  STILL_PAPER,
  defaultHref,
  encodeGraph,
  layoutGraph,
  renderStill,
  type GraphModel,
} from "../src/lib/graph-layout.ts";

// WCAG contrast ratio (as in contrast.test.ts).
const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
};
const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

/** A made-up swarm: specification sections, then chains of tasks and findings hanging off them, a few records with
 *  no path to the centre, and agents linked to some of the work. */
function model(): GraphModel {
  const ids: string[] = [], kind: number[] = [], area: number[] = [], sev: number[] = [], titles: string[] = [], centreKey: number[] = [];
  const from: number[] = [], to: number[] = [], type: number[] = [];
  const add = (id: string, k: number, key = 0) => {
    ids.push(id); kind.push(k); area.push(ids.length % 4); sev.push(k === KIND.ACCEPTED ? 3 : 0); titles.push(`Title of ${id}`); centreKey.push(key);
    return ids.length - 1;
  };
  const link = (a: number, b: number, t = 0) => { from.push(a); to.push(b); type.push(t); };
  const spec: number[] = [];
  for (let s = 0; s < 6; s++) spec.push(add(`SPC-section-${s}`, KIND.SPEC, 10 + s));
  for (let s = 1; s < spec.length; s++) link(spec[s - 1]!, spec[s]!);
  let n = 0;
  for (const sp of spec) {
    for (let c = 0; c < 5; c++) {
      const task = add(`TASK-${String(++n).padStart(6, "0")}`, KIND.OPEN);
      link(sp, task);
      const f = add(`FND-${String(n).padStart(6, "0")}`, c % 2 ? KIND.ACCEPTED : KIND.REVIEWING);
      link(task, f);
      const g = add(`GRV-${String(n).padStart(6, "0")}`, KIND.HELD);
      link(f, g, 2);
    }
  }
  const alone: number[] = [];
  for (let a = 0; a < 4; a++) alone.push(add(`LEAD-${String(a + 1).padStart(6, "0")}`, KIND.LEAD));
  link(alone[0]!, alone[1]!);
  const agent = add("AGT-tester", KIND.AGENT);
  for (let k = 0; k < 10; k++) link(agent, 6 + k * 3 + 1, 1);
  const N = ids.length;
  return {
    ids,
    kind: Uint8Array.from(kind),
    state: new Uint8Array(N),
    area: Uint8Array.from(area),
    sev: Uint8Array.from(sev),
    states: ["open"],
    titles,
    hrefs: ids.map((id) => (id.startsWith("AGT-") ? "/people/tester/" : defaultHref(id))),
    centreKey: Float64Array.from(centreKey),
    linkFrom: Int32Array.from(from),
    linkTo: Int32Array.from(to),
    linkType: Uint8Array.from(type),
    reviews: new Map([[7, [3, 0]]]),
    cov: new Map(),
  };
}

describe("graph layout", () => {
  const m = model();
  const lay = layoutGraph(m, { iterations: 60 });
  const r = (i: number) => Math.hypot(lay.x[i]!, lay.y[i]!);
  const byHop = (h: number) => m.ids.map((_, i) => i).filter((i) => lay.hop[i] === h && m.kind[i] !== KIND.AGENT);

  it("puts the specification at the centre and every other dot further out the more link-steps it is from it", () => {
    const centre = byHop(0);
    expect(centre.every((i) => m.kind[i] === KIND.SPEC)).toBe(true);
    expect(centre).toHaveLength(6);
    const mean = (xs: number[]) => xs.reduce((s, i) => s + r(i), 0) / xs.length;
    expect(Math.max(...centre.map(r))).toBeLessThan(Math.min(...byHop(1).map(r)));
    expect(mean(byHop(1))).toBeLessThan(mean(byHop(2)));
    expect(mean(byHop(2))).toBeLessThan(mean(byHop(3)));
    // Records with no path to the specification make the outer ring.
    const lost = byHop(NO_PATH);
    expect(lost).toHaveLength(4);
    expect(Math.min(...lost.map(r))).toBeGreaterThan(Math.max(...byHop(3).map(r)));
    for (let i = 0; i < m.ids.length; i++) expect(r(i)).toBeLessThanOrEqual(lay.radius + 1e-9);
  });

  it("gives the same layout whether helper threads share the force layout or not", () => {
    const helped = layoutGraph(model(), { iterations: 60, threads: 2 });
    expect(helped.threads).toBe(2);
    expect(lay.threads).toBe(0);
    expect(Buffer.from(helped.x.buffer).equals(Buffer.from(lay.x.buffer))).toBe(true);
    expect(Buffer.from(helped.y.buffer).equals(Buffer.from(lay.y.buffer))).toBe(true);
  });

  it("is deterministic: the same records give the same bytes", () => {
    const again = layoutGraph(model(), { iterations: 60 });
    expect(Buffer.from(again.x.buffer).equals(Buffer.from(lay.x.buffer))).toBe(true);
    expect(Buffer.from(again.y.buffer).equals(Buffer.from(lay.y.buffer))).toBe(true);
    const a = encodeGraph(m, lay, 7), b = encodeGraph(model(), again, 7);
    expect(Buffer.from(a.bin).equals(Buffer.from(b.bin))).toBe(true);
    expect(Buffer.from(a.text).equals(Buffer.from(b.text))).toBe(true);
  });
});

describe("graph files", () => {
  const m = model();
  const lay = layoutGraph(m, { iterations: 30 });
  // A data version with the top bit set: stored and read back as an unsigned 32-bit number.
  const VERSION = 0xdeadbeef;
  const enc = encodeGraph(m, lay, VERSION);
  const raw = gunzipSync(enc.bin);
  const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const head = new Uint32Array(buf, 0, 8);
  const N = head[2]!, L = head[3]!, S = head[4]!;
  const text = JSON.parse(gunzipSync(enc.text).toString("utf8")) as { n: number; v: number; prefixes: string[]; ids: Record<string, string>; hrefs: Record<string, string>; titles: string[]; reviews: Record<string, [number, number]> };

  it("reads back: header, IDs, links, positions and codes (the layout public/js/graph.js reads)", () => {
    expect(head[0]).toBe(GRAPH_MAGIC);
    expect(head[1]).toBe(GRAPH_VERSION);
    expect(GRAPH_VERSION).toBe(5);
    expect(N).toBe(m.ids.length);
    expect(L).toBe(m.linkFrom.length);
    expect(text.n).toBe(N);
    // The data version, in both files (the page draws only when they and its own data-version agree).
    expect(head[6]).toBe(VERSION);
    expect(text.v).toBe(VERSION);
    expect(head[7]).toBe(0);
    // The same steps as public/js/graph.js: byte planes back to numbers, differences back to values.
    const u8 = new Uint8Array(buf);
    let o = 32;
    const unplane = (n: number, w: number) => {
      const out = new Uint8Array(n * w);
      for (let p = 0; p < w; p++) for (let q = 0; q < n; q++) out[q * w + p] = u8[o + p * n + q]!;
      o += n * w;
      return out.buffer;
    };
    const idCode = new Uint32Array(unplane(N, 4));
    for (let i = 1; i < N; i++) idCode[i]! += idCode[i - 1]!;
    const lend = new Uint32Array(unplane(L, 4));
    const ltype = u8.subarray(o, o + L); o += L;
    const xs = new Int16Array(unplane(N, 2));
    const ys = new Int16Array(unplane(N, 2));
    const lcount = new Uint16Array(unplane(N, 2));
    const kind = u8.subarray(o, o + N);
    expect(o + N * 4).toBe(raw.byteLength);
    expect(raw.byteLength).toBe(32 + N * 14 + L * 5);
    // The model's IDs include one the binary cannot code, so the differences wrap round 2^32 at least once.
    expect([...idCode].some((c) => c === 0xffffffff)).toBe(true);
    const idOf = (i: number) => {
      const c = idCode[i]!;
      return c === 0xffffffff ? text.ids[i]! : `${text.prefixes[c >>> 24]}-${String(c & 0xffffff).padStart(6, "0")}`;
    };
    for (let i = 0; i < N; i++) {
      expect(idOf(i)).toBe(m.ids[i]);
      expect(kind[i]).toBe(m.kind[i]);
      expect(Math.abs(xs[i]! / S - lay.x[i]!)).toBeLessThanOrEqual(0.5 / S + 1e-9);
      expect(Math.abs(ys[i]! / S - lay.y[i]!)).toBeLessThanOrEqual(0.5 / S + 1e-9);
      expect(text.hrefs[i] ?? defaultHref(idOf(i))).toBe(m.hrefs[i]);
    }
    // Every link once, at its lower end.
    const seen = new Set<string>();
    for (let i = 0, k = 0; i < N; i++) {
      for (let j = 0, b = i; j < lcount[i]!; j++, k++) {
        b += lend[k]!;
        expect(b).toBeGreaterThan(i);
        expect(b).toBeLessThan(N);
        seen.add(`${i}:${b}:${ltype[k]}`);
      }
    }
    expect(seen.size).toBe(L);
    for (let e = 0; e < m.linkFrom.length; e++) {
      const a = Math.min(m.linkFrom[e]!, m.linkTo[e]!), b = Math.max(m.linkFrom[e]!, m.linkTo[e]!);
      expect(seen.has(`${a}:${b}:${m.linkType[e]}`)).toBe(true);
    }
    expect(text.reviews["7"]).toEqual([3, 0]);
    for (let i = 0; i < N; i++) {
      if (FINISHED_LEAF_KINDS.has(m.kind[i]!)) expect(text.titles[i], m.ids[i]).toBe("");
      else expect(text.titles[i], m.ids[i]).toBe(m.titles[i]);
    }
  });

  it("binary-encodes 6-digit QST/DEC/SPC IDs and maps defaultHref cleanly", () => {
    const ids = ["SPC-000001", "QST-000002", "DEC-000003", "ASK-000004", "TASK-000005", "GRV-000006", "REV-000007", "GRV-auto-FND-000001"];
    const kinds = [KIND.SPEC, KIND.OPEN, KIND.REVIEW, KIND.QUESTION, KIND.ANSWERED, KIND.HELD, KIND.REVIEW, KIND.HELD];
    const small: GraphModel = {
      ids,
      kind: Uint8Array.from(kinds),
      state: new Uint8Array(ids.length),
      area: new Uint8Array(ids.length),
      sev: new Uint8Array(ids.length),
      states: ["open"],
      titles: ids.map((id) => `Title of ${id}`),
      hrefs: ids.map(defaultHref),
      centreKey: new Float64Array(ids.length),
      linkFrom: Int32Array.from([0, 0]),
      linkTo: Int32Array.from([1, 2]),
      linkType: Uint8Array.from([0, 2]),
      reviews: new Map(),
      cov: new Map(),
    };
    const smallLay = layoutGraph(small, { iterations: 10 });
    const encoded = encodeGraph(small, smallLay, 42);
    const decodedText = JSON.parse(gunzipSync(encoded.text).toString("utf8")) as {
      ids: Record<string, string>;
      hrefs: Record<string, string>;
      titles: string[];
    };
    // Only GRV-auto-FND-000001 falls back to text.ids; all 6-digit SPC/QST/DEC/ASK/TASK/GRV/REV are binary-coded.
    expect(Object.values(decodedText.ids)).toEqual(["GRV-auto-FND-000001"]);
    expect(decodedText.hrefs).toEqual({});
    expect(defaultHref("QST-000002")).toBe("/questions/QST-000002/");
    expect(defaultHref("ASK-000004")).toBe("/questions/ASK-000004/");
    expect(defaultHref("DEC-000003")).toBe("/node/DEC-000003/");
    expect(defaultHref("TASK-000005")).toBe("/node/TASK-000005/");
    expect(defaultHref("GRV-000006")).toBe("/node/GRV-000006/");
    expect(defaultHref("REV-000007")).toBe("/node/REV-000007/");
    expect(defaultHref("GRV-auto-FND-000001")).toBe("/graveyard/#GRV-auto-FND-000001");
    expect(decodedText.titles[0]).toBe("Title of SPC-000001");
    expect(decodedText.titles[1]).toBe("Title of QST-000002");
    expect(decodedText.titles[2]).toBe("");
    expect(decodedText.titles[3]).toBe("Title of ASK-000004");
    expect(decodedText.titles[4]).toBe("");
    expect(decodedText.titles[5]).toBe("");
    expect(decodedText.titles[6]).toBe("");
  });

  it("the still picture is a PNG of the asked size", () => {
    const png = renderStill(m, lay, { width: 320, height: 200 });
    expect(Buffer.from(png.subarray(0, 8)).toString("hex")).toBe("89504e470d0a1a0a");
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(Buffer.from(png.subarray(12, 16)).toString("latin1")).toBe("IHDR");
    expect(dv.getUint32(16)).toBe(320);
    expect(dv.getUint32(20)).toBe(200);
    // It holds dots: not one flat colour.
    let idat = Buffer.alloc(0);
    for (let p = 8; p < png.length;) {
      const n = dv.getUint32(p), t = Buffer.from(png.subarray(p + 4, p + 8)).toString("latin1");
      if (t === "IDAT") idat = Buffer.concat([idat, Buffer.from(png.subarray(p + 8, p + 8 + n))]);
      p += 12 + n;
    }
    expect(new Set(inflateSync(idat)).size).toBeGreaterThan(3);
  });
});

describe("the still picture and the drawn one agree (lib/graph-layout.ts and public/js/graph.js)", () => {
  // The still picture (the homepage tile, the Graph with scripts off) is drawn at build time; the live one in the
  // browser. Both size the dots and stack the kinds the same way: graph.js keeps its own copy of each table.
  const js = readFileSync(join(__dirname, "../public/js/graph.js"), "utf8");
  const table = (name: string) => {
    const m = new RegExp(`const ${name} = \\[([^\\]]*)\\];`).exec(js);
    expect(m, `const ${name} in graph.js`).not.toBeNull();
    return m![1]!.split(",").map((x) => Number(x.trim()));
  };
  it("dot sizes: graph.js BASE_R is graph-layout's BASE_R", () => {
    expect(table("BASE_R")).toEqual([...BASE_R]);
    expect(BASE_R).toHaveLength(KIND_COUNT);
  });
  it("draw order: graph.js ORDER is graph-layout's DRAW_ORDER, every kind once", () => {
    expect(table("ORDER")).toEqual([...DRAW_ORDER]);
    expect([...DRAW_ORDER].sort((a, b) => a - b)).toEqual(Array.from({ length: KIND_COUNT }, (_, k) => k));
  });
});

describe("graph colours (styles/graph.css, graph:colours), both themes", () => {
  const css = readFileSync(join(__dirname, "../src/styles/graph.css"), "utf8");
  const global = readFileSync(join(__dirname, "../src/styles/global.css"), "utf8");
  const tokens = (name: string) => {
    const m = global.match(new RegExp(`/\\* tokens:${name} \\*/([\\s\\S]*?)/\\* end tokens:${name} \\*/`))!;
    return Object.fromEntries([...m[1]!.matchAll(/--color-([a-z-]+):\s*(#[0-9A-Fa-f]{6})/g)].map((x) => [x[1]!, x[2]!]));
  };
  const block = css.match(/\/\* graph:colours([\s\S]*?)\/\* end graph:colours \*\//)![1]!;
  const decls = (sel: RegExp) => Object.fromEntries([...(block.match(sel)?.[1] ?? "").matchAll(/--([a-z]\d+):\s*([^;]+);/g)].map((x) => [x[1]!, x[2]!.trim()]));
  const dark = decls(/\.gr-stage \{([\s\S]*?)\n {2}\}/);
  const lightOver = decls(/\[data-theme="light"\] \.gr-stage \{([^}]*)\}/);
  const resolve = (v: string, t: Record<string, string>) => (v.startsWith("var(--color-") ? t[v.slice(12, -1)]! : v);
  // Finished work (answered tasks, reviews, coverage notes, re-checks) is dim grey by design: the background that
  // open work and findings stand out against. It is told apart by the key and the card, not by its contrast.
  const DIM = new Set([KIND.ANSWERED, KIND.REVIEW, KIND.COVERAGE, KIND.RECHECK].map(String));

  for (const theme of ["dark", "light"] as const) {
    const t = tokens(theme);
    const colours = theme === "dark" ? dark : { ...dark, ...lightOver };
    it(`${theme}: every kind, area and link has a colour, and each is >= 3:1 on the paper (finished work aside)`, () => {
      for (let k = 0; k < KIND_COUNT; k++) expect(colours[`k${k}`], `k${k}`).toBeDefined();
      for (const [name, v] of Object.entries(colours)) {
        const hex = resolve(v, t);
        expect(hex, name).toMatch(/^#[0-9A-Fa-f]{6}$/);
        if (name.startsWith("k") && DIM.has(name.slice(1))) continue;
        expect(ratio(hex, t.paper!), `${name} ${hex} on ${t.paper}`).toBeGreaterThanOrEqual(3);
      }
    });
  }

  it("the still picture uses the dark theme's colours", () => {
    const t = tokens("dark");
    expect(STILL_PAPER.toLowerCase()).toBe(t.paper!.toLowerCase());
    for (let k = 0; k < KIND_COUNT; k++) expect(STILL_KIND_COLOURS[k]!.toLowerCase(), `k${k}`).toBe(resolve(dark[`k${k}`]!, t).toLowerCase());
  });
});
