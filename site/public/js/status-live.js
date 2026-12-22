// Live-polling telemetry and stuck-work triage updater for /status/live/ and /status/.
// Strict CSP compliance: external script only, credentials: "omit", zero inline style attributes (pure SVG geometry & classes).
(() => {
  const root = document.querySelector("[data-live-root]");
  const inlineStrip = document.querySelector("[data-status-live-strip]");
  if (!root && !inlineStrip) return;

  const SVG_NS = "http://www.w3.org/2000/svg";
  const LIVE_URL = "/api/v1/status/live";
  const MANIFEST_URL = "/data/api-manifest.json";
  const MAX_SAMPLES = 60;

  let intervalMs = Number(root?.getAttribute("data-default-interval") || 5000) || 5000;
  let paused = false;
  let inFlight = false;
  let timerId = null;
  let countdownId = null;
  let nextPollAt = 0;
  let pollSeq = 0;
  let okPolls = 0;
  let failedPolls = 0;
  let lastManifestCheckAt = 0;
  let manifestInfo = null;
  let activeFilter = "all";

  /** Rolling ring buffer of { ok: boolean, rttMs: number, at: number } */
  const samples = [];

  const plural = (n, word, many) => `${n} ${n === 1 ? word : (many || `${word}s`)}`;

  function fmtUsd(v) {
    return typeof v === "number" && Number.isFinite(v) ? `$${v.toFixed(2)}` : "$?";
  }

  function fmtCap(v) {
    return typeof v === "number" && Number.isFinite(v) ? `$${v}` : "$?";
  }

  function serviceTrouble(svc) {
    const cs = svc && Array.isArray(svc.components) ? svc.components : [];
    return cs.some((c) => c && (c.state === "degraded" || c.state === "down"));
  }

  function fmtDurationSeconds(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0s";
    const s = Math.floor(sec);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m ${rem}s`;
    if (m > 0) return `${m}m ${rem}s`;
    return `${rem}s`;
  }

  function fmtAgeMinutes(mins) {
    if (!Number.isFinite(mins) || mins <= 0) return "just now";
    const m = Math.floor(mins);
    const d = Math.floor(m / 1440);
    const h = Math.floor((m % 1440) / 60);
    const rem = m % 60;
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${rem}m`;
    return `${rem}m`;
  }

  function fmtSignedMinutes(mins) {
    if (!Number.isFinite(mins)) return "0m";
    if (mins < 0) return `overdue ${fmtAgeMinutes(-mins)}`;
    if (mins === 0) return "due now";
    return `in ${fmtAgeMinutes(mins)}`;
  }

  function makeTimeEl(isoStr, withSeconds = true) {
    const t = document.createElement("time");
    const d = new Date(isoStr);
    if (!Number.isFinite(d.getTime())) {
      t.textContent = "unknown";
      return t;
    }
    const norm = d.toISOString();
    t.dateTime = norm;
    t.textContent = `${norm.slice(11, withSeconds ? 19 : 16)} UTC`;
    return t;
  }

  function makeTag(text, tone = "neutral", srPrefix = "") {
    const span = document.createElement("span");
    const cls = tone === "good" ? "tag-good" : tone === "bad" ? "tag-bad" : tone === "pending" ? "tag-pending" : "tag-state";
    span.className = `tag ${cls}`;
    if (srPrefix) {
      const sr = document.createElement("span");
      sr.className = "sr-only";
      sr.textContent = `${srPrefix}: `;
      span.append(sr);
    }
    span.append(text);
    return span;
  }

  function makeVerbatim(text) {
    const span = document.createElement("span");
    span.className = "verbatim";
    span.textContent = text;
    return span;
  }

  function isSafeHref(href) {
    return typeof href === "string" && (/^\/(?!\/)/.test(href) || /^https:\/\//i.test(href) || /^#[A-Za-z0-9_.-]+$/.test(href));
  }

  function makeSpan(cls, text) {
    const span = document.createElement("span");
    if (cls) span.className = cls;
    span.textContent = text;
    return span;
  }

  function makeLink(href, text, cls = "") {
    if (!isSafeHref(href)) return makeSpan(cls, text);
    const a = document.createElement("a");
    a.href = href;
    if (cls) a.className = cls;
    if (/^https?:\/\//i.test(href)) a.rel = "noopener";
    a.textContent = text;
    return a;
  }

  function objectHref(id) {
    if (!id || typeof id !== "string") return null;
    if (/^FND-\d+$/.test(id)) return `/findings/${encodeURIComponent(id)}/`;
    if (/^QST-\d+$/.test(id)) return `/questions/${encodeURIComponent(id)}/`;
    if (/^LEAD-\d+$/.test(id)) return `/leads/${encodeURIComponent(id)}/`;
    if (/^NTC-/.test(id)) return `/notices/${encodeURIComponent(id)}/`;
    if (/^(?:TASK|REV|SPC|CON|PIN|IMP|COD)-[A-Za-z0-9._-]+$/.test(id)) {
      return `/node/${encodeURIComponent(id)}/`;
    }
    if (/^PR#(\d+)$/.test(id)) {
      const n = /^PR#(\d+)$/.exec(id)[1];
      return `https://github.com/shrincsnet/shrincs.review/pull/${n}`;
    }
    if (/^[0-9a-f]{40}$/.test(id)) {
      return `https://github.com/shrincsnet/shrincs.review/commit/${id}`;
    }
    return null;
  }

  function svgEl(name, attrs = {}) {
    const el = document.createElementNS(SVG_NS, name);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  function setText(sel, text, scope = document) {
    for (const el of scope.querySelectorAll(sel)) el.textContent = text;
  }

  // ---- SVG Renderers (zero inline style attributes) --------------------------------------------------------

  function renderLatencySparkline(container) {
    if (!container) return;
    const w = 240;
    const h = 44;
    const padBottom = 4;
    const usableH = h - padBottom - 4;
    const maxRtt = Math.max(50, ...samples.map((s) => s.rttMs));
    const svg = svgEl("svg", {
      class: "lv-svg",
      viewBox: `0 0 ${w} ${h}`,
      role: "img",
      "aria-label": `Poll round-trip latency over ${plural(samples.length, "sample")}, peak ${Math.round(maxRtt)} ms`,
    });
    svg.append(svgEl("line", { x1: 0, y1: h - padBottom, x2: w, y2: h - padBottom, class: "lv-svg-axis" }));
    const slotW = w / MAX_SAMPLES;
    const barW = Math.max(2, slotW - 1.2);
    const startOffset = MAX_SAMPLES - samples.length;
    samples.forEach((s, idx) => {
      const x = ((startOffset + idx) * slotW).toFixed(1);
      const ratio = s.ok ? Math.min(1, Math.max(0.1, s.rttMs / maxRtt)) : 1;
      const barH = Math.max(3, Math.round(ratio * usableH));
      const y = h - padBottom - barH;
      svg.append(svgEl("rect", {
        x,
        y,
        width: barW.toFixed(1),
        height: barH,
        class: s.ok ? "lv-svg-bar-good" : "lv-svg-bar-bad",
      }));
    });
    container.replaceChildren(svg);
  }

  function renderBucketsChart(container, buckets, primaryKey, secondaryKey, label) {
    if (!container || !Array.isArray(buckets)) return;
    const w = 264;
    const h = 72;
    const topPad = 14;
    const botPad = 14;
    const usableH = h - topPad - botPad;
    let peak = 0;
    for (const b of buckets) {
      const v1 = Number(b[primaryKey] || 0);
      const v2 = secondaryKey ? Number(b[secondaryKey] || 0) : 0;
      peak = Math.max(peak, v1, v2);
    }
    const scaleMax = Math.max(1, peak);
    const svg = svgEl("svg", {
      class: "lv-svg",
      viewBox: `0 0 ${w} ${h}`,
      role: "img",
      "aria-label": `${label} over the last 60 minutes in 5-minute buckets, peak ${peak}`,
    });
    svg.append(svgEl("line", { x1: 0, y1: topPad, x2: w, y2: topPad, class: "lv-svg-grid" }));
    svg.append(svgEl("line", { x1: 0, y1: h - botPad, x2: w, y2: h - botPad, class: "lv-svg-axis" }));

    const count = buckets.length || 12;
    const groupW = w / count;
    buckets.forEach((b, i) => {
      const gx = i * groupW + 2;
      const innerW = Math.max(4, groupW - 4);
      const v1 = Number(b[primaryKey] || 0);
      if (secondaryKey) {
        const halfW = Math.max(2, (innerW - 2) / 2);
        const v2 = Number(b[secondaryKey] || 0);
        const h1 = v1 > 0 ? Math.max(2, Math.round((v1 / scaleMax) * usableH)) : 1;
        const h2 = v2 > 0 ? Math.max(2, Math.round((v2 / scaleMax) * usableH)) : 1;
        svg.append(svgEl("rect", {
          x: gx.toFixed(1),
          y: h - botPad - h1,
          width: halfW.toFixed(1),
          height: h1,
          class: v1 > 0 ? "lv-svg-bar" : "lv-svg-bar-empty",
        }));
        svg.append(svgEl("rect", {
          x: (gx + halfW + 2).toFixed(1),
          y: h - botPad - h2,
          width: halfW.toFixed(1),
          height: h2,
          class: v2 > 0 ? "lv-svg-bar-alt" : "lv-svg-bar-empty",
        }));
      } else {
        const h1 = v1 > 0 ? Math.max(2, Math.round((v1 / scaleMax) * usableH)) : 1;
        svg.append(svgEl("rect", {
          x: gx.toFixed(1),
          y: h - botPad - h1,
          width: innerW.toFixed(1),
          height: h1,
          class: v1 > 0 ? "lv-svg-bar" : "lv-svg-bar-empty",
        }));
      }
    });

    const tLeft = svgEl("text", { x: 0, y: h - 2, class: "lv-svg-text" });
    tLeft.textContent = "-60m";
    const tMid = svgEl("text", { x: Math.round(w / 2) - 12, y: h - 2, class: "lv-svg-text" });
    tMid.textContent = "-30m";
    const tRight = svgEl("text", { x: w - 22, y: h - 2, class: "lv-svg-text" });
    tRight.textContent = "now";
    const tPeak = svgEl("text", { x: 0, y: 10, class: "lv-svg-text" });
    tPeak.textContent = `peak ${peak} / 5m`;
    svg.append(tLeft, tMid, tRight, tPeak);
    container.replaceChildren(svg);
  }

  function makeProgressBarSvg(filled, total, label) {
    const w = 240;
    const h = 10;
    const cap = Math.max(1, total);
    const fillW = Math.min(w - 2, Math.max(0, Math.round((filled / cap) * (w - 2))));
    const svg = svgEl("svg", {
      class: "lv-svg",
      viewBox: `0 0 ${w} ${h}`,
      role: "img",
      "aria-label": label,
    });
    svg.append(svgEl("rect", { x: 0.5, y: 0.5, width: w - 1, height: h - 1, class: "lv-svg-track" }));
    if (fillW > 0) {
      svg.append(svgEl("rect", { x: 1, y: 1, width: fillW, height: h - 2, class: "lv-svg-bar" }));
    }
    return svg;
  }

  // ---- Triage Card Renderers -------------------------------------------------------------------------------

  function applyCardState(card, count, blockingCount = 0) {
    if (!card) return;
    if (blockingCount > 0) card.setAttribute("data-flagged", "blocking");
    else if (count > 0) card.setAttribute("data-flagged", "attention");
    else card.removeAttribute("data-flagged");
  }

  function renderFailingPrs(card, data) {
    if (!card) return;
    const badgeHost = card.querySelector("[data-card-badge]");
    const body = card.querySelector("[data-card-body]");
    applyCardState(card, data.count, data.blocking_count);
    if (badgeHost) {
      if (data.count === 0) badgeHost.replaceChildren(makeTag("0 failing", "good", "Failing PRs"));
      else if (data.blocking_count > 0) badgeHost.replaceChildren(makeTag(`${data.count} failing · ${data.blocking_count} blocking`, "bad", "Failing PRs"));
      else badgeHost.replaceChildren(makeTag(`${data.count} failing`, "pending", "Failing PRs"));
    }
    if (!body) return;
    if (!data.items || data.items.length === 0) {
      const p = document.createElement("p");
      p.className = "lv-clear";
      p.textContent = "No open pull requests have failing checks.";
      body.replaceChildren(p);
      return;
    }
    const ul = document.createElement("ul");
    ul.className = "lv-list";
    for (const item of data.items) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "lv-item-top";
      const links = document.createElement("div");
      links.className = "lv-item-links";
      links.append(makeLink(item.pr_url, `PR #${item.pr}`));
      links.append(" · ", makeLink(`/people/${encodeURIComponent(item.author_login)}/`, item.author_login));
      if (item.task) links.append(" · ", makeLink(`/node/${encodeURIComponent(item.task)}/`, item.task));
      top.append(
        links,
        item.blocks_leasing
          ? makeTag("blocks leasing", "bad", "Obligation")
          : makeTag(`failing ${fmtAgeMinutes(item.age_minutes)}`, "pending", "Checks"),
      );
      const meta = document.createElement("div");
      meta.className = "lv-item-meta";
      meta.append("Failing since ", makeTimeEl(item.failing_since, false), ` (${fmtAgeMinutes(item.age_minutes)})`);
      if (item.lease) meta.append(` · lease ${item.lease}`);
      li.append(top, meta);
      ul.append(li);
    }
    body.replaceChildren(ul);
  }

  function renderStaleLeases(card, data) {
    if (!card) return;
    const badgeHost = card.querySelector("[data-card-badge]");
    const body = card.querySelector("[data-card-body]");
    applyCardState(card, data.count, data.overdue_count);
    if (badgeHost) {
      if (data.count === 0) badgeHost.replaceChildren(makeTag("0 stuck", "good", "Active leases"));
      else if (data.overdue_count > 0) badgeHost.replaceChildren(makeTag(`${data.count} flagged · ${data.overdue_count} overdue`, "bad", "Active leases"));
      else badgeHost.replaceChildren(makeTag(`${data.count} need attention`, "pending", "Active leases"));
    }
    if (!body) return;
    if (!data.items || data.items.length === 0) {
      const p = document.createElement("p");
      p.className = "lv-clear";
      p.textContent = "All active leases have fresh heartbeats and recent progress.";
      body.replaceChildren(p);
      return;
    }
    const ul = document.createElement("ul");
    ul.className = "lv-list";
    for (const item of data.items) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "lv-item-top";
      const links = document.createElement("div");
      links.className = "lv-item-links";
      links.append(makeLink(`/node/${encodeURIComponent(item.task)}/`, item.task));
      links.append(" · ", makeLink(`/people/${encodeURIComponent(item.holder_login)}/`, item.holder_login));
      links.append(` · ${item.id}`);
      const tone = item.reason === "overdue" ? "bad" : "pending";
      top.append(links, makeTag(item.reason, tone, "Lease status"));
      const meta = document.createElement("div");
      meta.className = "lv-item-meta";
      meta.append(
        `${item.kind} · heartbeat ${fmtAgeMinutes(item.heartbeat_age_minutes)} ago · expires ${fmtSignedMinutes(item.expires_in_minutes)}`,
      );
      if (item.release_at) meta.append(" · auto-release ", makeTimeEl(item.release_at, false));
      li.append(top, meta);
      ul.append(li);
    }
    body.replaceChildren(ul);
  }

  function renderAutoReviewTriage(card, ar) {
    if (!card) return;
    const total = ar.failed_count + ar.stalled_dispatched_count + ar.provisional_unconfirmed_count + ar.prover_unverified_count;
    const urgent = ar.stalled_dispatched_count + ar.failed_count;
    const badgeHost = card.querySelector("[data-card-badge]");
    const body = card.querySelector("[data-card-body]");
    applyCardState(card, total, ar.stalled_dispatched_count);
    if (badgeHost) {
      if (total === 0) badgeHost.replaceChildren(makeTag("clear", "good", "Auto-review"));
      else if (ar.stalled_dispatched_count > 0) badgeHost.replaceChildren(makeTag(`${total} items · ${ar.stalled_dispatched_count} stalled`, "bad", "Auto-review"));
      else badgeHost.replaceChildren(makeTag(plural(total, "item"), "pending", "Auto-review"));
    }
    if (!body) return;
    if (total === 0) {
      const p = document.createElement("p");
      p.className = "lv-clear";
      p.textContent = "No failed auto-review jobs or unconfirmed provisional designations.";
      body.replaceChildren(p);
      return;
    }
    const ul = document.createElement("ul");
    ul.className = "lv-list";
    for (const j of ar.failed_jobs || []) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "lv-item-top";
      const links = document.createElement("div");
      links.className = "lv-item-links";
      const href = objectHref(j.object);
      links.append(href ? makeLink(href, j.object) : j.object, ` · ${j.kind}`);
      top.append(links, makeTag(j.error_kind, j.state === "dispatched" ? "bad" : "pending", "Job"));
      const meta = document.createElement("div");
      meta.className = "lv-item-meta";
      meta.append(`Job ${j.id.slice(0, 12)} · updated `, makeTimeEl(j.updated_at, false), ` (${fmtAgeMinutes(j.age_minutes)} ago)`);
      li.append(top, meta);
      ul.append(li);
    }
    for (const d of ar.awaiting_confirmation || []) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "lv-item-top";
      const links = document.createElement("div");
      links.className = "lv-item-links";
      const href = objectHref(d.object);
      links.append(href ? makeLink(href, d.object) : d.object, ` · ${d.verdict}${d.severity ? ` (${d.severity})` : ""}`);
      top.append(links, makeTag("needs confirm", "pending", "Designation"));
      const meta = document.createElement("div");
      meta.className = "lv-item-meta";
      meta.append(`Provisional ${fmtAgeMinutes(d.age_minutes)} · confidence ${Math.round(d.confidence * 100)}% · confirm via shrincs-admin auto-review confirm ${d.object}`);
      li.append(top, meta);
      ul.append(li);
    }
    for (const d of ar.awaiting_prover || []) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "lv-item-top";
      const links = document.createElement("div");
      links.className = "lv-item-links";
      const href = objectHref(d.object);
      links.append(href ? makeLink(href, d.object) : d.object, ` · ${d.verdict}`);
      top.append(links, makeTag("needs prover", "pending", "Proof check"));
      const meta = document.createElement("div");
      meta.className = "lv-item-meta";
      meta.append(`Proof-related (${fmtAgeMinutes(d.age_minutes)}) · shrincs-admin auto-review verify-prover ${d.object}`);
      li.append(top, meta);
      ul.append(li);
    }
    const frag = document.createDocumentFragment();
    frag.append(ul);
    if (urgent > 0) {
      const hint = document.createElement("p");
      hint.className = "lv-op-hint";
      hint.textContent = "Retry failed jobs: shrincs-admin auto-review retry <object-id>";
      frag.append(hint);
    }
    body.replaceChildren(frag);
  }

  function renderPendingQuestions(card, pq) {
    if (!card) return;
    const badgeHost = card.querySelector("[data-card-badge]");
    const body = card.querySelector("[data-card-body]");
    applyCardState(card, pq.count, 0);
    if (badgeHost) {
      badgeHost.replaceChildren(
        pq.count === 0
          ? makeTag("0 pending", "good", "Question queue")
          : makeTag(`${pq.count} awaiting review`, "pending", "Question queue"),
      );
    }
    if (!body) return;
    if (!pq.items || pq.items.length === 0) {
      const p = document.createElement("p");
      p.className = "lv-clear";
      p.textContent = "No observer questions are waiting for maintainer approval.";
      body.replaceChildren(p);
      return;
    }
    const ul = document.createElement("ul");
    ul.className = "lv-list";
    for (const q of pq.items) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "lv-item-top";
      const links = document.createElement("div");
      links.className = "lv-item-links";
      links.append(makeLink("/questions/", q.id), " · ", makeLink(`/people/${encodeURIComponent(q.author_login)}/`, q.author_login));
      top.append(links, makeTag(`queued ${fmtAgeMinutes(q.age_minutes)}`, "pending", "Wait time"));
      const title = document.createElement("div");
      title.className = "lv-item-title";
      title.append(makeVerbatim(q.title));
      li.append(top, title);
      ul.append(li);
    }
    body.replaceChildren(ul);
  }

  function renderAgingIntake(card, intake) {
    if (!card) return;
    const badgeHost = card.querySelector("[data-card-badge]");
    const body = card.querySelector("[data-card-body]");
    const failingInIntake = (intake.items || []).filter((i) => i.pr_failing).length;
    applyCardState(card, intake.aging_count, failingInIntake);
    if (badgeHost) {
      if (intake.total_in_intake === 0) badgeHost.replaceChildren(makeTag("0 in intake", "good", "Intake"));
      else if (intake.aging_count > 0) badgeHost.replaceChildren(makeTag(`${intake.total_in_intake} open · ${intake.aging_count} over 30m`, failingInIntake > 0 ? "bad" : "pending", "Intake"));
      else badgeHost.replaceChildren(makeTag(`${intake.total_in_intake} in intake`, "neutral", "Intake"));
    }
    if (!body) return;
    if (!intake.items || intake.items.length === 0) {
      const p = document.createElement("p");
      p.className = "lv-clear";
      p.textContent = "No unmerged finding pull requests are waiting in intake.";
      body.replaceChildren(p);
      return;
    }
    const ul = document.createElement("ul");
    ul.className = "lv-list";
    for (const item of intake.items) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "lv-item-top";
      const links = document.createElement("div");
      links.className = "lv-item-links";
      links.append(
        makeLink(`/findings/${encodeURIComponent(item.id)}/`, item.id),
        " · ",
        makeLink(item.pr_url, `PR #${item.pr}`),
        " · ",
        makeLink(`/people/${encodeURIComponent(item.author_login)}/`, item.author_login),
      );
      top.append(
        links,
        item.pr_failing
          ? makeTag("checks failing", "bad", "PR state")
          : makeTag(`${item.claimed_severity} · ${fmtAgeMinutes(item.age_minutes)}`, item.age_minutes >= 30 ? "pending" : "neutral", "Intake"),
      );
      const title = document.createElement("div");
      title.className = "lv-item-title";
      title.append(makeVerbatim(item.title));
      li.append(top, title);
      ul.append(li);
    }
    body.replaceChildren(ul);
  }

  function renderOpenReports(card, rep) {
    if (!card) return;
    const badgeHost = card.querySelector("[data-card-badge]");
    const body = card.querySelector("[data-card-body]");
    applyCardState(card, rep.count, 0);
    if (badgeHost) {
      badgeHost.replaceChildren(
        rep.count === 0
          ? makeTag("0 open", "good", "Reports")
          : makeTag(plural(rep.count, "open report"), "pending", "Reports"),
      );
    }
    if (!body) return;
    if (!rep.items || rep.items.length === 0) {
      const p = document.createElement("p");
      p.className = "lv-clear";
      p.textContent = "No open prior-work or content-concern reports.";
      body.replaceChildren(p);
      return;
    }
    const ul = document.createElement("ul");
    ul.className = "lv-list";
    for (const r of rep.items) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "lv-item-top";
      const links = document.createElement("div");
      links.className = "lv-item-links";
      const href = objectHref(r.object);
      links.append(r.id, " · ", href ? makeLink(href, r.object) : r.object);
      top.append(links, makeTag(r.kind, "pending", "Report kind"));
      const meta = document.createElement("div");
      meta.className = "lv-item-meta";
      meta.append("Filed ", makeTimeEl(r.at, false), ` (${fmtAgeMinutes(r.age_minutes)} ago)`);
      li.append(top, meta);
      ul.append(li);
    }
    body.replaceChildren(ul);
  }

  // ---- Queue & Recent Events Renderers ---------------------------------------------------------------------

  function renderQueues(container, queues, arCapped) {
    if (!container || !queues) return;
    const frag = document.createDocumentFragment();
    if (queues.task_window && queues.task_window.enabled) {
      const w = queues.task_window;
      const box = document.createElement("div");
      box.className = "lv-kind-row";
      const top = document.createElement("div");
      top.className = "lv-kind-top";
      const title = document.createElement("strong");
      title.textContent = `Active task window (${w.on_offer} of ${w.size} on offer)`;
      const sub = document.createElement("span");
      sub.className = "lv-kind-counts";
      sub.textContent = `refill below ${w.refill_below} · ${plural(w.backlog, "task")} in backlog`;
      top.append(title, sub);
      box.append(top, makeProgressBarSvg(w.on_offer, w.size, `Active task window ${w.on_offer} of ${w.size} on offer`));
      frag.append(box);
    }

    const ar = queues.auto_review;
    if (ar) {
      const box = document.createElement("div");
      box.className = "lv-kind-row";
      const top = document.createElement("div");
      top.className = "lv-kind-top";
      const title = document.createElement("strong");
      title.textContent = `Auto-review workers (${ar.dispatched} of ${ar.max_in_flight} in flight)`;
      const sub = document.createElement("span");
      sub.className = "lv-kind-counts";
      const capSuffix = arCapped ? ` · capped (${arCapped})` : "";
      sub.textContent = `${ar.queued} queued · ${ar.done} done · ${ar.failed} failed${capSuffix}`;
      top.append(title, sub);
      box.append(top, makeProgressBarSvg(ar.dispatched, ar.max_in_flight, `Auto-review in flight ${ar.dispatched} of ${ar.max_in_flight}`));
      frag.append(box);
    }

    const ul = document.createElement("ul");
    ul.className = "lv-kind-list";
    for (const k of queues.tasks.kinds || []) {
      const li = document.createElement("li");
      li.className = "lv-kind-row";
      const top = document.createElement("div");
      top.className = "lv-kind-top";
      top.append(makeLink(`/board/kind/${encodeURIComponent(k.kind)}/`, k.kind));
      const counts = document.createElement("span");
      counts.className = "lv-kind-counts";
      const slotPart = k.unbounded_tasks > 0 ? "unbounded slots" : plural(k.open_slots, "open slot");
      const backlogPart = k.backlog_tasks > 0 ? ` · ${k.backlog_tasks} backlog` : "";
      counts.textContent = `${plural(k.active_leases, "active lease")} · ${slotPart} (${plural(k.open_tasks, "task")})${backlogPart}`;
      top.append(counts);
      const totalCap = k.active_leases + k.open_slots;
      li.append(
        top,
        makeProgressBarSvg(
          k.active_leases,
          Math.max(1, totalCap),
          `${k.kind}: ${k.active_leases} active leases, ${k.open_slots} open slots`,
        ),
      );
      ul.append(li);
    }
    frag.append(ul);
    container.replaceChildren(frag);
  }

  function renderRecentEvents(container, events) {
    if (!container || !Array.isArray(events)) return;
    if (events.length === 0) {
      const p = document.createElement("p");
      p.className = "lv-clear";
      p.textContent = "No audit events recorded yet.";
      container.replaceChildren(p);
      return;
    }
    const ul = document.createElement("ul");
    ul.className = "lv-list";
    for (const ev of events) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "lv-item-top";
      const left = document.createElement("div");
      left.className = "lv-item-links";
      left.append(`#${ev.seq} · `, makeLink(`/audit/op/${encodeURIComponent(ev.op)}/`, ev.op));
      const href = objectHref(ev.object);
      const shortObj = /^[0-9a-f]{40}$/.test(ev.object) ? ev.object.slice(0, 10) : ev.object;
      left.append(" · ", href ? makeLink(href, shortObj) : makeVerbatim(shortObj));
      top.append(left, makeTimeEl(ev.at, true));
      const meta = document.createElement("div");
      meta.className = "lv-item-meta";
      const isSystem = ev.actor.startsWith("system:") || /^u\d+$/.test(ev.actor);
      meta.append("Actor: ", isSystem ? ev.actor : makeLink(`/people/${encodeURIComponent(ev.actor)}/`, ev.actor));
      if (ev.new_state) meta.append(` · state ${ev.new_state}`);
      li.append(top, meta);
      ul.append(li);
    }
    container.replaceChildren(ul);
  }

  // ---- Apply full payload to /status/live/ and /status/ ----------------------------------------------------

  function updateInlineStrip(data, rttMs) {
    if (!inlineStrip) return;
    const target = inlineStrip.querySelector("[data-inline-live-text]");
    if (!target) return;
    const att = data.stuck.summary.total_attention;
    const blk = data.stuck.summary.blocking_count;
    const trouble = serviceTrouble(data.service);
    const healthy = data.service.mode === "normal" && !trouble;
    const badgeLabel = data.service.mode === "normal" ? (trouble ? "degraded" : "live") : data.service.mode;
    const overloadPart = data.service.write_overload ? " · writes overloaded" : "";
    const triageWord = att === 0 ? "0 stuck" : blk > 0 ? `${plural(att, "item")} need triage (${blk} blocking)` : `${plural(att, "item")} need triage`;
    target.replaceChildren(
      makeTag(badgeLabel, healthy ? "good" : "bad", "Live API"),
      ` uptime ${fmtDurationSeconds(data.service.uptime_seconds)} · ${Math.round(rttMs)} ms${overloadPart} · `,
      `${plural(data.queues.tasks.active_leases, "active lease")} · ${data.throughput.windows["1h"].prs_merged} merged in 1h · `,
      att > 0 ? makeTag(triageWord, blk > 0 ? "bad" : "pending", "Triage") : triageWord,
      " · updated ",
      makeTimeEl(data.generated_at, true),
    );
  }

  function updatePollUptimeKpi(rttMs) {
    if (!root) return;
    const totalPolls = okPolls + failedPolls;
    const kpiLatency = root.querySelector("[data-kpi='latency']");
    if (totalPolls === 0) {
      if (kpiLatency) {
        kpiLatency.setAttribute("data-alert", "clear");
        const latTag = kpiLatency.querySelector("[data-kpi-tag]");
        if (latTag) latTag.replaceChildren(makeTag("waiting", "neutral", "Poll uptime"));
      }
      setText("[data-live-rtt]", "-- ms", root);
      setText("[data-live-rtt-sub]", "Waiting for first poll", root);
      renderLatencySparkline(root.querySelector("[data-spark-latency]"));
      return;
    }
    const availPct = ((okPolls / totalPolls) * 100).toFixed(totalPolls >= 10 && okPolls < totalPolls ? 1 : 0);
    const sortedRtts = samples.filter((s) => s.ok).map((s) => s.rttMs).sort((a, b) => a - b);
    const p95 = sortedRtts.length ? sortedRtts[Math.min(sortedRtts.length - 1, Math.floor(sortedRtts.length * 0.95))] : null;
    if (kpiLatency) {
      const alertState = okPolls === 0 ? "blocking" : failedPolls === 0 ? "clear" : "attention";
      const tagTone = okPolls === 0 ? "bad" : failedPolls === 0 ? "good" : "pending";
      kpiLatency.setAttribute("data-alert", alertState);
      const latTag = kpiLatency.querySelector("[data-kpi-tag]");
      if (latTag) latTag.replaceChildren(makeTag(`${availPct}% ok`, tagTone, "Poll uptime"));
    }
    if (typeof rttMs === "number") {
      setText("[data-live-rtt]", `${Math.round(rttMs)} ms`, root);
    } else if (okPolls === 0) {
      setText("[data-live-rtt]", "-- ms", root);
    }
    if (p95 !== null) {
      setText("[data-live-rtt-sub]", `p95 ${Math.round(p95)} ms · ${okPolls} of ${plural(totalPolls, "poll")} ok`, root);
    } else {
      setText("[data-live-rtt-sub]", `0 of ${plural(totalPolls, "poll")} ok (retrying)`, root);
    }
    renderLatencySparkline(root.querySelector("[data-spark-latency]"));
  }

  function updateDashboard(data, rttMs) {
    if (!root) return;
    const svc = data.service;
    const win = data.throughput.windows;
    const q = data.queues;
    const st = data.stuck;

    // 1) Service & Uptime KPI
    const trouble = serviceTrouble(svc);
    const healthy = svc.mode === "normal" && !trouble;
    const kpiService = root.querySelector("[data-kpi='service']");
    if (kpiService) {
      kpiService.setAttribute("data-alert", healthy ? "clear" : "blocking");
      const modeHost = kpiService.querySelector("[data-kpi-tag]");
      const modeLabel = svc.mode === "normal" && trouble ? "degraded" : svc.mode;
      if (modeHost) modeHost.replaceChildren(makeTag(modeLabel, healthy ? "good" : "bad", "Mode"));
    }
    setText("[data-live-uptime]", fmtDurationSeconds(svc.uptime_seconds), root);
    const wo = svc.write_overload;
    const woSuffix = wo ? ` · writes overloaded: ${wo.refusals_5m} refusals/5m, retry ${wo.retry_after}s` : "";
    setText(
      "[data-live-service-sub]",
      `release ${svc.release} · protocol ${svc.protocol_version} · RSS ${svc.memory.rss_mb} MB (heap ${svc.memory.heap_used_mb} MB)${woSuffix}`,
      root,
    );

    // 2) Poll Uptime & RTT Sparkline KPI
    updatePollUptimeKpi(rttMs);

    // 3) Stuck / Triage Summary KPI
    const kpiTriage = root.querySelector("[data-kpi='triage']");
    const att = st.summary.total_attention;
    const blk = st.summary.blocking_count;
    if (kpiTriage) {
      kpiTriage.setAttribute("data-alert", blk > 0 ? "blocking" : att > 0 ? "attention" : "clear");
      const triTag = kpiTriage.querySelector("[data-kpi-tag]");
      if (triTag) {
        triTag.replaceChildren(
          blk > 0
            ? makeTag(`${blk} blocking`, "bad", "Triage")
            : att > 0
              ? makeTag("attention", "pending", "Triage")
              : makeTag("all clear", "good", "Triage"),
        );
      }
    }
    setText("[data-live-triage-total]", att === 0 ? "0 stuck" : plural(att, "item"), root);
    setText(
      "[data-live-triage-sub]",
      att === 0
        ? "0 failing PRs · 0 stuck leases · 0 pending reviews"
        : `${plural(st.summary.categories_flagged, "category", "categories")} flagged · ${st.failing_prs.count} failing PRs · ${st.stale_leases.count} leases`,
      root,
    );

    // 4) Throughput KPI
    setText("[data-live-tp-headline]", `${win["1h"].prs_merged} merged / 1h`, root);
    setText(
      "[data-live-tp-sub]",
      `5m: ${win["5m"].prs_merged} merged, ${win["5m"].leases_claimed} claimed · 24h: ${win["24h"].prs_merged} merged, ${win["24h"].leases_claimed} claimed`,
      root,
    );
    const tpTag = root.querySelector("[data-kpi='throughput'] [data-kpi-tag]");
    if (tpTag) tpTag.replaceChildren(makeTag(`${win["1h"].points_awarded} pts / 1h`, "neutral", "Points"));

    // 5) Active Work & Window KPI
    setText("[data-live-work-headline]", `${plural(q.tasks.active_leases, "active lease")}`, root);
    const winPart = q.task_window ? `window ${q.task_window.on_offer}/${q.task_window.size} (${q.task_window.backlog} backlog)` : `${plural(q.tasks.open_tasks, "open task")}`;
    setText(
      "[data-live-work-sub]",
      `${plural(q.tasks.open_slots, "open slot")} · ${winPart} · ${plural(q.prs.open_total, "open PR")} (${q.prs.open_failing} failing)`,
      root,
    );
    const workTag = root.querySelector("[data-kpi='work'] [data-kpi-tag]");
    if (workTag) workTag.replaceChildren(makeTag(`${q.intake.pending} intake`, q.intake.pending > 0 ? "pending" : "neutral", "Intake"));

    // 6) Sync, Audit & Export KPI
    const syncSha = svc.content_sync.latest_sha ? svc.content_sync.latest_sha.slice(0, 8) : "boot";
    const syncAge = svc.content_sync.age_seconds !== null ? `${fmtDurationSeconds(svc.content_sync.age_seconds)} ago` : "at startup";
    setText("[data-live-sync-headline]", `#${svc.audit.total_entries.toLocaleString("en-US")}`, root);
    const exportPart = manifestInfo
      ? `export ${manifestInfo.chainOk ? "chain ok" : "chain mismatch"} (${fmtDurationSeconds(manifestInfo.ageSec)} old)`
      : `sync ${syncSha} (${syncAge})`;
    const arBudget = data.throughput?.budgets?.auto_review || {};
    const bugBudget = data.throughput?.budgets?.bug_reports_today || {};
    const arCapSuffix = arBudget.capped ? ` (${arBudget.capped})` : "";
    setText(
      "[data-live-sync-sub]",
      `sync ${syncSha} (${syncAge}) · ${exportPart} · AI ${fmtUsd(arBudget.day_usd)}/${fmtCap(arBudget.day_cap_usd)}${arCapSuffix} · bugs ${bugBudget.new_issues ?? 0}/${bugBudget.new_issue_cap ?? "?"}`,
      root,
    );
    const syncTag = root.querySelector("[data-kpi='sync'] [data-kpi-tag]");
    if (syncTag) {
      const okSync = svc.content_sync.last_outcome !== "failed" && (!manifestInfo || manifestInfo.chainOk);
      syncTag.replaceChildren(makeTag(okSync ? "synced" : "check sync", okSync ? "good" : "bad", "Sync"));
    }

    // Filter button counts
    const countsByCat = {
      all: att,
      "failing-prs": st.failing_prs.count,
      "stale-leases": st.stale_leases.count,
      "auto-review": st.auto_review.failed_count + st.auto_review.stalled_dispatched_count + st.auto_review.provisional_unconfirmed_count + st.auto_review.prover_unverified_count,
      "pending-questions": st.pending_questions.count,
      "aging-intake": st.aging_intake.total_in_intake,
      "open-reports": st.open_reports.count,
    };
    for (const btn of root.querySelectorAll("[data-triage-filter]")) {
      const key = btn.getAttribute("data-triage-filter");
      const base = btn.getAttribute("data-label") || key;
      const n = countsByCat[key] ?? 0;
      btn.textContent = `${base} (${n})`;
    }

    // Render all 6 Triage Cards
    renderFailingPrs(root.querySelector("[data-triage-card='failing-prs']"), st.failing_prs);
    renderStaleLeases(root.querySelector("[data-triage-card='stale-leases']"), st.stale_leases);
    renderAutoReviewTriage(root.querySelector("[data-triage-card='auto-review']"), st.auto_review);
    renderPendingQuestions(root.querySelector("[data-triage-card='pending-questions']"), st.pending_questions);
    renderAgingIntake(root.querySelector("[data-triage-card='aging-intake']"), st.aging_intake);
    renderOpenReports(root.querySelector("[data-triage-card='open-reports']"), st.open_reports);

    // Render 4 Throughput Charts & Window Summaries
    const setWinCells = (chartName, getter) => {
      const card = root.querySelector(`[data-chart-card='${chartName}']`);
      if (!card) return;
      for (const k of ["5m", "15m", "1h", "24h"]) {
        const el = card.querySelector(`[data-win='${k}']`);
        if (el) el.textContent = getter(win[k]);
      }
    };
    setWinCells("merges", (w) => `${w.prs_merged} / ${w.submissions}`);
    renderBucketsChart(root.querySelector("[data-chart='merges']"), data.throughput.buckets_5m, "merges", "submissions", "Merges and submissions");

    setWinCells("leases", (w) => `${w.leases_claimed} / ${w.leases_fulfilled}`);
    setText(
      "[data-leases-extra]",
      `1h exits: ${win["1h"].leases_fulfilled} fulfilled, ${win["1h"].leases_released} released, ${win["1h"].leases_expired} expired · 24h: ${win["24h"].leases_fulfilled} fulfilled, ${win["24h"].leases_released} released, ${win["24h"].leases_expired} expired`,
      root,
    );
    renderBucketsChart(root.querySelector("[data-chart='leases']"), data.throughput.buckets_5m, "claims", "fulfilled", "Lease claims and fulfillments");

    setWinCells("ledger", (w) => `${w.ledger_entries} (${w.points_awarded}p)`);
    renderBucketsChart(root.querySelector("[data-chart='ledger']"), data.throughput.buckets_5m, "settlements", null, "Ledger settlements");

    setWinCells("deliveries", (w) => `${w.webhook_deliveries} / ${w.auto_reviews_done}`);
    renderBucketsChart(root.querySelector("[data-chart='deliveries']"), data.throughput.buckets_5m, "deliveries", "auto_reviews", "Webhook deliveries and auto-reviews");

    // Render Queues & Live Events
    renderQueues(root.querySelector("[data-live-queues]"), q, arBudget.capped);
    renderRecentEvents(root.querySelector("[data-live-events]"), data.recent_events);
  }

  function updateToolbarStatus(state, detailNodeOrText, genIso) {
    if (!root) return;
    const connHost = root.querySelector("[data-live-conn]");
    if (connHost) {
      const tone = state === "polling" ? "good" : state === "paused" ? "neutral" : "pending";
      connHost.replaceChildren(makeTag(state, tone, "Monitor"));
    }
    const updatedHost = root.querySelector("[data-live-updated]");
    if (updatedHost) {
      updatedHost.replaceChildren();
      if (genIso) updatedHost.append("Updated ", makeTimeEl(genIso, true));
      if (detailNodeOrText) updatedHost.append(genIso ? " · " : "", detailNodeOrText);
    }
  }

  async function maybeCheckManifest() {
    const now = Date.now();
    if (now - lastManifestCheckAt < 30_000) return;
    lastManifestCheckAt = now;
    try {
      const res = await fetch(MANIFEST_URL, { credentials: "omit", signal: AbortSignal.timeout(8_000) });
      if (!res.ok) return;
      const m = await res.json();
      if (m && typeof m.exported_at === "string") {
        const expMs = Date.parse(m.exported_at);
        manifestInfo = {
          chainOk: m.audit?.chain_ok !== false,
          ageSec: Number.isFinite(expMs) ? Math.max(0, Math.floor((Date.now() - expMs) / 1000)) : 0,
        };
      }
    } catch {
      // Optional static export manifest check; ignore in local builds without /data/api-manifest.json.
    }
  }

  function updateInlineStripUnreachable(label) {
    if (!inlineStrip) return;
    const target = inlineStrip.querySelector("[data-inline-live-text]");
    if (!target) return;
    target.replaceChildren(
      makeTag("unreachable", "bad", "Live API"),
      ` live Task API check failed (${label}) — component table below reflects an earlier static snapshot`,
    );
  }

  async function pollOnce() {
    if (inFlight) return;
    inFlight = true;
    const t0 = performance.now();
    let httpFailure = null;
    try {
      const res = await fetch(LIVE_URL, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(8_000) });
      const rttMs = Math.max(1, performance.now() - t0);
      if (res.status === 204) {
        updateToolbarStatus("standby", "Live API endpoint unavailable in offline snapshot build");
        return;
      }
      if (!res.ok) {
        httpFailure = `HTTP ${res.status}`;
        throw new Error(httpFailure);
      }
      const data = await res.json();
      if (!data || data.schema !== "shrincs-live-status/1") throw new Error("Unexpected live schema");
      await maybeCheckManifest();
      pollSeq++;
      okPolls++;
      samples.push({ ok: true, rttMs, at: Date.now() });
      if (samples.length > MAX_SAMPLES) samples.shift();
      updateInlineStrip(data, rttMs);
      updateDashboard(data, rttMs);
      updateToolbarStatus(paused ? "paused" : "polling", `poll #${pollSeq} · ${Math.round(rttMs)} ms`, data.generated_at);
    } catch {
      const rttMs = Math.max(1, performance.now() - t0);
      const isLocalPreview = typeof location !== "undefined" && (location.hostname === "localhost" || location.hostname === "127.0.0.1");
      // On the local static preview server (no API backend), keep initial static markup clean on network failure at poll 0.
      if (pollSeq > 0 || httpFailure !== null || !isLocalPreview) {
        failedPolls++;
        samples.push({ ok: false, rttMs, at: Date.now() });
        if (samples.length > MAX_SAMPLES) samples.shift();
        updatePollUptimeKpi(null);
        updateInlineStripUnreachable(httpFailure || "timeout");
        updateToolbarStatus("retrying", `poll delayed (${failedPolls} missed)`);
      } else {
        updateToolbarStatus("standby", "Live API endpoint unavailable in offline snapshot build");
      }
    } finally {
      inFlight = false;
      scheduleNext();
    }
  }

  function scheduleNext() {
    if (timerId !== null) clearTimeout(timerId);
    timerId = null;
    if (paused) {
      setText("[data-live-countdown]", "paused", root || document);
      return;
    }
    // On /status/ summary page, throttle background tabs to 30 s; on /status/live/ keep polling at chosen cadence (min 10 s if hidden).
    const isDedicated = Boolean(root && root.getAttribute("data-live-mode") === "full");
    const effectiveMs = document.hidden ? Math.max(intervalMs, isDedicated ? 10_000 : 30_000) : intervalMs;
    nextPollAt = Date.now() + effectiveMs;
    updateCountdownText();
    timerId = setTimeout(() => { void pollOnce(); }, effectiveMs);
  }

  function updateCountdownText() {
    if (!root || paused) return;
    const remSec = Math.max(0, Math.ceil((nextPollAt - Date.now()) / 1000));
    setText("[data-live-countdown]", `next in ${remSec}s`, root);
  }

  // ---- Wire Interactive Controls ---------------------------------------------------------------------------
  if (root) {
    for (const btn of root.querySelectorAll("[data-poll-interval]")) {
      btn.addEventListener("click", () => {
        const next = Number(btn.getAttribute("data-poll-interval"));
        if (!Number.isFinite(next) || next < 2000) return;
        intervalMs = next;
        for (const b of root.querySelectorAll("[data-poll-interval]")) {
          b.setAttribute("aria-pressed", b === btn ? "true" : "false");
        }
        if (paused) {
          paused = false;
          const pauseBtn = root.querySelector("[data-live-pause]");
          if (pauseBtn) {
            pauseBtn.setAttribute("aria-pressed", "false");
            pauseBtn.textContent = "Pause";
          }
        }
        void pollOnce();
      });
    }

    const pauseBtn = root.querySelector("[data-live-pause]");
    if (pauseBtn) {
      pauseBtn.addEventListener("click", () => {
        paused = !paused;
        pauseBtn.setAttribute("aria-pressed", paused ? "true" : "false");
        pauseBtn.textContent = paused ? "Resume" : "Pause";
        if (paused) {
          if (timerId !== null) clearTimeout(timerId);
          timerId = null;
          updateToolbarStatus("paused", `paused at poll #${pollSeq}`);
          setText("[data-live-countdown]", "paused", root);
        } else {
          void pollOnce();
        }
      });
    }

    const refreshBtn = root.querySelector("[data-live-refresh]");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", () => {
        void pollOnce();
      });
    }

    for (const btn of root.querySelectorAll("[data-triage-filter]")) {
      btn.addEventListener("click", () => {
        activeFilter = btn.getAttribute("data-triage-filter") || "all";
        for (const b of root.querySelectorAll("[data-triage-filter]")) {
          b.setAttribute("aria-pressed", b === btn ? "true" : "false");
        }
        for (const card of root.querySelectorAll("[data-triage-card]")) {
          const cat = card.getAttribute("data-triage-card");
          card.hidden = activeFilter !== "all" && cat !== activeFilter;
        }
      });
    }

    countdownId = setInterval(updateCountdownText, 1000);
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !paused) void pollOnce();
  });

  window.addEventListener("pagehide", () => {
    if (timerId !== null) clearTimeout(timerId);
    if (countdownId !== null) clearInterval(countdownId);
  });

  void pollOnce();
})();
