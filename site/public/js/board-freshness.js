// Keep the published grouping and reading position. Task slots and leaderboard rankings refresh in place.
(() => {
  const notice = document.querySelector("[data-new-snapshot]");
  if (!notice) return; // Offline build without an API snapshot.
  const freshness = notice.closest("[data-snapshot-time]");
  const published = Date.parse(freshness.dataset.snapshotTime);
  const slots = document.querySelector("[data-slot-update]");
  const lbUpdate = document.querySelector("[data-lb-update]");
  const lbPage = document.querySelector("[data-lb-page]");
  const summary = document.querySelector("[data-board-count]");
  const rows = [...document.querySelectorAll("[data-task][data-group]")];
  const overview = !!document.querySelector("[data-board]");
  const minute = 60_000;
  let lastUpdate = published;
  let lastLbUpdate = published;
  let checking = false;

  const parseOptionalInt = (raw) => {
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  let lastLbEntryCount = parseOptionalInt(freshness.dataset.ledgerEntryCount);
  let lastLbMaxSeq = parseOptionalInt(freshness.dataset.ledgerMaxSeq);

  async function readJson(url) {
    const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw Error("Board refresh unavailable");
    return response.json();
  }

  async function checkPublication() {
    const manifest = await readJson("/data/content-manifest.json");
    if (manifest.schema === "shrincs-content-manifest/1" && Date.parse(manifest.generated_from_snapshot) > published) {
      notice.hidden = false;
    }
  }

  // Counts as lib/format.ts num() prints them: "23,649".
  const num = (n) => n.toLocaleString("en-US");
  const plural = (n, word, many) => `${num(n)} ${n === 1 ? word : (many ?? `${word}s`)}`;
  const fulfilledText = (n) => n ? `, ${num(n)} fulfilled` : "";

  function updateRow(row, task) {
    const { active, slots, fulfilled, holders, state } = task;
    const occupancy = slots === 0 ? `${num(active)} leased, no slot limit` : `${num(active)} of ${plural(slots, "slot")} leased`;
    row.querySelector("[data-slots]").textContent = occupancy + fulfilledText(fulfilled);
    row.querySelector("[data-state-change]").textContent = state === row.dataset.group ? "" : ` · Now ${state.replaceAll("-", " ")}`;

    const names = row.querySelector("[data-holders]");
    // Preserve focus and the static person links when nobody has changed.
    const previous = [...names.querySelectorAll("a")].map((a) => a.textContent);
    if (previous.join(",") === holders.join(",") && !names.hasAttribute("data-unknown") && holders.length === active) return;
    names.replaceChildren();
    names.toggleAttribute("data-unknown", holders.length < active);
    if (active && overview) names.append(" · held by ");
    for (const [i, login] of holders.entries()) {
      const link = document.createElement("a");
      link.href = `/people/${encodeURIComponent(login)}/`;
      link.textContent = login;
      names.append(i ? ", " : "", link);
    }
    if (holders.length < active) names.append(holders.length ? ", others" : "unlisted contributor");
    if (!active && !overview) names.append("Nobody");
  }

  async function refreshSlots() {
    const board = await readJson("/api/v1/board");
    const at = Date.parse(board.generated_at);
    const validCount = (n) => Number.isSafeInteger(n) && n >= 0;
    if (board.schema !== "shrincs-board/1" || typeof board.generated_at !== "string" || !Number.isFinite(at) ||
        Date.now() - at > 2 * minute || at > Date.now() + minute ||
        !Array.isArray(board.tasks) || !board.tasks.length) throw Error("Invalid board snapshot");
    if (at < lastUpdate) throw Error("Older board snapshot");
    const tasks = new Map();
    for (const task of board.tasks) {
      if (typeof task.id !== "string" || !task.id || tasks.has(task.id) || typeof task.state !== "string" ||
          ![task.active, task.slots, task.fulfilled].every(validCount) || !Array.isArray(task.holders) ||
          task.holders.length > task.active || !task.holders.every((login) => typeof login === "string" && /^[\w-]+$/.test(login))) {
        throw Error("Invalid board task");
      }
      tasks.set(task.id, task);
    }
    // Capped columns omit most tasks. Count the complete published set, including repo-only tasks
    // not yet imported by the API, and never replace a good reading with a partial response.
    const local = overview ? new Map(JSON.parse(summary.dataset.localSlots)) :
      new Map(rows.filter((r) => r.hasAttribute("data-local-slots")).map((r) => [r.dataset.task, Number(r.dataset.localSlots)]));
    const ids = overview ? [...summary.dataset.liveTasks.split(" ").filter(Boolean), ...local.keys()] : rows.map((r) => r.dataset.task);
    // A task with 0 slots has no slot limit: its leases fill no slot and are named apart (as totalsText in
    // src/lib/board.ts does for the built page).
    let active = 0, unlimited = 0, capacity = 0, fulfilled = 0;
    for (const id of ids) {
      const task = tasks.get(id);
      if (!task && !local.has(id)) throw Error("Incomplete board snapshot");
      const limit = task?.slots ?? local.get(id);
      if (limit === 0) unlimited += task?.active ?? 0;
      else active += task?.active ?? 0;
      capacity += limit;
      fulfilled += task?.fulfilled ?? 0;
    }
    for (const row of rows) {
      const task = tasks.get(row.dataset.task);
      if (task) updateRow(row, task);
    }
    const occupancy = !ids.length ? "" : capacity === 0 ? ` · ${num(unlimited)} leased, no slot limit` :
      ` · ${num(active)} of ${plural(capacity, "slot")} leased` + (unlimited ? ` · ${num(unlimited)} leased with no slot limit` : "");
    summary.textContent = plural(ids.length, "task") + occupancy + (fulfilled ? ` · ${num(fulfilled)} fulfilled` : "");
    lastUpdate = at;
    const time = document.createElement("time");
    time.dateTime = new Date(at).toISOString();
    time.textContent = time.dateTime.slice(11, 16) + " UTC";
    slots.replaceChildren(" Slots updated ", time, ".");
    const extra = tasks.size + [...local.keys()].filter((id) => !tasks.has(id)).length - ids.length;
    if (overview && extra > 0) slots.append(` ${plural(extra, "new task")} pending publication.`);
  }

  // ---- Leaderboards live hydration (ADR 2001 static-first, zero innerHTML, fail-closed) ----

  const SVG_NS = "http://www.w3.org/2000/svg";
  const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const SPAN_RE = /^(?:<1h|\d+h|\d+\.\dd|—)$/;
  const TIER_RE = /^T[0-5]$/;
  const VALID_BOARDS = new Set([
    "overall", "rising", "velocity", "reviewers",
    "findings", "reviews", "proofs", "crosstest", "knowledge", "questions",
    "core-protocol", "core-consensus", "core-node", "core-libraries", "auxiliary-apps",
  ]);
  const VALID_WINDOWS = new Set(["all", "30d", "7d", "24h"]);
  const TRACK_COLUMNS = [
    ["findings", "Findings"],
    ["reviews", "Reviews"],
    ["proofs", "Proofs"],
    ["crosstest", "Cross-testing"],
    ["knowledge", "Knowledge"],
    ["questions", "Questions"],
  ];
  const WHEN_LABEL = {
    all: "yet",
    "30d": "in the last 30 days",
    "7d": "in the last 7 days",
    "24h": "in the last 24 hours",
  };
  const BAR_W = 144;
  const REVIEWER_MIN = 10;
  const VELOCITY_MIN_HOURS = 24;
  const VELOCITY_MIN_ITEMS = 10;

  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const validInt = (n) => typeof n === "number" && Number.isSafeInteger(n);
  const validNonNegInt = (n) => validInt(n) && n >= 0;
  const validPosInt = (n) => validInt(n) && n > 0;
  const validRate = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
  const validAgents = (a) => Array.isArray(a) && a.every((s) => typeof s === "string" && s.length <= 200);
  const validPersonBase = (r) =>
    isObj(r) &&
    validPosInt(r.id) &&
    typeof r.login === "string" && LOGIN_RE.test(r.login) &&
    typeof r.profile_key === "string" && LOGIN_RE.test(r.profile_key);

  const validUniqueRows = (list, check) => {
    if (!Array.isArray(list)) return false;
    const seen = new Set();
    for (const r of list) {
      if (!check(r) || seen.has(r.id)) return false;
      seen.add(r.id);
    }
    return true;
  };

  const validWorkSplit = (s) =>
    isObj(s) &&
    [s.total_cp, s.findings_cp, s.reviews_cp, s.nulls_cp, s.other_cp, s.substantive_cp].every(validInt);

  const validConfirmed = (c) =>
    isObj(c) &&
    [c.accepted, c.refuted, c.duplicate, c.in_review, c.decided].every(validNonNegInt) &&
    (c.rate === null || validRate(c.rate));

  const validSplitRow = (r) =>
    validPersonBase(r) &&
    validInt(r.centipoints) &&
    validNonNegInt(r.entries) &&
    (r.joined_date === null || (typeof r.joined_date === "string" && DATE_RE.test(r.joined_date))) &&
    typeof r.active_span_label === "string" && SPAN_RE.test(r.active_span_label) &&
    typeof r.velocity_qualified === "boolean" &&
    (r.velocity_cp_per_day === null || validInt(r.velocity_cp_per_day)) &&
    isObj(r.tracks) &&
    ["findings", "reviews", "proofs", "crosstest", "knowledge", "questions", "other"].every((k) => validInt(r.tracks[k])) &&
    validAgents(r.agents);

  const validBoardRow = (r) =>
    validPersonBase(r) && validInt(r.centipoints) && validNonNegInt(r.entries) && validAgents(r.agents);

  const validRisingRow = (r) =>
    validPersonBase(r) &&
    validInt(r.gain_cp) &&
    validInt(r.total_cp) &&
    validPosInt(r.overall_rank) &&
    (r.prior_rank === null || validPosInt(r.prior_rank)) &&
    (r.rank_climb === null || validInt(r.rank_climb)) &&
    (r.joined_date === null || (typeof r.joined_date === "string" && DATE_RE.test(r.joined_date))) &&
    typeof r.active_span_label === "string" && SPAN_RE.test(r.active_span_label) &&
    validNonNegInt(r.credited_items) &&
    typeof r.velocity_qualified === "boolean" &&
    (r.velocity_cp_per_day === null || validInt(r.velocity_cp_per_day)) &&
    validConfirmed(r.confirmed_findings) &&
    validWorkSplit(r.split) &&
    validAgents(r.agents);

  const validReviewerRow = (r) =>
    validPersonBase(r) &&
    validNonNegInt(r.matched) &&
    validNonNegInt(r.decided) &&
    r.matched <= r.decided &&
    validRate(r.rate) &&
    validAgents(r.agents);

  const validContributorRow = (r) =>
    validPersonBase(r) &&
    (r.tier === null || (typeof r.tier === "string" && TIER_RE.test(r.tier))) &&
    validInt(r.centipoints);

  const validSummaryEntry = (e, checkLeader) =>
    isObj(e) &&
    typeof e.key === "string" &&
    validNonNegInt(e.total_ranked) &&
    (e.leader === null || (validPersonBase(e.leader) && checkLeader(e.leader)));

  const formatPoints = (cp) => {
    const sign = cp < 0 ? "−" : "";
    const abs = Math.abs(cp);
    return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
  };
  const fmtShort = (cp) => (cp === 0 ? "0" : formatPoints(cp));
  const fmtClimb = (c) => (c === null ? "New" : c > 0 ? `+${c}` : c === 0 ? "=" : `−${Math.abs(c)}`);
  const fmtConfirmed = (cf) => {
    if (cf.decided > 0) return `${cf.accepted}/${cf.decided} (${Math.round((cf.rate ?? 0) * 100)}%)`;
    if (cf.in_review > 0) return `0 decided (${cf.in_review} open)`;
    return "0 filed";
  };
  const ledgerFreshnessLabel = (count, maxSeq) =>
    count === 0 || maxSeq === null ? "ledger empty" : `ledger entries ${num(count)}, latest #${maxSeq}`;

  // Always derive person URLs from server-provided profile_key, never from login.
  const personHref = (profileKey) => `/people/${encodeURIComponent(profileKey)}/`;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function syncPersonLink(container, id, login, profileKey) {
    const href = personHref(profileKey);
    const idStr = String(id);
    const existing = container.querySelector("a[data-person]");
    if (existing) {
      if (existing.getAttribute("href") !== href) existing.href = href;
      if (existing.dataset.person !== idStr) existing.dataset.person = idStr;
      if (existing.textContent !== login) existing.textContent = login;
      return;
    }
    const link = document.createElement("a");
    link.href = href;
    link.dataset.person = idStr;
    link.textContent = login;
    container.replaceChildren(link);
  }

  function syncAgentsCell(cell, agents) {
    if (agents.length === 0) {
      cell.replaceChildren(el("span", "muted", "None declared"));
      return;
    }
    const ul = el("ul", "lb-agents");
    for (const a of agents) ul.append(el("li", null, a));
    cell.replaceChildren(ul);
  }

  function syncVelocityCell(cell, qualified, cpPerDay) {
    if (qualified && cpPerDay !== null) {
      cell.textContent = `${formatPoints(cpPerDay)}/d`;
    } else {
      cell.replaceChildren(el("span", "muted", "warming up"));
    }
  }

  function buildSplitBar(row) {
    const s = row.split;
    const posF = Math.max(0, s.findings_cp);
    const posR = Math.max(0, s.reviews_cp);
    const posO = Math.max(0, s.other_cp);
    const posN = Math.max(0, s.nulls_cp);
    const sum = posF + posR + posO + posN;
    if (sum <= 0) return null;
    const raw = [
      { key: "findings", cp: posF, label: `Findings +${formatPoints(posF)}` },
      { key: "reviews", cp: posR, label: `Reviews & fact-checks +${formatPoints(posR)}` },
      { key: "other", cp: posO, label: `Proofs, vectors, knowledge & breadth +${formatPoints(posO)}` },
      { key: "nulls", cp: posN, label: `Null results +${formatPoints(posN)}` },
    ].filter((seg) => seg.cp > 0);
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "lb-split-bar");
    svg.setAttribute("viewBox", `0 0 ${BAR_W} 8`);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `Work split for person ${row.id}`);
    let cursor = 0;
    for (let i = 0; i < raw.length; i++) {
      const seg = raw[i];
      const w = Math.min(
        i === raw.length - 1 ? Math.max(1, BAR_W - cursor) : Math.max(1, Math.round((seg.cp / sum) * BAR_W)),
        BAR_W - cursor,
      );
      if (w <= 0) continue;
      const rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("class", `lb-seg lb-seg--${seg.key}`);
      rect.setAttribute("x", String(cursor));
      rect.setAttribute("y", "0");
      rect.setAttribute("width", String(w));
      rect.setAttribute("height", "8");
      const title = document.createElementNS(SVG_NS, "title");
      title.textContent = seg.label;
      rect.append(title);
      svg.append(rect);
      cursor += w;
    }
    return svg;
  }

  function reconcileRows(tbody, list, createRow, updateRow) {
    const focused = tbody.contains(document.activeElement) ? document.activeElement : null;
    const existing = new Map();
    for (const tr of tbody.querySelectorAll("tr[data-lb-row]")) {
      existing.set(tr.dataset.lbRow, tr);
    }
    const kept = new Set();
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const key = String(item.id);
      kept.add(key);
      let tr = existing.get(key);
      if (!tr) tr = createRow(item);
      updateRow(tr, item, i);
      const currentAtI = tbody.children[i];
      if (currentAtI !== tr) tbody.insertBefore(tr, currentAtI || null);
    }
    for (const [key, tr] of existing) {
      if (!kept.has(key)) tr.remove();
    }
    if (focused && focused.isConnected && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }

  function buildEmptyNotice(host) {
    const kind = host.dataset.lbKind;
    const [board, win] = (host.dataset.lbHost || "").split("/");
    const when = WHEN_LABEL[win] || "yet";
    const joinEmpty = host.dataset.lbJoinEmpty === "1";
    const p = el("p", "empty");
    p.setAttribute("data-leaderboard-empty", "");
    if (kind === "rising" || kind === "velocity") {
      p.setAttribute("data-rising-empty", `${board}/${win}`);
      p.append(
        kind === "velocity"
          ? `Nobody has qualified for points velocity ${when} (minimum ${VELOCITY_MIN_HOURS} hours since first credit or ${VELOCITY_MIN_ITEMS} credited items).`
          : `No positive point gains were posted ${when}.`,
      );
      if (joinEmpty) {
        const a = el("a", null, "how to join");
        a.href = "/join/";
        p.append(" Points post after a verified outcome: ", a, ".");
      }
      return p;
    }
    if (kind === "reviewers") {
      p.append(`Nobody has ${REVIEWER_MIN} decided reviews ${when}.`);
      if (joinEmpty) {
        const a = el("a", null, "how to join");
        a.href = "/join/";
        p.append(" A review counts here once its finding is decided: ", a, ".");
      }
      return p;
    }
    p.append(win === "all" ? "Nobody is ranked yet." : `No points were posted ${when}.`);
    if (joinEmpty) {
      const a = el("a", null, "how to join");
      a.href = "/join/";
      p.append(" Points post after a verified outcome: ", a, ".");
    }
    return p;
  }

  function ensureTable(host, kind, showOther) {
    let table = host.querySelector("table[data-leaderboard]");
    const compact = host.dataset.lbCompact === "1";
    const id = host.dataset.lbHost;
    const [, win] = id.split("/");
    if (!table) {
      const scroll = el("div", "table-scroll lb-scroll");
      scroll.tabIndex = 0;
      scroll.setAttribute("role", "region");
      scroll.setAttribute("aria-label", host.dataset.lbLabel || id);
      if (kind === "split") scroll.setAttribute("aria-describedby", "lb-other-note");
      table = el(
        "table",
        kind === "split"
          ? "bd-table lb-table lb-main"
          : kind === "rising" || kind === "velocity"
            ? "bd-table lb-table lb-rising-table"
            : "bd-table lb-table",
      );
      table.dataset.leaderboard = id;
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      const addTh = (label, cls, attr) => {
        const th = el("th", cls, label);
        th.scope = "col";
        if (attr) th.setAttribute(attr, "");
        htr.append(th);
      };
      if (kind === "reviewers") {
        addTh("Rank");
        addTh("Person");
        addTh("Match rate", "num");
        addTh("Matched of decided", "num");
        if (!compact) addTh("Declared agents");
      } else if (kind === "rising") {
        addTh("Rank");
        addTh("Climb");
        addTh("Person");
        addTh("Gain", "num");
        addTh("Joined · span");
        addTh("Velocity", "num");
        addTh("Confirmed findings", "num");
        addTh("Findings / Reviews / Nulls / Other");
      } else if (kind === "velocity") {
        addTh("Rank");
        addTh("Person");
        addTh("Velocity", "num");
        addTh("Joined · span");
        addTh(win === "all" ? "Points" : "Gain", "num");
        addTh("Credited items", "num");
        addTh("Confirmed findings", "num");
        addTh("Findings / Reviews / Nulls / Other");
      } else {
        addTh("Rank");
        addTh("Person");
        addTh("Points", "num");
        if (!compact) addTh("Entries", "num");
        if (kind === "split") {
          addTh("Joined", "lb-col-meta");
          addTh("Velocity", "lb-col-num");
          for (const [, label] of TRACK_COLUMNS) addTh(label, "num");
          if (showOther) addTh("Other", "num", "data-lb-other-col");
        }
        if (!compact) addTh("Declared agents");
      }
      thead.append(htr);
      table.append(thead, document.createElement("tbody"));
      scroll.append(table);
      const children = [scroll];
      if (kind === "split") {
        const note = el("p", "note");
        note.id = "lb-other-note";
        note.setAttribute("data-lb-other-note", "");
        note.append(
          el("strong", null, "Other"),
          " holds points outside the regular tracks, including promoted misalignments and graveyard mission checks. Rising climbers groups the former with Findings and the latter with Reviews.",
        );
        children.push(note);
      }
      host.replaceChildren(...children);
    } else if (kind === "split") {
      const htr = table.querySelector("thead tr");
      const otherTh = htr?.querySelector("[data-lb-other-col]");
      if (showOther && !otherTh && htr) {
        const th = el("th", "num", "Other");
        th.scope = "col";
        th.setAttribute("data-lb-other-col", "");
        htr.insertBefore(th, htr.lastElementChild);
      } else if (!showOther && otherTh) {
        otherTh.remove();
      }
    }
    return table.querySelector("tbody");
  }

  function renderHost(host, list, showOther = false) {
    if (!host) return;
    const kind = host.dataset.lbKind;
    const compact = host.dataset.lbCompact === "1";
    const [, win] = (host.dataset.lbHost || "").split("/");
    if (list.length === 0) {
      if (!host.querySelector("[data-leaderboard-empty]")) {
        host.replaceChildren(buildEmptyNotice(host));
      }
      return;
    }
    const tbody = ensureTable(host, kind, showOther);

    if (kind === "split") {
      reconcileRows(
        tbody,
        list,
        (r) => {
          const tr = document.createElement("tr");
          tr.dataset.lbRow = String(r.id);
          const rank = el("td", "lb-rank"); rank.setAttribute("data-lb-rank", "");
          const person = el("td", "lb-person"); person.setAttribute("data-lb-person", "");
          const pts = el("td", "num lb-points"); pts.setAttribute("data-lb-points", "");
          const entries = el("td", "num"); entries.setAttribute("data-lb-entries", "");
          const joined = el("td", "lb-joined"); joined.setAttribute("data-lb-joined", "");
          const vel = el("td", "lb-velocity"); vel.setAttribute("data-lb-velocity", "");
          tr.append(rank, person, pts, entries, joined, vel);
          for (const [k] of TRACK_COLUMNS) {
            const td = el("td", "num");
            td.dataset.lbTrack = k;
            tr.append(td);
          }
          if (showOther) {
            const td = el("td", "num");
            td.dataset.lbTrack = "other";
            tr.append(td);
          }
          const agents = el("td"); agents.setAttribute("data-lb-agents", "");
          tr.append(agents);
          return tr;
        },
        (tr, r, i) => {
          tr.querySelector("[data-lb-rank]").textContent = String(i + 1);
          syncPersonLink(tr.querySelector("[data-lb-person]"), r.id, r.login, r.profile_key);
          tr.querySelector("[data-lb-points]").textContent = formatPoints(r.centipoints);
          tr.querySelector("[data-lb-entries]").textContent = String(r.entries);
          tr.querySelector("[data-lb-joined]").textContent = r.joined_date ? `${r.joined_date} · ${r.active_span_label}` : "—";
          syncVelocityCell(tr.querySelector("[data-lb-velocity]"), r.velocity_qualified, r.velocity_cp_per_day);
          for (const [k] of TRACK_COLUMNS) {
            const td = tr.querySelector(`[data-lb-track="${k}"]`);
            const cp = r.tracks[k];
            td.className = cp === 0 ? "num bd-zero" : "num";
            td.textContent = fmtShort(cp);
          }
          let otherTd = tr.querySelector('[data-lb-track="other"]');
          if (showOther) {
            if (!otherTd) {
              otherTd = el("td", "num");
              otherTd.dataset.lbTrack = "other";
              tr.insertBefore(otherTd, tr.querySelector("[data-lb-agents]"));
            }
            const cp = r.tracks.other;
            otherTd.className = cp === 0 ? "num bd-zero" : "num";
            otherTd.textContent = fmtShort(cp);
          } else if (otherTd) {
            otherTd.remove();
          }
          syncAgentsCell(tr.querySelector("[data-lb-agents]"), r.agents);
        },
      );
      return;
    }

    if (kind === "board") {
      reconcileRows(
        tbody,
        list,
        (r) => {
          const tr = document.createElement("tr");
          tr.dataset.lbRow = String(r.id);
          const rank = el("td", "lb-rank"); rank.setAttribute("data-lb-rank", "");
          const person = el("td", "lb-person"); person.setAttribute("data-lb-person", "");
          const pts = el("td", "num lb-points"); pts.setAttribute("data-lb-points", "");
          tr.append(rank, person, pts);
          if (!compact) {
            const entries = el("td", "num"); entries.setAttribute("data-lb-entries", "");
            const agents = el("td"); agents.setAttribute("data-lb-agents", "");
            tr.append(entries, agents);
          }
          return tr;
        },
        (tr, r, i) => {
          tr.querySelector("[data-lb-rank]").textContent = String(i + 1);
          syncPersonLink(tr.querySelector("[data-lb-person]"), r.id, r.login, r.profile_key);
          tr.querySelector("[data-lb-points]").textContent = formatPoints(r.centipoints);
          if (!compact) {
            tr.querySelector("[data-lb-entries]").textContent = String(r.entries);
            syncAgentsCell(tr.querySelector("[data-lb-agents]"), r.agents);
          }
        },
      );
      return;
    }

    if (kind === "rising" || kind === "velocity") {
      reconcileRows(
        tbody,
        list,
        (r) => {
          const tr = document.createElement("tr");
          tr.dataset.lbRow = String(r.id);
          const rank = el("td", "lb-rank"); rank.setAttribute("data-lb-rank", "");
          tr.append(rank);
          if (kind === "rising") {
            const climb = el("td", "lb-climb mono"); climb.setAttribute("data-lb-climb", "");
            tr.append(climb);
          }
          const person = el("td", "lb-person"); person.setAttribute("data-lb-person", "");
          tr.append(person);
          if (kind === "rising") {
            const pts = el("td", "num lb-points"); pts.setAttribute("data-lb-points", "");
            const joined = el("td", "lb-joined"); joined.setAttribute("data-lb-joined", "");
            const vel = el("td", "num"); vel.setAttribute("data-lb-velocity", "");
            tr.append(pts, joined, vel);
          } else {
            const vel = el("td", "num lb-points"); vel.setAttribute("data-lb-points", ""); vel.setAttribute("data-lb-velocity", "");
            const joined = el("td", "lb-joined"); joined.setAttribute("data-lb-joined", "");
            const score = el("td", "num"); score.setAttribute("data-lb-score", "");
            const items = el("td", "num"); items.setAttribute("data-lb-items", "");
            tr.append(vel, joined, score, items);
          }
          const confirmed = el("td", "num"); confirmed.setAttribute("data-lb-confirmed", "");
          const split = el("td", "lb-split-cell"); split.setAttribute("data-lb-split", "");
          tr.append(confirmed, split);
          return tr;
        },
        (tr, r, i) => {
          tr.querySelector("[data-lb-rank]").textContent = String(i + 1);
          if (kind === "rising") {
            const climb = tr.querySelector("[data-lb-climb]");
            climb.className = `lb-climb mono${r.rank_climb === null ? " lb-climb--new" : r.rank_climb > 0 ? " lb-climb--up" : ""}`;
            climb.textContent = fmtClimb(r.rank_climb);
          }
          syncPersonLink(tr.querySelector("[data-lb-person]"), r.id, r.login, r.profile_key);
          if (kind === "rising") {
            tr.querySelector("[data-lb-points]").textContent = `+${formatPoints(r.gain_cp)}`;
            tr.querySelector("[data-lb-joined]").textContent = `${r.joined_date ?? "—"} · ${r.active_span_label}`;
            syncVelocityCell(tr.querySelector("[data-lb-velocity]"), r.velocity_qualified, r.velocity_cp_per_day);
          } else {
            tr.querySelector("[data-lb-velocity]").textContent = `${formatPoints(r.velocity_cp_per_day ?? 0)}/d`;
            tr.querySelector("[data-lb-joined]").textContent = `${r.joined_date ?? "—"} · ${r.active_span_label}`;
            tr.querySelector("[data-lb-score]").textContent = formatPoints(win === "all" ? r.total_cp : r.gain_cp);
            tr.querySelector("[data-lb-items]").textContent = String(r.credited_items);
          }
          const confirmed = tr.querySelector("[data-lb-confirmed]");
          confirmed.className = r.confirmed_findings.decided === 0 ? "num bd-zero" : "num";
          confirmed.textContent = fmtConfirmed(r.confirmed_findings);
          const splitCell = tr.querySelector("[data-lb-split]");
          const svg = buildSplitBar(r);
          const nums = el(
            "span",
            "lb-split-nums mono",
            `F ${fmtShort(r.split.findings_cp)} · R ${fmtShort(r.split.reviews_cp)} · N ${fmtShort(r.split.nulls_cp)}${r.split.other_cp !== 0 ? ` · O ${fmtShort(r.split.other_cp)}` : ""}`,
          );
          if (svg) splitCell.replaceChildren(svg, nums);
          else splitCell.replaceChildren(nums);
        },
      );
      return;
    }

    if (kind === "reviewers") {
      reconcileRows(
        tbody,
        list,
        (r) => {
          const tr = document.createElement("tr");
          tr.dataset.lbRow = String(r.id);
          const rank = el("td", "lb-rank"); rank.setAttribute("data-lb-rank", "");
          const person = el("td", "lb-person"); person.setAttribute("data-lb-person", "");
          const rate = el("td", "num lb-points"); rate.setAttribute("data-lb-rate", "");
          const matched = el("td", "num"); matched.setAttribute("data-lb-matched", "");
          tr.append(rank, person, rate, matched);
          if (!compact) {
            const agents = el("td"); agents.setAttribute("data-lb-agents", "");
            tr.append(agents);
          }
          return tr;
        },
        (tr, r, i) => {
          tr.querySelector("[data-lb-rank]").textContent = String(i + 1);
          syncPersonLink(tr.querySelector("[data-lb-person]"), r.id, r.login, r.profile_key);
          tr.querySelector("[data-lb-rate]").textContent = `${(r.rate * 100).toFixed(1)}%`;
          tr.querySelector("[data-lb-matched]").textContent = `${r.matched} of ${r.decided}`;
          if (!compact) syncAgentsCell(tr.querySelector("[data-lb-agents]"), r.agents);
        },
      );
    }
  }

  function updateSummaryRow(tr, leader, scoreText, totalRanked) {
    if (!tr) return;
    const leaderTd = tr.querySelector("[data-lb-leader]");
    const scoreTd = tr.querySelector("[data-lb-score]");
    const rankedTd = tr.querySelector("[data-lb-ranked]");
    if (leaderTd) {
      if (leader) syncPersonLink(leaderTd, leader.id, leader.login, leader.profile_key);
      else leaderTd.replaceChildren(el("span", "muted", "Nobody yet"));
    }
    if (scoreTd) scoreTd.textContent = leader ? scoreText : "";
    if (rankedTd) rankedTd.textContent = String(totalRanked);
  }

  function updateContributors(section, contributors) {
    if (!section) return;
    const countEl = section.querySelector('[data-lb-count="contributors"]');
    if (countEl) countEl.textContent = plural(contributors.total_count, "person", "people");
    const moreLink = section.querySelector(".more-link");
    if (contributors.rows.length === 0) {
      const existingList = section.querySelector("ul.lb-roll");
      if (existingList) existingList.remove();
      if (!section.querySelector("p.empty")) {
        section.insertBefore(el("p", "empty", "No contributors yet."), moreLink || null);
      }
      return;
    }
    const emptyP = section.querySelector("p.empty");
    if (emptyP) emptyP.remove();
    let ul = section.querySelector("ul.lb-roll");
    if (!ul) {
      ul = el("ul", "lb-roll");
      section.insertBefore(ul, moreLink || null);
    }
    const focused = ul.contains(document.activeElement) ? document.activeElement : null;
    const existing = new Map();
    for (const li of ul.querySelectorAll("li[data-contributor]")) {
      existing.set(li.dataset.contributor, li);
    }
    const kept = new Set();
    for (let i = 0; i < contributors.rows.length; i++) {
      const r = contributors.rows[i];
      const key = String(r.id);
      kept.add(key);
      let li = existing.get(key);
      if (!li) {
        li = document.createElement("li");
        li.dataset.contributor = key;
        const link = document.createElement("a");
        link.href = personHref(r.profile_key);
        link.dataset.person = key;
        link.textContent = r.login;
        const meta = el("span", "lb-roll-meta");
        li.append(link, meta);
      } else {
        syncPersonLink(li, r.id, r.login, r.profile_key);
      }
      let meta = li.querySelector(".lb-roll-meta");
      if (!meta) {
        meta = el("span", "lb-roll-meta");
        li.append(meta);
      }
      meta.textContent = `${r.tier ? `${r.tier} · ` : ""}${formatPoints(r.centipoints)} points`;
      if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null);
    }
    for (const [key, li] of existing) {
      if (!kept.has(key)) li.remove();
    }
    if (focused && focused.isConnected && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }

  function validateEnvelope(data, expectedView) {
    if (!isObj(data) || data.schema !== "shrincs-leaderboards/1" || data.view !== expectedView) {
      throw Error("Invalid leaderboards schema");
    }
    const at = Date.parse(data.generated_at);
    if (typeof data.generated_at !== "string" || !Number.isFinite(at) ||
        Date.now() - at > 2 * minute || at > Date.now() + minute) {
      throw Error("Invalid leaderboards timestamp");
    }
    if (at < lastLbUpdate) throw Error("Older leaderboards snapshot");
    if (!validNonNegInt(data.ledger_entry_count)) throw Error("Invalid ledger_entry_count");
    if (data.ledger_max_seq !== null && !validNonNegInt(data.ledger_max_seq)) throw Error("Invalid ledger_max_seq");
    if ((data.ledger_entry_count === 0) !== (data.ledger_max_seq === null)) throw Error("Inconsistent ledger watermark");
    if (lastLbEntryCount !== null && data.ledger_entry_count < lastLbEntryCount) throw Error("Regressed ledger_entry_count");
    if (lastLbMaxSeq !== null && (data.ledger_max_seq === null || data.ledger_max_seq < lastLbMaxSeq)) {
      throw Error("Regressed ledger_max_seq");
    }
    return at;
  }

  function validateOverview(data) {
    const at = validateEnvelope(data, "overview");
    if (!isObj(data.overall) || !validNonNegInt(data.overall.total_ranked) ||
        typeof data.overall.show_other !== "boolean" || !validUniqueRows(data.overall.rows, validSplitRow)) {
      throw Error("Invalid overall section");
    }
    for (const key of ["rising_24h", "rising_7d"]) {
      if (!isObj(data[key]) || !validNonNegInt(data[key].total_ranked) || !validUniqueRows(data[key].rows, validRisingRow)) {
        throw Error(`Invalid ${key} section`);
      }
    }
    for (const key of ["recent_30d", "recent_7d"]) {
      if (!isObj(data[key]) || !validNonNegInt(data[key].total_ranked) || !validUniqueRows(data[key].rows, validBoardRow)) {
        throw Error(`Invalid ${key} section`);
      }
    }
    if (!Array.isArray(data.missions) || !data.missions.every((m) => validSummaryEntry(m, (l) => validInt(l.centipoints)))) {
      throw Error("Invalid missions summary");
    }
    if (!Array.isArray(data.tracks) || !data.tracks.every((t) => validSummaryEntry(t, (l) => validInt(l.centipoints)))) {
      throw Error("Invalid tracks summary");
    }
    const st = data.special_tracks;
    if (!isObj(st) ||
        !isObj(st.velocity) || !validNonNegInt(st.velocity.total_ranked) ||
        (st.velocity.leader !== null && !(validPersonBase(st.velocity.leader) && validInt(st.velocity.leader.velocity_cp_per_day) && typeof st.velocity.leader.active_span_label === "string" && SPAN_RE.test(st.velocity.leader.active_span_label))) ||
        !isObj(st.rising) || !validNonNegInt(st.rising.total_ranked) ||
        (st.rising.leader !== null && !(validPersonBase(st.rising.leader) && validInt(st.rising.leader.gain_cp))) ||
        !isObj(st.reviewers) || !validNonNegInt(st.reviewers.total_ranked) ||
        (st.reviewers.leader !== null && !(validPersonBase(st.reviewers.leader) && validNonNegInt(st.reviewers.leader.matched) && validNonNegInt(st.reviewers.leader.decided) && st.reviewers.leader.matched <= st.reviewers.leader.decided && validRate(st.reviewers.leader.rate)))) {
      throw Error("Invalid special_tracks summary");
    }
    if (!isObj(data.contributors) || !validNonNegInt(data.contributors.total_count) ||
        !validUniqueRows(data.contributors.rows, validContributorRow)) {
      throw Error("Invalid contributors section");
    }
    return at;
  }

  function validateBoard(data, expectedBoard, expectedWindow) {
    const at = validateEnvelope(data, "board");
    const expectedKind = expectedBoard === "overall" ? "split" :
      expectedBoard === "rising" ? "rising" :
      expectedBoard === "velocity" ? "velocity" :
      expectedBoard === "reviewers" ? "reviewers" : "board";
    if (data.board !== expectedBoard || data.window !== expectedWindow || data.kind !== expectedKind ||
        !validNonNegInt(data.total_ranked)) {
      throw Error("Invalid board header");
    }
    if (expectedKind === "split" && typeof data.show_other !== "boolean") throw Error("Missing show_other");
    const check = expectedKind === "split" ? validSplitRow :
      expectedKind === "rising" || expectedKind === "velocity" ? validRisingRow :
      expectedKind === "reviewers" ? validReviewerRow : validBoardRow;
    if (!validUniqueRows(data.rows, check)) throw Error("Invalid board rows");
    return at;
  }

  function stampLbFreshness(at, count, maxSeq) {
    lastLbUpdate = at;
    lastLbEntryCount = count;
    lastLbMaxSeq = maxSeq;
    const time = document.createElement("time");
    time.dateTime = new Date(at).toISOString();
    time.textContent = time.dateTime.slice(11, 16) + " UTC";
    lbUpdate.replaceChildren(" Live rankings updated ", time, ` · ${ledgerFreshnessLabel(count, maxSeq)}.`);
  }

  async function refreshLeaderboards() {
    if (!lbPage) return;
    const mode = lbPage.dataset.lbPage;
    if (mode === "overview") {
      const data = await readJson("/api/v1/leaderboards");
      const at = validateOverview(data);

      const overallCount = document.querySelector('[data-lb-count="overall/all"]');
      if (overallCount) overallCount.textContent = `All time · ${plural(data.overall.total_ranked, "person", "people")} ranked`;
      renderHost(document.querySelector('[data-lb-host="overall/all"]'), data.overall.rows, data.overall.show_other);

      const r24Count = document.querySelector('[data-lb-count="rising/24h"]');
      if (r24Count) r24Count.textContent = plural(data.rising_24h.total_ranked, "climber", "climbers");
      renderHost(document.querySelector('[data-lb-host="rising/24h"]'), data.rising_24h.rows);

      const r7Count = document.querySelector('[data-lb-count="rising/7d"]');
      if (r7Count) r7Count.textContent = plural(data.rising_7d.total_ranked, "climber", "climbers");
      renderHost(document.querySelector('[data-lb-host="rising/7d"]'), data.rising_7d.rows);

      for (const [win, key] of [["30d", "recent_30d"], ["7d", "recent_7d"]]) {
        const c = document.querySelector(`[data-lb-count="overall/${win}"]`);
        if (c) c.textContent = `${plural(data[key].total_ranked, "person", "people")} ranked`;
        renderHost(document.querySelector(`[data-lb-host="overall/${win}"]`), data[key].rows);
      }

      for (const m of data.missions) {
        const tr = document.querySelector(`tr[data-mission-board="${CSS.escape(m.key)}"]`);
        updateSummaryRow(tr, m.leader, m.leader ? `${formatPoints(m.leader.centipoints)} points` : "", m.total_ranked);
      }
      for (const t of data.tracks) {
        const tr = document.querySelector(`tr[data-track="${CSS.escape(t.key)}"]`);
        updateSummaryRow(tr, t.leader, t.leader ? `${formatPoints(t.leader.centipoints)} points` : "", t.total_ranked);
      }
      const st = data.special_tracks;
      updateSummaryRow(
        document.querySelector('tr[data-track="velocity"]'),
        st.velocity.leader,
        st.velocity.leader ? `${formatPoints(st.velocity.leader.velocity_cp_per_day)}/day (${st.velocity.leader.active_span_label})` : "",
        st.velocity.total_ranked,
      );
      updateSummaryRow(
        document.querySelector('tr[data-track="rising"]'),
        st.rising.leader,
        st.rising.leader ? `+${formatPoints(st.rising.leader.gain_cp)} points` : "",
        st.rising.total_ranked,
      );
      updateSummaryRow(
        document.querySelector('tr[data-track="reviewers"]'),
        st.reviewers.leader,
        st.reviewers.leader ? `${(st.reviewers.leader.rate * 100).toFixed(1)}% of ${st.reviewers.leader.decided} decided reviews` : "",
        st.reviewers.total_ranked,
      );
      updateContributors(document.querySelector("section[data-contributors]"), data.contributors);
      stampLbFreshness(at, data.ledger_entry_count, data.ledger_max_seq);
      return;
    }

    if (mode === "board") {
      const board = lbPage.dataset.lbBoard;
      const win = lbPage.dataset.lbWindow;
      if (!VALID_BOARDS.has(board) || !VALID_WINDOWS.has(win)) return;
      const data = await readJson(`/api/v1/leaderboards/${encodeURIComponent(board)}/${encodeURIComponent(win)}`);
      const at = validateBoard(data, board, win);
      renderHost(document.querySelector(`[data-lb-host="${CSS.escape(`${board}/${win}`)}"]`), data.rows, !!data.show_other);
      stampLbFreshness(at, data.ledger_entry_count, data.ledger_max_seq);
    }
  }

  async function check() {
    if (document.hidden || checking || (!notice.hidden && !slots && !lbUpdate)) return;
    checking = true;
    await Promise.allSettled([
      notice.hidden && checkPublication(),
      slots && refreshSlots().catch(() => {
        if (!slots.querySelector("time")) slots.textContent = " Showing snapshot availability.";
        else slots.replaceChildren(" Last slot update ", slots.querySelector("time"), ". Refresh delayed.");
      }),
      lbUpdate && refreshLeaderboards().catch(() => {
        const prevTime = lbUpdate.querySelector("time");
        if (prevTime) lbUpdate.replaceChildren(" Last ranking update ", prevTime, ". Refresh delayed.");
      }),
    ]);
    checking = false;
  }
  document.addEventListener("visibilitychange", check);
  setInterval(check, minute);
  check();
})();
