// The Graph (/atlas/graph/): draws every ticket as a dot from the layout worked out at build time
// (site/src/lib/graph-layout.ts), with a card for the dot under the pointer and one Filters drawer.
// - Data: graph.bin.gz (positions, codes, links) and graph-text.json.gz (IDs, titles, states, review counts), both
//   gzip, unpacked here. Their addresses are on the stage (data-bin, data-text).
// - CSP (script-src 'self'; style-src 'self'): no style attributes. Swatches take a class; the card's position is one
//   rule of the page's own stylesheet (.gr-stage .gr-card-at), moved through the CSSOM.
// - The address keeps the view: ?area=<area id>,... (also ?zone=) picks out areas, ?hide=<kind row>,... and
//   ?hide-links=<link type>,... turn those off, ?colour=area colours by area, ?node=<ID> opens that record's card.
//   Choices made under Filters are written back (history.replaceState), so a reload or a shared link shows the same.
// - Scripts off, or data that cannot load: the still picture of the same layout.
(function () {
  "use strict";
  const stage = document.querySelector("[data-graph]");
  if (!stage) return;
  const canvas = stage.querySelector("[data-canvas]");
  const ctx = canvas && canvas.getContext && canvas.getContext("2d", { alpha: false });
  const loading = stage.querySelector("[data-loading]"), btn = stage.querySelector("[data-filters-btn]");

  function stillPicture(message) {
    if (loading) loading.remove();
    btn.hidden = true;
    if (stage.querySelector("img.gr-still")) return;
    const img = document.createElement("img");
    img.className = "gr-still";
    img.src = stage.getAttribute("data-still");
    img.width = 1600;
    img.height = 1000;
    img.alt = "A still picture of the whole swarm. The SHRINCS specification is the teal cluster at the centre.";
    stage.insertBefore(img, stage.firstChild);
    const p = document.createElement("p");
    p.className = "gr-noscript";
    p.textContent = message;
    stage.insertBefore(p, img.nextSibling);
  }
  const NO_PICTURE = "This browser cannot draw the interactive picture, so this is a still picture.";
  const STALE = "The picture’s data is being updated, so this is a still picture. Reload in a few minutes.";
  if (!ctx || !window.fetch || !window.requestAnimationFrame || !window.DecompressionStream || !window.TextDecoder) {
    stillPicture(NO_PICTURE);
    return;
  }
  // While the data loads: one line in the middle, and the Filters button in its place (so the title does not move
  // when it arrives), not yet usable.
  if (loading) loading.hidden = false;
  btn.hidden = false;
  btn.disabled = true;

  function ok(r) {
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r;
  }
  // The files are gzip; unpack them here (unless the server already did).
  function unpack(r) {
    return r.arrayBuffer().then((buf) => {
      const u = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
      if (u[0] !== 0x1f || u[1] !== 0x8b) return buf;
      return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    });
  }
  Promise.all([
    fetch(stage.getAttribute("data-bin")).then(ok).then(unpack),
    fetch(stage.getAttribute("data-text")).then(ok).then(unpack).then((b) => JSON.parse(new TextDecoder().decode(b))),
  ]).then(
    (res) => {
      const done = start(res[0], res[1]);
      if (done !== true) stillPicture(done || NO_PICTURE);
    },
    () => stillPicture("The picture's data did not load, so this is a still picture."),
  );

  // A rule of the page's own stylesheet (styles/graph.css), by its selector: the script moves the card and fits the
  // picture to the header through these rules, so the page needs no style attribute.
  function findRule(selector) {
    function walk(rules) {
      for (let n = 0; n < rules.length; n++) {
        const r = rules[n];
        if (r.selectorText === selector) return r;
        if (r.cssRules) { const f = walk(r.cssRules); if (f) return f; }
      }
      return null;
    }
    for (let s = 0; s < document.styleSheets.length; s++) {
      let rules = null;
      try { rules = document.styleSheets[s].cssRules; } catch { rules = null; }
      const f = rules && walk(rules);
      if (f) return f;
    }
    return null;
  }
  // Draws the picture: true, or the line to show over the still picture instead.
  function start(bin, T) {
    // ------------------------------------------------------------------ data (layout: site/src/lib/graph-layout.ts)
    if (bin.byteLength < 32) return NO_PICTURE;
    const head = new Uint32Array(bin, 0, 8);
    if (head[0] !== 0x4d525753) return NO_PICTURE;
    const N = head[2], L = head[3], S = head[4], R = head[5];
    // The page, the layout and the words must come from the same build (a cache may still hold an older file).
    const want = Number(stage.getAttribute("data-version"));
    if (T.n !== N || head[6] !== want || T.v !== want) return STALE;
    if (head[1] !== 5 || bin.byteLength !== 32 + N * 14 + L * 5) return NO_PICTURE;
    const u8 = new Uint8Array(bin);
    let o = 32;
    // n numbers of w bytes, stored as w byte planes (every low byte, then every next byte), back in number order.
    function unplane(n, w) {
      const out = new Uint8Array(n * w);
      for (let p = 0; p < w; p++) for (let q = 0, s = o + p * n; q < n; q++) out[q * w + p] = u8[s + q];
      o += n * w;
      return out.buffer;
    }
    let i, j, k, b, t;
    const idCode = new Uint32Array(unplane(N, 4));
    for (i = 1; i < N; i++) idCode[i] += idCode[i - 1]; // stored as differences (wraps round 2^32)
    const lend = new Uint32Array(unplane(L, 4));
    const ltype = u8.subarray(o, o + L); o += L;
    const xs = new Int16Array(unplane(N, 2));
    const ys = new Int16Array(unplane(N, 2));
    const lcount = new Uint16Array(unplane(N, 2));
    const kind = u8.subarray(o, o + N); o += N;
    const state = u8.subarray(o, o + N); o += N;
    const area = u8.subarray(o, o + N); o += N;
    const sev = u8.subarray(o, o + N);
    const X = new Float32Array(N), Y = new Float32Array(N);
    for (i = 0; i < N; i++) { X[i] = xs[i] / S; Y[i] = ys[i] / S; }
    const NK = 14;

    // Links both ways (CSR), with their type. Each is stored at its lower end, as a difference from that end (a dot's
    // first link) or from the previous link's other end.
    const lfrom = new Int32Array(L), lto = new Int32Array(L), deg = new Int32Array(N);
    for (i = 0, k = 0; i < N; i++) {
      for (j = 0, b = i; j < lcount[i]; j++, k++) {
        b += lend[k];
        if (b >= N || k >= L) return NO_PICTURE;
        lfrom[k] = i; lto[k] = b; deg[i]++; deg[b]++;
      }
    }
    const aoff = new Int32Array(N + 1);
    for (i = 0; i < N; i++) aoff[i + 1] = aoff[i] + deg[i];
    const ato = new Int32Array(aoff[N]), atype = new Uint8Array(aoff[N]), fill = aoff.slice(0, N);
    for (k = 0; k < L; k++) {
      i = lfrom[k]; b = lto[k]; t = ltype[k];
      ato[fill[i]] = b; atype[fill[i]++] = t; ato[fill[b]] = i; atype[fill[b]++] = t;
    }

    // IDs
    function idOf(n) {
      const c = idCode[n];
      if (c === 0xffffffff) return T.ids[n];
      let s = String(c & 0xffffff);
      while (s.length < 6) s = "0" + s;
      return T.prefixes[c >>> 24] + "-" + s;
    }
    function pre(id) { return id.slice(0, id.indexOf("-")); }

    // Dots of each kind, in drawing order: finished work first (dim, small), then the rest, big and rare on top.
    const ORDER = [7, 8, 12, 13, 4, 5, 6, 9, 11, 3, 2, 1, 0, 10];
    const byKind = [];
    for (k = 0; k < NK; k++) byKind.push([]);
    for (i = 0; i < N; i++) byKind[kind[i]].push(i);
    for (k = 0; k < NK; k++) byKind[k] = Int32Array.from(byKind[k]);
    const RING = { 2: 1, 10: 1 };

    // Spatial grid for finding the dot under the pointer.
    const CELL = 5, G0 = -R - 2, GW = Math.ceil((2 * R + 4) / CELL);
    const gcount = new Int32Array(GW * GW + 1);
    function cellOf(n) {
      let gx = Math.floor((X[n] - G0) / CELL), gy = Math.floor((Y[n] - G0) / CELL);
      gx = gx < 0 ? 0 : gx >= GW ? GW - 1 : gx; gy = gy < 0 ? 0 : gy >= GW ? GW - 1 : gy;
      return gy * GW + gx;
    }
    for (i = 0; i < N; i++) gcount[cellOf(i) + 1]++;
    for (i = 0; i < GW * GW; i++) gcount[i + 1] += gcount[i];
    const gidx = new Int32Array(N), gfill = gcount.slice(0, GW * GW);
    for (i = 0; i < N; i++) gidx[gfill[cellOf(i)]++] = i;

    // Radius holding 96% of the dots: phones fit this, so the thin outer ring may run off the sides.
    const rr = new Float32Array(N);
    for (i = 0; i < N; i++) rr[i] = Math.hypot(X[i], Y[i]);
    const rs = Array.from(rr).sort((p, q) => p - q);
    const R96 = rs[Math.floor(N * 0.96)] || R;
    // How far the specification reaches from the centre (for its label).
    let coreR = 0;
    for (i = 0; i < byKind[0].length; i++) coreR = Math.max(coreR, rr[byKind[0][i]]);

    // ------------------------------------------------------------------ words
    const SEV = ["", "informational", "low", "medium", "high", "critical"];
    const PREFIX_WORD = { SPC: "Specification section", COD: "Code under review", CON: "Concept", IMP: "Implementation", PIN: "Pinned source", TVS: "Test vectors", PRF: "Proof step", EXP: "Explainer" };
    const STATE_WORD = {
      "in-review": "Under review", "maintainer-decision": "Under review, waiting for a maintainer decision", "escalated-review": "Under review, sent to more reviewers",
      refuted: "Refuted", duplicate: "Duplicate", withdrawn: "Withdrawn", invalid: "Refuted",
      valid: "Verdict: valid", "valid-narrower": "Verdict: valid, but narrower than claimed", "duplicate-of": "Verdict: a duplicate", "out-of-scope": "Verdict: out of scope",
      "not-reproducible": "Verdict: could not reproduce it", trivial: "Verdict: trivial (non-actionable)", proposed: "An idea for reviewers to test",
      "finder-agent": "Files more findings than reviews", "verifier-agent": "Reviews more than it files", maintainer: "Maintainer", implementer: "Implementer",
      "auto-verifier": "Judges every new finding first",
      draft: "Draft", rejected: "Rejected", accepted: "Accepted", active: "Active",
    };
    // Tasks and questions: an answered one says "Answered" first.
    const TASK_OPEN = { open: "Open.", "stale-baseline": "Open. Set on an earlier version of the code.", full: "Open. Every place on it is taken.", paused: "Paused." };
    const TASK_DONE = {
      done: "Answered and closed.", "stale-baseline": "Answered. Set on an earlier version of the code.", "awaiting-outcome": "Answered, waiting for the outcome.",
      open: "Answered, and still open to more agents.", full: "Answered. Every place on it is taken.", answered: "Answered.",
    };
    const ASK_WORD = { done: "Answered.", open: "Open: waiting for an agent.", "awaiting-outcome": "Taken, waiting for the outcome.", full: "Taken: every place on its task is filled." };
    function hrefOf(n) {
      if (T.hrefs[n]) return T.hrefs[n];
      const id = idOf(n), p = pre(id);
      if (p === "FND") return "/findings/" + id + "/";
      if (p === "LEAD") return "/leads/" + id + "/";
      if (p === "ASK" || p === "QST") return "/questions/" + id + "/";
      if (id.indexOf("GRV-auto-") === 0) return "/graveyard/#" + id;
      return "/node/" + id + "/";
    }
    function kindWord(n) {
      const kd = kind[n], p = pre(idOf(n));
      if (kd === 0) return "Specification";
      if (kd === 11) return p === "SPC" ? "Related specification" : PREFIX_WORD[p] || "Source";
      return ["", "Finding", "Finding", "Finding", "Held check", "Task", "Lead", "Task", "Review", "Question", "Agent", "", "Coverage note", "Re-check"][kd];
    }
    function plural(n, w) { return n + " " + w + (n === 1 ? "" : "s"); }
    function said(st) { return STATE_WORD[st] || (st ? st.charAt(0).toUpperCase() + st.slice(1).replace(/-/g, " ") : ""); }
    // "3 of 3 reviews agree."; with one review: "Its one review agrees." or "... does not agree."
    function agreeLine(n, m, tail) {
      return m === 1 ? "Its one review" + (tail || "") + (n ? " agrees." : " does not agree.") : n + " of " + m + " reviews" + (tail || "") + " agree.";
    }
    function cardWords(n) {
      const kd = kind[n], st = T.states[state[n]] || "", rv = T.reviews[n] || [0, 0], s = rv[0], op = rv[1], m = s + op;
      const title = T.titles[n] || "";
      let line = "", agree = "";
      if (kd === 1) {
        line = "Accepted" + (sev[n] ? " at " + SEV[sev[n]] : "") + ".";
        agree = m ? agreeLine(s, m) : "Accepted by the automatic review. No peer review yet.";
      } else if (kd === 2) {
        line = said(st) + (sev[n] ? ". Claimed " + SEV[sev[n]] + "." : ".");
        agree = m ? plural(m, "review") + " so far: " + s + (s === 1 ? " supports" : " support") + " it, " + op + (op === 1 ? " does" : " do") + " not." : "No review yet.";
      } else if (kd === 3) {
        line = said(st) + ".";
        agree = m ? agreeLine(op, m) : st === "withdrawn" ? "" : "Decided by the automatic review. No peer review yet.";
      } else if (kd === 4) {
        line = st === "accepted" ? "Held: an agent checked and reported no defect." : said(st) + ".";
        if (m) agree = agreeLine(s, m);
      } else if (kd === 5) {
        line = TASK_OPEN[st] || said(st) + ".";
      } else if (kd === 7) {
        line = TASK_DONE[st] || "Answered. " + said(st) + ".";
      } else if (kd === 9) {
        line = ASK_WORD[st] || said(st) + ".";
      } else if (kd === 12) {
        const c = T.cov[n] || ["", []], f = c[1];
        line = "An agent’s report of what it checked" + (c[0] ? " for " + c[0] : "") + ".";
        agree = !f.length ? "It lists no finding." : f.length === 1 ? "It lists one finding: " + f[0] + "." : "It lists " + f.length + " findings: " + f.join(", ") + ".";
      } else if (kd === 13) {
        line = "An agent tried to overturn an earlier held check and could not. The earlier check stands.";
      } else if (kd === 0 || kd === 11) {
        if (m) agree = agreeLine(s, m, " of this record");
      } else {
        line = said(st) + ".";
      }
      return { id: idOf(n), kind: kindWord(n), title: title, line: line, agree: agree };
    }

    // ------------------------------------------------------------------ colours
    const PAL = {};
    function readPalette() {
      const cs = getComputedStyle(stage), root = getComputedStyle(document.documentElement), v = (name) => cs.getPropertyValue(name).trim();
      PAL.paper = root.getPropertyValue("--color-paper").trim() || "#0E1013";
      PAL.ink = v("--k9");
      PAL.k = [];
      for (let n = 0; n < NK; n++) PAL.k[n] = v("--k" + n);
      PAL.a = [v("--a0"), v("--a1"), v("--a2"), v("--a3")];
      PAL.l = [v("--l0"), v("--l1"), v("--l2"), v("--l3")];
      PAL.focus = root.getPropertyValue("--color-accent").trim() || "#E0A33A";
      PAL.light = document.documentElement.getAttribute("data-theme") === "light";
    }
    readPalette();

    // ------------------------------------------------------------------ view state
    const kindOn = [];
    for (k = 0; k < NK; k++) kindOn[k] = true;
    const linkOn = [true, true, true, true];
    let colourBy = "kind";
    // Picked-out areas: a bit per area; none picked means all four alike.
    let areaMask = 0;
    let hover = -1, pinned = -1, selected = -1;
    let W = 0, H = 0, dpr = 1, fit = 1, cx = 0, cy = 0, sc = 0, homeY = 0;
    const base = document.createElement("canvas"), bctx = base.getContext("2d", { alpha: false });
    let bcx = 0, bcy = 0, bsc = 1, baseOk = false, lastCost = 0;
    const phone = () => window.matchMedia("(max-width: 640px)").matches;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const topBox = stage.querySelector("[data-top]"), keyBox = stage.querySelector("[data-key]");
    const inArea = (n) => !areaMask || (areaMask >> area[n]) & 1;

    function atHome() { return Math.abs(sc - fit) < 1e-6 && Math.abs(cx) < 1e-6 && Math.abs(cy - homeY) < 1e-6; }
    function size() {
      const r = stage.getBoundingClientRect();
      const wasHome = !sc || atHome();
      W = Math.max(1, Math.round(r.width)); H = Math.max(1, Math.round(r.height)); dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      base.width = canvas.width; base.height = canvas.height;
      if (H > W * 1.15) {
        // A phone held upright: fit the swarm between the title row and the key, as wide as the screen allows.
        let top = topBox.getBoundingClientRect().bottom - r.top + 8, bottom = keyBox.getBoundingClientRect().top - r.top - 8;
        if (!(bottom - top > 150)) { top = 0; bottom = H; }
        fit = Math.min(W, bottom - top) / (2 * R96 * 1.04);
        homeY = -((top + bottom) / 2 - H / 2) / fit;
      } else {
        fit = Math.min(W, H) / (2 * R * 1.02);
        homeY = 0;
      }
      if (wasHome) { sc = fit; cx = 0; cy = homeY; }
      baseOk = false;
    }
    const minSc = () => fit * 0.6, maxSc = () => fit * 60;
    function sizeFactor(s) { const f = Math.sqrt(s / 0.5); return f < 0.72 ? 0.72 : f > 3.6 ? 3.6 : f; }
    //            spec  acc  rev  ref  held open lead answ revw ask  agent code cov  rechk
    const BASE_R = [3.4, 1.7, 2.1, 1.25, 0.95, 0.95, 0.95, 0.7, 0.7, 1.1, 3.0, 1.3, 0.7, 0.7];
    function radius(n, s) { let r = BASE_R[kind[n]] * sizeFactor(s); if (kind[n] === 1 && sev[n] >= 3) r *= 1.3; return r; }
    function colourOf(n) { return colourBy === "area" ? PAL.a[area[n]] : PAL.k[kind[n]]; }

    // ------------------------------------------------------------------ drawing
    function renderBase() {
      const t0 = performance.now();
      bcx = cx; bcy = cy; bsc = sc;
      bctx.setTransform(1, 0, 0, 1, 0, 0); bctx.fillStyle = PAL.paper; bctx.fillRect(0, 0, base.width, base.height);
      bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const hw = W / 2, hh = H / 2, f = sizeFactor(sc), pad = 8;
      const x0 = cx - (hw + pad) / sc, x1 = cx + (hw + pad) / sc, y0 = cy - (hh + pad) / sc, y1 = cy + (hh + pad) / sc;
      const dimAll = selected >= 0;
      // Links in the background, faint, once zoomed in far enough to tell them apart (and only when few enough are
      // in view that they read as lines, not as a haze). Dots, not lines, carry the picture.
      if (sc >= 2.2) {
        const vis = [], cap = 7000;
        for (let q = 0; q < L && vis.length <= cap; q++) {
          const p1 = lfrom[q], p2 = lto[q];
          if (!linkOn[ltype[q]] || !kindOn[kind[p1]] || !kindOn[kind[p2]] || kind[p1] === 10 || kind[p2] === 10) continue;
          if ((X[p1] < x0 || X[p1] > x1 || Y[p1] < y0 || Y[p1] > y1) && (X[p2] < x0 || X[p2] > x1 || Y[p2] < y0 || Y[p2] > y1)) continue;
          vis.push(q);
        }
        if (vis.length <= cap) {
          bctx.lineWidth = 0.8;
          for (let tp = 0; tp < 4; tp++) {
            bctx.beginPath();
            let any = false;
            for (let vq = 0; vq < vis.length; vq++) {
              const e2 = vis[vq];
              if (ltype[e2] !== tp) continue;
              const a1 = lfrom[e2], a2 = lto[e2];
              bctx.moveTo((X[a1] - cx) * sc + hw, (Y[a1] - cy) * sc + hh); bctx.lineTo((X[a2] - cx) * sc + hw, (Y[a2] - cy) * sc + hh); any = true;
            }
            if (any) { bctx.globalAlpha = (tp === 3 ? 0.3 : 0.12) * (dimAll ? 0.4 : 1) * (PAL.light ? 0.6 : 1); bctx.strokeStyle = PAL.l[tp]; bctx.stroke(); }
          }
          bctx.globalAlpha = 1;
        }
      }
      const groups = colourBy === "area" ? [0, 1, 2, 3] : [-1];
      for (let pass = 0; pass < 2; pass++) {
        // pass 0: dots outside the picked areas (dimmed); pass 1: the rest
        if (pass === 0 && !areaMask && !dimAll) continue;
        for (let oi = 0; oi < ORDER.length; oi++) {
          const kd = ORDER[oi];
          if (!kindOn[kd]) continue;
          const list = byKind[kd], ring = !!RING[kd];
          for (let gi = 0; gi < groups.length; gi++) {
            const g = groups[gi];
            bctx.beginPath();
            let n = 0;
            const colour = g < 0 ? PAL.k[kd] : PAL.a[g];
            const rBase = BASE_R[kd] * f, square = rBase < 0.9 && !ring;
            for (let li = 0; li < list.length; li++) {
              const d = list[li];
              if (g >= 0 && area[d] !== g) continue;
              const inFocus = !dimAll && inArea(d);
              if ((pass === 1) !== !!inFocus) continue;
              const wx = X[d], wy = Y[d];
              if (wx < x0 || wx > x1 || wy < y0 || wy > y1) continue;
              const sx = (wx - cx) * sc + hw, sy = (wy - cy) * sc + hh, r = kd === 1 && sev[d] >= 3 ? rBase * 1.3 : rBase;
              if (square) bctx.rect(sx - r, sy - r, 2 * r, 2 * r);
              else { bctx.moveTo(sx + r, sy); bctx.arc(sx, sy, r, 0, 6.283185); }
              n++;
            }
            if (!n) continue;
            bctx.globalAlpha = pass === 0 ? (PAL.light ? 0.16 : 0.14) : 1;
            if (ring) { bctx.lineWidth = kd === 10 ? 1.5 : Math.max(1.1, 0.5 * rBase); bctx.strokeStyle = colour; bctx.stroke(); }
            else { bctx.fillStyle = colour; bctx.fill(); }
          }
        }
      }
      bctx.globalAlpha = 1;
      baseOk = true;
      lastCost = performance.now() - t0;
    }

    function labelText(n) { let tt = T.titles[n] || idOf(n); tt = tt.replace(/^SHRINCS\.md: /, ""); return tt.length > 34 ? tt.slice(0, 33) + "…" : tt; }
    // Boxes the canvas must not write under: the Filters button and title, the key, the card (stage coordinates, +8px).
    function blockedBoxes() {
      const sr = stage.getBoundingClientRect(), out = [];
      [topBox, keyBox, card].forEach((el) => {
        if (!el || el.hidden || el.offsetParent === null) return;
        const r = el.getBoundingClientRect();
        if (!r.width) return;
        out.push([r.left - sr.left - 8, r.top - sr.top - 8, r.right - sr.left + 8, r.bottom - sr.top + 8]);
      });
      if (drawerOpen) { const dr = drawer.getBoundingClientRect(); out.push([dr.left - sr.left - 8, dr.top - sr.top - 8, dr.right - sr.left, dr.bottom - sr.top]); }
      return out;
    }
    function hits(box, list) {
      for (let p = 0; p < list.length; p++) { const B = list[p]; if (box[0] < B[2] && box[2] > B[0] && box[1] < B[3] && box[3] > B[1]) return true; }
      return false;
    }

    function frame() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = PAL.paper; ctx.fillRect(0, 0, canvas.width, canvas.height);
      if (!baseOk) renderBase();
      const m = sc / bsc;
      ctx.imageSmoothingEnabled = true;
      ctx.setTransform(m, 0, 0, m, dpr * ((W / 2) * (1 - m) + (bcx - cx) * sc), dpr * ((H / 2) * (1 - m) + (bcy - cy) * sc));
      ctx.drawImage(base, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const hw = W / 2, hh = H / 2;
      const sxOf = (n) => (X[n] - cx) * sc + hw, syOf = (n) => (Y[n] - cy) * sc + hh;
      function drawLinksOf(n, alpha, lw, full) {
        const x = sxOf(n), y = syOf(n);
        for (let tp = 0; tp < 4; tp++) {
          if (!linkOn[tp]) continue;
          ctx.beginPath();
          let any = false;
          for (let q = aoff[n]; q < aoff[n + 1]; q++) { if (atype[q] !== tp || !kindOn[kind[ato[q]]]) continue; ctx.moveTo(x, y); ctx.lineTo(sxOf(ato[q]), syOf(ato[q])); any = true; }
          if (any) { ctx.globalAlpha = alpha; ctx.lineWidth = lw; ctx.strokeStyle = PAL.l[tp]; if (tp === 3) ctx.setLineDash([4, 3]); ctx.stroke(); ctx.setLineDash([]); }
        }
        ctx.globalAlpha = 1;
        if (!full) return;
        for (let q2 = aoff[n]; q2 < aoff[n + 1]; q2++) {
          const nb = ato[q2];
          if (!linkOn[atype[q2]] || !kindOn[kind[nb]]) continue;
          const r = Math.max(radius(nb, sc) * 1.25, 1.6);
          ctx.beginPath(); ctx.arc(sxOf(nb), syOf(nb), r, 0, 6.283185);
          if (RING[kind[nb]]) { ctx.lineWidth = 1.5; ctx.strokeStyle = colourOf(nb); ctx.stroke(); } else { ctx.fillStyle = colourOf(nb); ctx.fill(); }
        }
      }
      // Selected dot: its links lit, its neighbours drawn in full.
      if (selected >= 0) drawLinksOf(selected, 0.9, 1.3, true);
      const h = hover >= 0 ? hover : pinned;
      if (h >= 0 && h !== selected && deg[h] <= 800) drawLinksOf(h, 0.55, 1, false);
      [selected, h].forEach((n) => {
        if (n < 0) return;
        const r = radius(n, sc);
        ctx.beginPath(); ctx.arc(sxOf(n), syOf(n), r, 0, 6.283185);
        if (RING[kind[n]]) { ctx.lineWidth = 1.5; ctx.strokeStyle = colourOf(n); ctx.stroke(); } else { ctx.fillStyle = colourOf(n); ctx.fill(); }
        // the focus ring: amber, as every focus mark on the site
        ctx.beginPath(); ctx.arc(sxOf(n), syOf(n), r + 4, 0, 6.283185); ctx.lineWidth = 2; ctx.strokeStyle = PAL.focus; ctx.stroke();
      });
      const blocked = blockedBoxes();
      ctx.textBaseline = "middle";
      if (sc < fit * 3.5) {
        // Whole view: one label for the centre.
        if (kindOn[0] && (!areaMask || areaMask & 1)) {
          const lx = (0 - cx) * sc + hw, ly = (0 - cy) * sc + hh, top = ly - coreR * sc - 6;
          ctx.font = '500 13px "IBM Plex Mono", ui-monospace, monospace';
          const txt0 = "SHRINCS specification", tw = ctx.measureText(txt0).width, gap = Math.max(22, 30 * Math.sqrt(sc / fit));
          const mx = Math.max(tw / 2 + 12, Math.min(W - tw / 2 - 12, lx));
          const bx = [mx - tw / 2 - 6, top - gap - 11, mx + tw / 2 + 6, top - gap + 11];
          if (!hits(bx, blocked) && bx[1] > 0 && lx > 0 && lx < W && top < H) {
            ctx.globalAlpha = 0.88; ctx.fillStyle = PAL.paper; ctx.fillRect(bx[0], bx[1], bx[2] - bx[0], bx[3] - bx[1]); ctx.globalAlpha = 1;
            ctx.strokeStyle = PAL.ink; ctx.lineWidth = 1; ctx.beginPath();
            ctx.moveTo(Math.round(Math.max(bx[0] + 8, Math.min(bx[2] - 8, lx))) + 0.5, bx[3]); ctx.lineTo(Math.round(lx) + 0.5, top); ctx.stroke();
            ctx.fillStyle = PAL.ink; ctx.textAlign = "center"; ctx.fillText(txt0, mx, top - gap); ctx.textAlign = "left";
          }
        }
      } else if (kindOn[0] || kindOn[11]) {
        // Zoomed in: the names of the specification sections, then of the code and sources.
        ctx.font = '13px "IBM Plex Sans", system-ui, sans-serif';
        const placed = blocked.slice();
        let drawn = 0;
        const cand = [].concat(kindOn[0] ? Array.from(byKind[0]) : [], kindOn[11] ? Array.from(byKind[11]) : []).filter((n) => {
          const x = sxOf(n), y = syOf(n);
          return x > -50 && x < W + 50 && y > 0 && y < H && inArea(n);
        });
        cand.sort((p, q) => (kind[p] === 0 ? 0 : 1) - (kind[q] === 0 ? 0 : 1) || deg[q] - deg[p]);
        for (let c = 0; c < cand.length && drawn < 40; c++) {
          const i2 = cand[c], tx = sxOf(i2) + radius(i2, sc) + 5, ty = syOf(i2), txt = labelText(i2), w = ctx.measureText(txt).width;
          const box = [tx - 3, ty - 10, tx + w + 3, ty + 10];
          if (hits(box, placed) || box[0] < 4 || box[2] > W - 8 || box[1] < 2 || box[3] > H - 2) continue;
          placed.push(box); drawn++;
          ctx.globalAlpha = 0.82; ctx.fillStyle = PAL.paper; ctx.fillRect(box[0], box[1], box[2] - box[0], box[3] - box[1]); ctx.globalAlpha = 1;
          ctx.fillStyle = PAL.ink; ctx.fillText(txt, tx, ty);
        }
      }
    }

    // Redraw: the picture moves at once (the last full drawing, moved and scaled), and is drawn again in full
    // as soon as the hand stops, or at once when a full drawing is quick.
    let raf = 0, idleT = 0;
    function redraw(full) {
      if (full) baseOk = false;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        // With the whole picture in view, an up-or-down swipe scrolls the page (to the text below); once zoomed in,
        // the picture takes every touch for moving.
        canvas.classList.toggle("is-zoomed", sc > fit * 1.0001);
        if (!baseOk && lastCost < 14) renderBase();
        frame();
        if (!baseOk || bsc !== sc || bcx !== cx || bcy !== cy) {
          clearTimeout(idleT);
          idleT = setTimeout(() => { renderBase(); frame(); }, 120);
        }
      });
    }

    // ------------------------------------------------------------------ camera
    function clampCam() { const lim = R * 1.1; cx = Math.max(-lim, Math.min(lim, cx)); cy = Math.max(-lim, Math.min(lim, cy)); }
    function zoomAt(px, py, factor) {
      const ns = Math.max(minSc(), Math.min(maxSc(), sc * factor));
      if (ns === sc) return;
      const wx = (px - W / 2) / sc + cx, wy = (py - H / 2) / sc + cy;
      sc = ns; cx = wx - (px - W / 2) / sc; cy = wy - (py - H / 2) / sc; clampCam(); redraw(false);
    }
    let anim = 0, flying = null;
    function flyTo(tx, ty, ts, done) {
      cancelAnimationFrame(anim);
      ts = Math.max(minSc(), Math.min(maxSc(), ts));
      flying = { x: tx, y: ty, s: ts, done: done };
      // with the drawer or sheet open, centre in the part of the picture still showing
      const sh = viewShift();
      tx += sh[0] / ts; ty += sh[1] / ts;
      if (reduce) { cx = tx; cy = ty; sc = ts; flying = null; redraw(true); if (done) done(); return; }
      const fx = cx, fy = cy, fs = sc, t0 = performance.now(), D = 420;
      (function step(now) {
        const p = Math.min(1, (now - t0) / D), e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        const ls = Math.exp(Math.log(fs) + (Math.log(ts) - Math.log(fs)) * e);
        cx = fx + (tx - fx) * e; cy = fy + (ty - fy) * e; sc = ls; redraw(false);
        if (p < 1) anim = requestAnimationFrame(step);
        else { flying = null; redraw(true); if (done) done(); }
      })(t0);
    }
    function resetView() { selected = -1; unpin(); flyTo(0, drawerOpen ? 0 : homeY, fit); }
    function stopFlight() { if (flying) { cancelAnimationFrame(anim); flying = null; } }
    // the middle of the part of the picture still showing (or, mid-flight, where the flight is going)
    function viewCentre() { if (flying) return [flying.x, flying.y, flying.s]; const s0 = viewShift(); return [cx - s0[0] / sc, cy - s0[1] / sc, sc]; }

    // ------------------------------------------------------------------ finding the dot under the pointer
    function hit(px, py, touch) {
      const tol = touch ? 16 : 7, wx = (px - W / 2) / sc + cx, wy = (py - H / 2) / sc + cy, tw = (tol + 6) / sc;
      const gx0 = Math.max(0, Math.floor((wx - tw - G0) / CELL)), gx1 = Math.min(GW - 1, Math.floor((wx + tw - G0) / CELL));
      const gy0 = Math.max(0, Math.floor((wy - tw - G0) / CELL)), gy1 = Math.min(GW - 1, Math.floor((wy + tw - G0) / CELL));
      let best = -1, bd = Infinity;
      if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4000) return -1;
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const c = gy * GW + gx;
          for (let q = gcount[c]; q < gcount[c + 1]; q++) {
            const d = gidx[q];
            if (!kindOn[kind[d]]) continue;
            const dist = Math.hypot(X[d] - wx, Y[d] - wy) * sc - radius(d, sc);
            if (dist < bd) { bd = dist; best = d; }
          }
        }
      }
      return bd <= tol ? best : -1;
    }

    // ------------------------------------------------------------------ the card
    const card = stage.querySelector("[data-card]");
    const cEl = {
      sw: card.querySelector("[data-card-sw]"), id: card.querySelector("[data-card-id]"), kind: card.querySelector("[data-card-kind]"),
      title: card.querySelector("[data-card-title]"), more: card.querySelector("[data-card-more]"), state: card.querySelector("[data-card-state]"),
      agree: card.querySelector("[data-card-agree]"), link: card.querySelector("[data-card-link]"),
    };
    // The one rule that places the card (styles/graph.css).
    const cardRule = findRule(".gr-stage .gr-card-at");
    let cardFor = -1;
    function fillCard(n) {
      if (cardFor === n) return;
      cardFor = n;
      const w = cardWords(n);
      cEl.sw.className = "gr-sw " + (colourBy === "area" ? "a" + area[n] : "k" + kind[n]) + (RING[kind[n]] ? " is-ring" : "");
      cEl.id.textContent = w.id; cEl.kind.textContent = w.kind;
      cEl.title.textContent = w.title; cEl.title.hidden = !w.title;
      cEl.state.textContent = w.line; cEl.state.hidden = !w.line;
      cEl.agree.textContent = w.agree; cEl.agree.hidden = !w.agree;
      cEl.link.href = hrefOf(n);
      cEl.link.setAttribute("aria-label", "Open record " + w.id);
    }
    function placeCard(px, py) {
      if (phone() || !cardRule) return;
      const cw = card.offsetWidth, ch = card.offsetHeight, right = W - (drawerOpen ? drawer.offsetWidth : 0) - 12;
      let x = px + 18, y = py + 18;
      if (x + cw > right) x = px - 18 - cw;
      if (y + ch > H - 12) y = py - 18 - ch;
      cardRule.style.setProperty("left", Math.round(Math.max(12, Math.min(x, right - cw))) + "px");
      cardRule.style.setProperty("top", Math.round(Math.max(12, y)) + "px");
    }
    function showCard(n, px, py, pin) {
      fillCard(n);
      card.hidden = false; card.classList.toggle("is-pinned", !!pin); stage.classList.add("is-card");
      // Show "Full title on the record page." when the title is omitted from the compact payload or cut by the clamp.
      cEl.more.hidden = true;
      cEl.more.hidden = !cEl.title.hidden && cEl.title.scrollHeight <= cEl.title.clientHeight + 2;
      if (pin) { pinned = n; card.setAttribute("role", "dialog"); card.setAttribute("aria-label", "Record " + idOf(n)); stage.setAttribute("data-pinned", idOf(n)); writeUrl(); }
      else { card.removeAttribute("role"); card.removeAttribute("aria-label"); }
      placeCard(px, py);
    }
    function hideCard() { card.hidden = true; cardFor = -1; stage.classList.remove("is-card"); }
    function unpin() { const was = pinned; pinned = -1; hideCard(); card.classList.remove("is-pinned"); stage.removeAttribute("data-pinned"); if (was >= 0) writeUrl(); }
    card.querySelector("[data-card-close]").addEventListener("click", () => { unpin(); selected = -1; redraw(true); canvas.focus({ preventScroll: true }); });

    function select(n) {
      selected = n;
      showCard(n, (X[n] - cx) * sc + W / 2, (Y[n] - cy) * sc + H / 2, true);
      const target = Math.max(sc * 2.5, fit * 8);
      flyTo(X[n], Y[n], target, () => { if (pinned === n) placeCard((X[n] - cx) * sc + W / 2, (Y[n] - cy) * sc + H / 2); });
      redraw(true);
    }

    // ------------------------------------------------------------------ pointer, wheel, keys
    const pointers = new Map();
    let down = null, moved = false, lastTap = { t: 0, x: 0, y: 0 }, pinch = null;
    function local(e) { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
    canvas.addEventListener("pointerdown", (e) => {
      canvas.focus({ preventScroll: true }); stopFlight();
      const p = local(e);
      pointers.set(e.pointerId, p);
      try { canvas.setPointerCapture(e.pointerId); } catch { /* not capturable: fine */ }
      if (pointers.size === 1) { down = { x: p.x, y: p.y, cx: cx, cy: cy, touch: e.pointerType !== "mouse" }; moved = false; }
      else if (pointers.size === 2) {
        const ps = Array.from(pointers.values());
        pinch = { d: Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y) || 1, sc: sc, mx: (ps[0].x + ps[1].x) / 2, my: (ps[0].y + ps[1].y) / 2, cx: cx, cy: cy };
        moved = true;
      }
    });
    canvas.addEventListener("pointermove", (e) => {
      const p = local(e);
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, p);
      if (pinch && pointers.size >= 2) {
        const ps = Array.from(pointers.values()), d = Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y) || 1;
        const mx = (ps[0].x + ps[1].x) / 2, my = (ps[0].y + ps[1].y) / 2;
        const ns = Math.max(minSc(), Math.min(maxSc(), (pinch.sc * d) / pinch.d));
        const wx = (pinch.mx - W / 2) / pinch.sc + pinch.cx, wy = (pinch.my - H / 2) / pinch.sc + pinch.cy;
        sc = ns; cx = wx - (mx - W / 2) / sc; cy = wy - (my - H / 2) / sc; clampCam(); redraw(false);
        return;
      }
      if (down && pointers.size === 1) {
        const dx = p.x - down.x, dy = p.y - down.y;
        if (!moved && Math.hypot(dx, dy) > (down.touch ? 8 : 4)) { moved = true; canvas.classList.add("is-dragging"); if (hover >= 0 && pinned < 0) { hover = -1; hideCard(); } }
        if (moved) {
          cx = down.cx - dx / sc; cy = down.cy - dy / sc; clampCam(); redraw(false);
          if (pinned >= 0) placeCard((X[pinned] - cx) * sc + W / 2, (Y[pinned] - cy) * sc + H / 2);
        }
        return;
      }
      if (e.pointerType === "mouse") {
        const h = hit(p.x, p.y, false);
        canvas.classList.toggle("is-over", h >= 0);
        if (h !== hover) { hover = h; redraw(false); }
        if (pinned < 0) { if (h >= 0) showCard(h, p.x, p.y, false); else hideCard(); }
      }
    });
    function endPointer(e) {
      const p = local(e), wasDown = down, wasMoved = moved;
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (pointers.size > 0) { const rest = Array.from(pointers.values())[0]; down = { x: rest.x, y: rest.y, cx: cx, cy: cy, touch: true }; return; }
      down = null; canvas.classList.remove("is-dragging");
      if (!wasDown || wasMoved || e.type === "pointercancel") { redraw(true); return; }
      const touch = e.pointerType !== "mouse", n = hit(p.x, p.y, touch), now = performance.now();
      if (touch) {
        const dbl = now - lastTap.t < 320 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30;
        lastTap = { t: dbl ? 0 : now, x: p.x, y: p.y };
        if (dbl && n >= 0) { select(n); return; }
        if (n >= 0) { hover = -1; showCard(n, p.x, p.y, true); redraw(false); }
        else if (!dbl) { unpin(); if (selected >= 0) { selected = -1; redraw(true); } }
      } else if (n >= 0) { showCard(n, p.x, p.y, true); redraw(false); }
      else { unpin(); if (selected >= 0) { selected = -1; redraw(true); } }
    }
    canvas.addEventListener("pointerup", endPointer);
    canvas.addEventListener("pointercancel", endPointer);
    canvas.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse" && !down) { hover = -1; canvas.classList.remove("is-over"); if (pinned < 0) hideCard(); redraw(false); }
    });
    canvas.addEventListener("dblclick", (e) => { const p = local(e), n = hit(p.x, p.y, false); if (n >= 0) { e.preventDefault(); select(n); } });
    // Wheel: zooms the picture. When the page is scrolled, or when the picture is already all in view and the wheel
    // asks to zoom out further, the page scrolls instead (so the text under the picture can be reached).
    canvas.addEventListener("wheel", (e) => {
      if (window.scrollY > 2) return;
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * H : e.deltaY;
      if (dy > 0 && sc <= fit * 1.0001 && !e.ctrlKey) return;
      e.preventDefault(); stopFlight();
      const p = local(e);
      zoomAt(p.x, p.y, Math.exp(-dy * 0.0018));
    }, { passive: false });
    canvas.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" && e.key !== "Tab") stopFlight();
      const step = 60 / sc;
      if (e.key === "+" || e.key === "=") zoomAt(W / 2, H / 2, 1.4);
      else if (e.key === "-" || e.key === "_") zoomAt(W / 2, H / 2, 1 / 1.4);
      else if (e.key === "ArrowLeft") { cx -= step; redraw(false); } else if (e.key === "ArrowRight") { cx += step; redraw(false); }
      else if (e.key === "ArrowUp") { cy -= step; redraw(false); } else if (e.key === "ArrowDown") { cy += step; redraw(false); }
      else if (e.key === "0") resetView();
      else return;
      e.preventDefault(); clampCam();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (drawerOpen) { setDrawer(false); return; }
      if (pinned >= 0 || selected >= 0) { unpin(); selected = -1; redraw(true); }
    });

    // ------------------------------------------------------------------ the drawer
    const drawer = stage.querySelector("[data-drawer]");
    let drawerOpen = false;
    function viewShift() { return !drawerOpen ? [0, 0] : phone() ? [0, drawer.offsetHeight / 2] : [Math.min(drawer.offsetWidth / 2, W / 4), 0]; }
    function setDrawer(open) {
      if (open === drawerOpen) return;
      // keep what was in the middle of the picture in the middle of the part still showing
      let v = viewCentre();
      const done = flying ? flying.done : null, home = !flying && atHome();
      drawerOpen = open; drawer.hidden = !open; btn.setAttribute("aria-expanded", String(open)); stage.classList.toggle("is-drawer", open);
      if (home && open) v = [0, 0, fit];
      // closing with the whole picture still in view: back to the first view
      if (!open && Math.abs(v[2] - fit) < 1e-6 && Math.abs(v[0]) < 1e-3 && Math.abs(v[1]) < 1e-3) v = [0, homeY, fit];
      flyTo(v[0], v[1], v[2], done);
      if (open) {
        unpin();
        if (!phone()) drawer.querySelector("[data-search]").focus({ preventScroll: true });
        else drawer.querySelector("[data-drawer-close]").focus({ preventScroll: true });
      } else btn.focus({ preventScroll: true });
    }
    btn.addEventListener("click", () => setDrawer(!drawerOpen));
    drawer.querySelector("[data-drawer-close]").addEventListener("click", () => setDrawer(false));

    const kindChips = Array.from(drawer.querySelectorAll("[data-kinds]")), linkChips = Array.from(drawer.querySelectorAll("[data-link]"));
    const areaChips = Array.from(drawer.querySelectorAll("[data-area]")), AREA_IDS = areaChips.map((bt) => bt.getAttribute("data-area-id"));
    const areaHint = drawer.querySelector("[data-area-hint]"), clearBtn = drawer.querySelector("[data-clear]");
    const keyRows = Array.from(stage.querySelectorAll("[data-key-row]")), keyAreaRows = Array.from(stage.querySelectorAll("[data-key-area]"));
    const isOff = (bt) => bt.getAttribute("aria-pressed") === "false";
    const slugOf = (bt) => bt.getAttribute("data-slug");
    function setKindChip(bt, on) { bt.setAttribute("aria-pressed", String(on)); bt.getAttribute("data-kinds").split(" ").forEach((kk) => { kindOn[Number(kk)] = on; }); }
    function setLinkChip(bt, on) { bt.setAttribute("aria-pressed", String(on)); linkOn[Number(bt.getAttribute("data-link"))] = on; }
    function markRow(li, off) { li.classList.toggle("is-off", off); const note = li.querySelector("[data-key-off]"); if (note) note.hidden = !off; }

    // The address keeps the view (see the top of this file). Written only once the page has read it on arrival.
    let urlReady = false;
    function writeUrl() {
      if (!urlReady || !window.history || !history.replaceState) return;
      const q = new URLSearchParams(window.location.search);
      ["area", "zone", "hide", "hide-links", "colour", "node"].forEach((name) => q.delete(name));
      const areas = AREA_IDS.filter((_, z) => (areaMask >> z) & 1), hide = kindChips.filter(isOff).map(slugOf), hideLinks = linkChips.filter(isOff).map(slugOf);
      if (areas.length) q.set("area", areas.join(","));
      if (hide.length) q.set("hide", hide.join(","));
      if (hideLinks.length) q.set("hide-links", hideLinks.join(","));
      if (colourBy === "area") q.set("colour", "area");
      if (pinned >= 0) q.set("node", idOf(pinned));
      const qs = q.toString().replace(/%2C/gi, ",");
      history.replaceState(history.state, "", window.location.pathname + (qs ? "?" + qs : "") + window.location.hash);
    }
    // After any choice: the count on the Filters button, "Show all", the key, the address.
    function filtersChanged() {
      let picked = 0;
      for (let z = 0; z < 4; z++) picked += (areaMask >> z) & 1;
      const n = kindChips.filter(isOff).length + linkChips.filter(isOff).length + picked;
      btn.textContent = n ? "Filters (" + n + ")" : "Filters";
      clearBtn.hidden = !n;
      keyRows.forEach((li) => { const chip = kindChips.find((bt) => slugOf(bt) === li.getAttribute("data-key-row")); markRow(li, !!chip && isOff(chip)); });
      keyAreaRows.forEach((li) => markRow(li, !!areaMask && !((areaMask >> Number(li.getAttribute("data-key-area"))) & 1)));
      writeUrl();
    }

    // Show: any number of kinds at once (each chip is one row of the colour key).
    kindChips.forEach((bt) => {
      bt.addEventListener("click", () => {
        setKindChip(bt, isOff(bt));
        if (hover >= 0 && !kindOn[kind[hover]]) hover = -1;
        if (selected >= 0 && !kindOn[kind[selected]]) selected = -1;
        filtersChanged();
        redraw(true);
      });
    });
    // Links: any number of types at once.
    linkChips.forEach((bt) => bt.addEventListener("click", () => { setLinkChip(bt, isOff(bt)); filtersChanged(); redraw(true); }));
    // Colour by: one or the other.
    const keyKinds = stage.querySelector("[data-key-kinds]"), keyAreas = stage.querySelector("[data-key-areas]"), keyDef = stage.querySelector("[data-key-def]");
    function setColour(c) {
      colourBy = c;
      drawer.querySelectorAll("[data-colour]").forEach((o2) => o2.setAttribute("aria-pressed", String(o2.getAttribute("data-colour") === c)));
      keyKinds.hidden = colourBy !== "kind"; keyDef.hidden = colourBy !== "kind"; keyAreas.hidden = colourBy !== "area"; cardFor = -1;
    }
    drawer.querySelectorAll("[data-colour]").forEach((bt) => bt.addEventListener("click", () => { setColour(bt.getAttribute("data-colour")); writeUrl(); redraw(true); }));
    // Pick out areas: any number at once; none picked means all four alike.
    function setAreas(mask) {
      areaMask = mask;
      areaChips.forEach((bt) => bt.setAttribute("aria-pressed", String(!!((mask >> Number(bt.getAttribute("data-area"))) & 1))));
      const n = areaChips.filter((bt) => bt.getAttribute("aria-pressed") === "true").length;
      areaHint.textContent = !n ? "None picked: all four areas alike." : n === 4 ? "All four picked." : "Picked: " + n + " of 4. The rest are dimmed.";
      filtersChanged();
      redraw(true);
    }
    areaChips.forEach((bt) => bt.addEventListener("click", () => setAreas(areaMask ^ (1 << Number(bt.getAttribute("data-area"))))));
    // Show all: every kind and link type back on, no area picked out.
    clearBtn.addEventListener("click", () => {
      kindChips.forEach((bt) => setKindChip(bt, true));
      linkChips.forEach((bt) => setLinkChip(bt, true));
      setAreas(0);
      // the button is gone now: keep the focus in the drawer
      drawer.querySelector("[data-drawer-close]").focus({ preventScroll: true });
    });
    drawer.querySelectorAll("[data-zoom]").forEach((bt) => {
      bt.addEventListener("click", () => {
        const z = bt.getAttribute("data-zoom");
        if (z === "reset") resetView();
        else { const v = viewCentre(); flyTo(v[0], v[1], v[2] * (z === "in" ? 1.8 : 1 / 1.8)); }
      });
    });

    // Search: every ID, and words from every title.
    let lowIds = null, lowTitles = null;
    const input = drawer.querySelector("[data-search]"), results = drawer.querySelector("[data-results]");
    let sT = 0;
    function search(qs) {
      if (!lowIds) {
        lowIds = new Array(N); lowTitles = new Array(N);
        for (let n = 0; n < N; n++) { lowIds[n] = idOf(n).toLowerCase(); lowTitles[n] = (T.titles[n] || "").toLowerCase(); }
      }
      const q = qs.trim().toLowerCase();
      if (q.length < 2) return [];
      const exact = [], starts = [], inTitle = [], words = q.split(/\s+/);
      for (let n = 0; n < N; n++) {
        if (!kindOn[kind[n]]) continue;
        const id = lowIds[n];
        if (id === q) exact.push(n);
        else if (id.indexOf(q) === 0 || (q.length >= 3 && id.indexOf(q) > 0)) { if (starts.length < 8) starts.push(n); }
        else if (inTitle.length < 8 && lowTitles[n] && words.every((w) => lowTitles[n].indexOf(w) >= 0)) inTitle.push(n);
      }
      return exact.concat(starts, inTitle).slice(0, 8);
    }
    function showResults() {
      const list = search(input.value);
      results.textContent = "";
      if (input.value.trim().length < 2) { results.hidden = true; return; }
      results.hidden = false;
      if (!list.length) {
        const none = document.createElement("li");
        none.className = "gr-res-none"; none.textContent = "Nothing matches. Try a record ID such as " + idOf(byKind[1][0] !== undefined ? byKind[1][0] : 0) + ".";
        results.appendChild(none);
        return;
      }
      list.forEach((n) => {
        const li = document.createElement("li"), bt = document.createElement("button");
        bt.type = "button";
        const idl = document.createElement("span");
        idl.className = "gr-res-id"; idl.textContent = idOf(n) + " · " + kindWord(n);
        bt.appendChild(idl);
        if (T.titles[n]) { const tl = document.createElement("span"); tl.className = "gr-res-title"; tl.textContent = T.titles[n]; bt.appendChild(tl); }
        bt.addEventListener("click", () => { if (phone()) setDrawer(false); select(n); });
        li.appendChild(bt); results.appendChild(li);
      });
    }
    input.addEventListener("input", () => { clearTimeout(sT); sT = setTimeout(showResults, 120); });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const l2 = search(input.value);
      if (l2.length) { if (phone()) setDrawer(false); select(l2[0]); }
    });

    // ------------------------------------------------------------------ go
    // The view the address asks for (see the top of this file), before the first drawing.
    const params = new URLSearchParams(window.location.search);
    const listOf = (name) => (params.get(name) || "").split(",").map((x) => x.trim()).filter(Boolean);
    listOf("hide").forEach((slug) => { const bt = kindChips.find((b) => slugOf(b) === slug); if (bt) setKindChip(bt, false); });
    listOf("hide-links").forEach((slug) => { const bt = linkChips.find((b) => slugOf(b) === slug); if (bt) setLinkChip(bt, false); });
    if (params.get("colour") === "area") setColour("area");
    let mask = 0;
    listOf("area").concat(listOf("zone")).forEach((a) => { const z = AREA_IDS.indexOf(a); if (z >= 0) mask |= 1 << z; });
    if (mask) setAreas(mask);
    else filtersChanged();

    new MutationObserver(() => { readPalette(); cardFor = -1; redraw(true); }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("resize", () => { size(); redraw(true); });
    if (loading) loading.remove();
    canvas.hidden = false; btn.disabled = false;
    size(); readPalette(); renderBase(); frame();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { size(); redraw(true); });

    const wantNode = params.get("node");
    if (wantNode) {
      for (let n = 0; n < N; n++) if (idOf(n) === wantNode) { select(n); break; }
    }
    urlReady = true;

    // For checks and screenshots: where a record's dot is on screen. Nothing on the page uses it.
    window.__graph = {
      dots: N,
      find: (id) => { for (let n = 0; n < N; n++) if (idOf(n) === id) return n; return -1; },
      screenOf: (n) => ({ x: (X[n] - cx) * sc + W / 2, y: (Y[n] - cy) * sc + H / 2 }),
      kindOf: (n) => kind[n],
      flyTo: (n, m) => flyTo(X[n], Y[n], fit * (m || 1)),
    };
    stage.setAttribute("data-ready", "true");
    return true;
  }
})();
