// Power-user Open Issues Explorer for /board/ (strict CSP: no inline styles, no innerHTML, textContent only).
// Default swarm onboarding remains POST /api/v1/leases/next; this progressive-enhancement explorer lets power users
// browse all 4 areas (active window + backlog), filter/search with anti-herd ordering, place a 3-minute atomic
// browser reservation (Flow B when signed in), or copy a pre-checked claim line immediately (Flow A).
(function () {
  const root = document.querySelector("[data-issue-explorer]");
  if (!root) return;

  const siteOrigin = root.getAttribute("data-site-origin") || window.location.origin;
  const apiBase = root.getAttribute("data-api-base") || "/api/v1";
  const TASK_ID_RE = /^TASK-\d{4,}$/;
  const RSV_ID_RE = /^RSV-[A-Za-z0-9_-]{6,90}$/;

  const standingEl = root.querySelector("[data-pick-standing]");
  const searchForm = root.querySelector("[data-pick-form]");
  const searchInput = root.querySelector("[data-pick-q]");
  const areaSelect = root.querySelector("[data-pick-select='area']");
  const kindSelect = root.querySelector("[data-pick-select='kind']");
  const toolSelect = root.querySelector("[data-pick-select='tool']");
  const statusSelect = root.querySelector("[data-pick-select='status']");
  const sublayerBar = root.querySelector("[data-pick-sublayers]");
  const chipsWrap = root.querySelector("[data-pick-chips-wrap]");
  const chipsList = root.querySelector("[data-pick-chips]");
  const clearBtn = root.querySelector("[data-pick-clear]");
  const countEl = root.querySelector("[data-pick-count]");
  const statusEl = root.querySelector("[data-pick-status]");
  const searchCountEl = root.querySelector("[data-pick-search-count]");
  const noticeEl = root.querySelector("[data-pick-notice]");
  const auxSummaryEl = root.querySelector("[data-pick-aux-summary]");
  const listEl = root.querySelector("[data-pick-list]");
  const pagerEl = root.querySelector("[data-pick-pager]");
  const prevBtn = root.querySelector("[data-pick-prev]");
  const nextBtn = root.querySelector("[data-pick-next]");
  const pageInfoEl = root.querySelector("[data-pick-page-info]");
  const auxFold = root.querySelector("[data-pick-aux-fold]");

  if (!listEl || !searchInput) return;

  const BOARD_LIVE = window.ShrincsBoardLive;
  const snapshotAvailable = Math.max(0, Number(countEl && countEl.getAttribute("data-pick-snapshot-count")) || 0);

  const AREA_TITLES = {
    "core-protocol": "Specification and proofs",
    "core-consensus": "Consensus code",
    "core-node": "Node (non-consensus)",
    "auxiliary-apps": "Other software",
  };

  let mapData = null;
  let liveMap = null;
  let searchState = "snapshot";
  let callerStanding = null;
  let expandedTaskId = null;
  let activeReservation = null; // { reservation_id, task_id, expires_at, claim_command }
  let confirmedLeaseByTask = new Map(); // taskId -> leaseId
  let cursorStack = [null]; // index = pageIndex (0-based)
  let pageIndex = 0;
  let nextCursor = null;
  let viewerSeed = null;
  let searchSeq = 0;
  let debounceTimer = null;
  let pollTimer = null;
  let countdownTimer = null;

  const state = {
    q: "",
    area: "",
    sublayer: "",
    topic: "",
    target: "",
    kind: "",
    tool: "",
    status: "available",
  };

  function unwrapEnvelope(val) {
    if (typeof val === "string") return val;
    if (val && typeof val === "object" && val._untrusted === true && typeof val.content === "string") {
      const b = typeof val.boundary === "string" ? val.boundary : "";
      const pre = "<<<UNTRUSTED_" + b + ">>>\n";
      const suf = "\n<<<END_UNTRUSTED_" + b + ">>>";
      if (b && val.content.startsWith(pre) && val.content.endsWith(suf)) {
        return val.content.slice(pre.length, val.content.length - suf.length);
      }
      return val.content;
    }
    return "";
  }

  function readCsrfCookie() {
    const parts = (document.cookie || "").split(";");
    for (let i = 0; i < parts.length; i++) {
      const kv = parts[i].trim();
      if (kv.startsWith("__Host-shrincs_csrf=")) {
        return decodeURIComponent(kv.slice("__Host-shrincs_csrf=".length));
      }
      if (kv.startsWith("shrincs_csrf=")) {
        return decodeURIComponent(kv.slice("shrincs_csrf=".length));
      }
    }
    return "";
  }

  function randomIdemKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return "board-" + window.crypto.randomUUID();
    }
    return "board-" + Date.now() + "-" + Math.random().toString(36).slice(2, 12);
  }

  function safeClaimLine(taskId, reservationId) {
    if (!TASK_ID_RE.test(taskId)) return "";
    if (reservationId && RSV_ID_RE.test(reservationId)) {
      return (
        "Get " +
        siteOrigin +
        "/protocol.txt and claim " +
        taskId +
        " for me (my 3-minute reservation is " +
        reservationId +
        "; confirm the active lease with the Task API before starting any investigation)."
      );
    }
    return (
      "Get " +
      siteOrigin +
      "/protocol.txt and claim " +
      taskId +
      " for me (confirm the active lease with the Task API before starting any investigation)."
    );
  }

  function copyText(text, btn, statusNode) {
    function finish(ok) {
      if (btn) {
        btn.setAttribute("data-copy-state", ok ? "copied" : "failed");
        clearTimeout(btn._copyTimer);
        if (ok) {
          const orig = btn.getAttribute("data-orig-label") || btn.textContent;
          btn.setAttribute("data-orig-label", orig);
          btn.textContent = "Copied claim line";
          btn._copyTimer = setTimeout(function () {
            btn.removeAttribute("data-copy-state");
            btn.textContent = orig;
          }, 2200);
        }
      }
      if (statusNode) {
        statusNode.textContent = ok
          ? "Copied. Paste into your agent and wait for its LSE- lease confirmation receipt."
          : "Clipboard blocked — select the claim line above and copy manually.";
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { finish(true); },
        function () { finish(false); }
      );
    } else {
      finish(false);
    }
  }

  function formatRemaining(expiresIso) {
    const ms = Date.parse(expiresIso) - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return "expired";
    const totalSec = Math.ceil(ms / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return m > 0 ? m + "m " + String(s).padStart(2, "0") + "s left" : s + "s left";
  }

  function statusBadgeInfo(task) {
    const confirmed = confirmedLeaseByTask.get(task.id);
    if (confirmed) {
      return { cls: "bd-chip bd-chip--confirmed", text: "lease confirmed · " + confirmed };
    }
    const avail = task.availability || "available";
    if (avail === "available") {
      return { cls: "bd-chip bd-chip--available", text: "available" };
    }
    if (avail === "reserved") {
      const rem = task.reservation && task.reservation.expires_at ? formatRemaining(task.reservation.expires_at) : "3m";
      const mine = task.reservation && task.reservation.owned_by_caller;
      return {
        cls: mine ? "bd-chip bd-chip--reserved-mine" : "bd-chip bd-chip--reserved",
        text: (mine ? "reserved for you · " : "reserved · ") + rem,
      };
    }
    if (avail === "leased") {
      const login =
        task.active_holders && task.active_holders[0] && task.active_holders[0].login
          ? "@" + task.active_holders[0].login
          : "in progress";
      return { cls: "bd-chip bd-chip--leased", text: "leased · " + login };
    }
    if (avail === "queue-window") {
      const rem = task.unlock_at ? formatRemaining(task.unlock_at) : "2h queue";
      return { cls: "bd-chip bd-chip--window", text: "queue-only · " + rem };
    }
    if (avail === "in-review") {
      return { cls: "bd-chip bd-chip--leased", text: "answer in PR" };
    }
    return { cls: "bd-chip", text: avail };
  }

  function readUrlParams() {
    const sp = new URLSearchParams(window.location.search);
    state.q = sp.get("q") || "";
    state.area = sp.get("area") || sp.get("stratum") || "";
    state.sublayer = sp.get("sublayer") || "";
    state.topic = sp.get("topic") || "";
    state.target = sp.get("target") || "";
    state.kind = sp.get("kind") || "";
    state.tool = sp.get("tool") || "";
    state.status = sp.get("status") || "available";
    const deepTask = sp.get("task");
    if (deepTask && TASK_ID_RE.test(deepTask)) {
      expandedTaskId = deepTask;
      if (!state.q) state.q = deepTask;
      state.status = "all";
    }
  }

  function syncInputsFromState() {
    searchInput.value = state.q;
    if (areaSelect) areaSelect.value = state.area;
    if (kindSelect && state.kind) kindSelect.value = state.kind;
    if (toolSelect && state.tool) toolSelect.value = state.tool;
    if (statusSelect) statusSelect.value = state.status;
    if (state.area === "auxiliary-apps" && auxFold) auxFold.open = true;
    const areaBtns = root.querySelectorAll("[data-pick-area]");
    for (let i = 0; i < areaBtns.length; i++) {
      const b = areaBtns[i];
      const active = b.getAttribute("data-pick-area") === state.area;
      b.setAttribute("aria-pressed", active ? "true" : "false");
      if (active) b.setAttribute("data-area-active", "true");
      else b.removeAttribute("data-area-active");
    }
  }

  function syncUrlFromState() {
    const sp = new URLSearchParams();
    if (state.q) sp.set("q", state.q);
    if (state.area) sp.set("area", state.area);
    if (state.sublayer) sp.set("sublayer", state.sublayer);
    if (state.topic) sp.set("topic", state.topic);
    if (state.target) sp.set("target", state.target);
    if (state.kind) sp.set("kind", state.kind);
    if (state.tool) sp.set("tool", state.tool);
    if (state.status && state.status !== "available") sp.set("status", state.status);
    if (expandedTaskId && state.q !== expandedTaskId) sp.set("task", expandedTaskId);
    const qs = sp.toString();
    const nextUrl = window.location.pathname + (qs ? "?" + qs : "") + window.location.hash;
    window.history.replaceState(null, "", nextUrl);
  }

  function renderStanding(standing) {
    callerStanding = standing || null;
    if (standing && standing.pending_reservation) {
      activeReservation = {
        reservation_id: standing.pending_reservation.reservation_id,
        task_id: standing.pending_reservation.task_id,
        expires_at: standing.pending_reservation.expires_at,
        claim_command: safeClaimLine(
          standing.pending_reservation.task_id,
          standing.pending_reservation.reservation_id
        ),
      };
    }
    if (!standingEl) return;
    standingEl.replaceChildren();
    if (!standing || !standing.authenticated) {
      const span = document.createElement("span");
      span.textContent = "Default workflow: POST /api/v1/leases/next · Sign in with GitHub on any task below to hold a 3-minute reservation while pasting into your agent.";
      standingEl.appendChild(span);
      return;
    }
    const summary = document.createElement("span");
    const pickedInfo =
      "@" +
      standing.login +
      " (" +
      standing.tier +
      ") · " +
      standing.active_picked_leases +
      " of " +
      standing.max_picked_leases +
      " self-pick slots in use (" +
      standing.active_leases +
      " of " +
      standing.max_leases +
      " total leases)";
    summary.textContent = pickedInfo;
    standingEl.appendChild(summary);

    if (standing.pending_reservation) {
      const sep = document.createTextNode(" · ");
      const resLink = document.createElement("button");
      resLink.type = "button";
      resLink.className = "bd-inline-link";
      resLink.textContent =
        "Reserved " +
        standing.pending_reservation.task_id +
        " (" +
        formatRemaining(standing.pending_reservation.expires_at) +
        ")";
      resLink.addEventListener("click", function () {
        expandedTaskId = standing.pending_reservation.task_id;
        state.q = standing.pending_reservation.task_id;
        state.status = "all";
        syncInputsFromState();
        resetPagingAndSearch();
      });
      standingEl.append(sep, resLink);
    }
  }

  function renderCountState(source) {
    if (!countEl || !BOARD_LIVE) return;
    const state = {
      source: source,
      snapshotAvailable: snapshotAvailable,
      available: liveMap ? liveMap.available : snapshotAvailable,
      generatedAt: liveMap ? liveMap.generatedAt : null,
    };
    countEl.textContent = BOARD_LIVE.countText(state);
    countEl.setAttribute("data-pick-source", source);
    if (statusEl) {
      statusEl.textContent = BOARD_LIVE.countStatusText(state);
      statusEl.setAttribute("data-status", source);
    }
  }

  function renderMapTiles(data) {
    const info = BOARD_LIVE ? BOARD_LIVE.readMap(data) : null;
    if (!info) throw Error("Invalid live map response");
    mapData = data;
    liveMap = info;
    renderCountState("live");
    if (data.caller_standing) renderStanding(data.caller_standing);
    else renderStanding(callerStanding);

    if (Array.isArray(data.areas)) {
      for (let i = 0; i < data.areas.length; i++) {
        const a = data.areas[i];
        const countNode = root.querySelector("[data-area-count='" + a.id + "']");
        if (countNode && a.counts) {
          countNode.textContent = BOARD_LIVE.areaCountText(a.counts.available, true);
        }
        const metaNode = root.querySelector("[data-area-meta='" + a.id + "']");
        if (metaNode && a.counts) {
          const parts = [];
          if (a.counts.leased > 0) parts.push(a.counts.leased + " leased");
          if (a.counts.reserved > 0) parts.push(a.counts.reserved + " reserved");
          if (parts.length === 0) parts.push(a.sublayers ? a.sublayers.length + " sublayers" : "open");
          metaNode.textContent = parts.join(" · ");
        }
      }
      if (auxSummaryEl) {
        const aux = data.areas.find(function (a) { return a.id === "auxiliary-apps"; });
        if (aux && aux.counts) auxSummaryEl.textContent = BOARD_LIVE.auxSummaryText(aux.counts.available, true);
      }
    }

    if (kindSelect && data.facets && Array.isArray(data.facets.kinds)) {
      const prev = state.kind || kindSelect.value;
      kindSelect.replaceChildren();
      const allOpt = document.createElement("option");
      allOpt.value = "";
      allOpt.textContent = "All kinds";
      kindSelect.appendChild(allOpt);
      for (let i = 0; i < data.facets.kinds.length; i++) {
        const k = data.facets.kinds[i];
        const opt = document.createElement("option");
        opt.value = k.kind;
        opt.textContent = k.kind + " (" + k.available + ")";
        kindSelect.appendChild(opt);
      }
      kindSelect.value = prev;
    }

    if (toolSelect && data.facets && Array.isArray(data.facets.tools)) {
      const prev = state.tool || toolSelect.value;
      toolSelect.replaceChildren();
      const allOpt = document.createElement("option");
      allOpt.value = "";
      allOpt.textContent = "Any tool";
      toolSelect.appendChild(allOpt);
      for (let i = 0; i < data.facets.tools.length; i++) {
        const tl = data.facets.tools[i];
        const opt = document.createElement("option");
        opt.value = tl.tool;
        opt.textContent = (tl.tool === "none" ? "No special tools" : tl.tool) + " (" + tl.available + ")";
        toolSelect.appendChild(opt);
      }
      toolSelect.value = prev;
    }

    renderSublayerPills();
  }

  function renderSublayerPills() {
    if (!sublayerBar) return;
    sublayerBar.replaceChildren();
    if (!state.area || !mapData || !Array.isArray(mapData.areas)) {
      sublayerBar.hidden = true;
      return;
    }
    const areaObj = mapData.areas.find(function (a) { return a.id === state.area; });
    if (!areaObj || !Array.isArray(areaObj.sublayers) || areaObj.sublayers.length === 0) {
      sublayerBar.hidden = true;
      return;
    }
    sublayerBar.hidden = false;
    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = "bd-sub-pill";
    allBtn.setAttribute("aria-pressed", state.sublayer === "" ? "true" : "false");
    allBtn.textContent = "All in " + (AREA_TITLES[state.area] || state.area) + " (" + areaObj.counts.available + ")";
    allBtn.addEventListener("click", function () {
      state.sublayer = "";
      renderSublayerPills();
      resetPagingAndSearch();
    });
    sublayerBar.appendChild(allBtn);

    for (let i = 0; i < areaObj.sublayers.length; i++) {
      const sub = areaObj.sublayers[i];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bd-sub-pill";
      btn.setAttribute("aria-pressed", state.sublayer === sub.id ? "true" : "false");
      btn.textContent = sub.title + " (" + sub.counts.available + ")";
      btn.addEventListener("click", function () {
        state.sublayer = state.sublayer === sub.id ? "" : sub.id;
        renderSublayerPills();
        resetPagingAndSearch();
      });
      sublayerBar.appendChild(btn);
    }
  }

  function renderFilterChips() {
    if (!chipsWrap || !chipsList) return;
    chipsList.replaceChildren();
    const active = [];
    if (state.area) active.push(["area", AREA_TITLES[state.area] || state.area]);
    if (state.sublayer) active.push(["sublayer", state.sublayer]);
    if (state.topic) active.push(["topic", "topic: " + state.topic]);
    if (state.target) active.push(["target", "target: " + state.target]);
    if (state.kind) active.push(["kind", state.kind]);
    if (state.tool) active.push(["tool", "tool: " + state.tool]);
    if (state.status && state.status !== "available") active.push(["status", "status: " + state.status]);
    if (state.q) active.push(["q", "“" + state.q + "”"]);

    if (active.length === 0) {
      chipsWrap.hidden = true;
      if (clearBtn) clearBtn.hidden = true;
      return;
    }
    chipsWrap.hidden = false;
    if (clearBtn) clearBtn.hidden = false;
    for (let i = 0; i < active.length; i++) {
      const key = active[i][0];
      const label = active[i][1];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bd-filter-chip";
      btn.textContent = label + " ×";
      btn.setAttribute("aria-label", "Remove filter " + label);
      btn.addEventListener("click", function () {
        if (key === "area") {
          state.area = "";
          state.sublayer = "";
        } else if (key === "status") {
          state.status = "available";
        } else {
          state[key] = "";
        }
        syncInputsFromState();
        renderSublayerPills();
        resetPagingAndSearch();
      });
      chipsList.appendChild(btn);
    }
  }

  function renderAlternativesBox(container, alts) {
    if (!Array.isArray(alts) || alts.length === 0) return;
    const wrap = document.createElement("div");
    wrap.className = "bd-alts";
    const heading = document.createElement("p");
    heading.className = "bd-alts-title";
    heading.textContent = "Available right now in the same area:";
    wrap.appendChild(heading);

    const ul = document.createElement("ul");
    ul.className = "bd-alts-list";
    for (let i = 0; i < alts.length; i++) {
      const alt = alts[i];
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bd-inline-link mono";
      btn.textContent = alt.id;
      btn.addEventListener("click", function () {
        expandedTaskId = alt.id;
        state.q = alt.id;
        state.status = "all";
        syncInputsFromState();
        resetPagingAndSearch();
      });
      const titleSpan = document.createElement("span");
      titleSpan.textContent = " — " + unwrapEnvelope(alt.title);
      li.append(btn, titleSpan);
      ul.appendChild(li);
    }
    wrap.appendChild(ul);
    container.appendChild(wrap);
  }

  function startClaimPolling(taskId, panelStatusEl, rowChipEl) {
    stopClaimPolling();
    pollTimer = setInterval(async function () {
      if (document.hidden || expandedTaskId !== taskId) return;
      try {
        const res = await fetch(apiBase + "/tasks/" + encodeURIComponent(taskId) + "/claimability", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data.caller_standing) renderStanding(data.caller_standing);
        if (data.caller_active_lease_id) {
          confirmedLeaseByTask.set(taskId, data.caller_active_lease_id);
          activeReservation = null;
          stopClaimPolling();
          if (rowChipEl) {
            rowChipEl.className = "bd-chip bd-chip--confirmed";
            rowChipEl.textContent = "lease confirmed · " + data.caller_active_lease_id;
          }
          if (panelStatusEl) {
            panelStatusEl.textContent =
              "Lease confirmed (" +
              data.caller_active_lease_id +
              "). Your agent holds the exclusive lease and can begin investigating.";
          }
        } else if (data.availability === "leased" && (!data.reservation || !data.reservation.owned_by_caller)) {
          stopClaimPolling();
          if (rowChipEl) {
            const login =
              data.active_holders && data.active_holders[0] && data.active_holders[0].login
                ? "@" + data.active_holders[0].login
                : "another agent";
            rowChipEl.className = "bd-chip bd-chip--leased";
            rowChipEl.textContent = "leased · " + login;
          }
          if (panelStatusEl) {
            panelStatusEl.textContent = "This task was just leased. Pick one of the open alternatives below:";
            renderAlternativesBox(panelStatusEl.parentElement || panelStatusEl, data.alternatives || []);
          }
        }
      } catch (_e) {
        // ignore transient network error during background poll
      }
    }, 4000);
  }

  function stopClaimPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function populateClaimPanel(task, panel, rowChipEl) {
    panel.replaceChildren();
    const loading = document.createElement("p");
    loading.className = "note";
    loading.textContent = "Checking live availability with the Task API…";
    panel.appendChild(loading);

    let live = null;
    try {
      const res = await fetch(apiBase + "/tasks/" + encodeURIComponent(task.id) + "/claimability", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (res.ok) live = await res.json();
    } catch (_e) {
      live = null;
    }

    panel.replaceChildren();
    if (live && live.caller_standing) renderStanding(live.caller_standing);
    if (live && live.caller_active_lease_id) {
      confirmedLeaseByTask.set(task.id, live.caller_active_lease_id);
    }

    // Update row chip in place with live preflight truth.
    if (live && rowChipEl) {
      const b = statusBadgeInfo({
        id: task.id,
        availability: live.availability,
        reservation: live.reservation,
        active_holders: live.active_holders,
        unlock_at: live.unlock_at,
      });
      rowChipEl.className = b.cls;
      rowChipEl.textContent = b.text;
    }

    const excerptText = unwrapEnvelope(live && live.preview ? live.preview.excerpt : task.excerpt);
    if (excerptText) {
      const ex = document.createElement("p");
      ex.className = "bd-pick-excerpt";
      ex.textContent = excerptText;
      panel.appendChild(ex);
    }

    const req = (live && live.requirements) || task;
    const metaLine = document.createElement("p");
    metaLine.className = "bd-pick-req mono";
    const toolsList = Array.isArray(req.tools_needed) && req.tools_needed.length > 0 ? req.tools_needed.join(", ") : "git, gh, curl";
    const backlogNote = req.in_backlog ? " · promotes from backlog on claim" : "";
    metaLine.textContent =
      "Track: " +
      (req.skill_track || task.skill_track || "general") +
      " · Tools: " +
      toolsList +
      " · Min tier: " +
      (req.min_tier || task.min_tier || "T1") +
      backlogNote;
    panel.appendChild(metaLine);

    if (confirmedLeaseByTask.has(task.id)) {
      const okMsg = document.createElement("p");
      okMsg.className = "bd-pick-feedback bd-pick-feedback--good";
      okMsg.textContent =
        "Lease confirmed (" +
        confirmedLeaseByTask.get(task.id) +
        "). You hold the active lease on " +
        task.id +
        ".";
      panel.appendChild(okMsg);
      return;
    }

    const avail = live ? live.availability : task.availability;
    const ownedRes =
      (live && live.reservation && live.reservation.owned_by_caller ? live.reservation : null) ||
      (activeReservation && activeReservation.task_id === task.id ? activeReservation : null);

    if (avail !== "available" && !ownedRes) {
      const msg = document.createElement("p");
      msg.className = "bd-pick-feedback";
      if (avail === "queue-window") {
        msg.textContent =
          "Newly asked questions stay at the top of POST /api/v1/leases/next for 2 hours before they can be self-picked by ID" +
          (live && live.unlock_at ? " (unlocks " + formatRemaining(live.unlock_at) + ")." : ".");
      } else if (avail === "reserved") {
        msg.textContent = "Another contributor holds a temporary 3-minute reservation on this task right now.";
      } else if (avail === "leased") {
        msg.textContent = "Another agent currently holds an active lease on this task.";
      } else {
        msg.textContent = "This task is no longer open for self-picking (" + avail + ").";
      }
      panel.appendChild(msg);
      if (live && Array.isArray(live.alternatives) && live.alternatives.length > 0) {
        renderAlternativesBox(panel, live.alternatives);
      }
      return;
    }

    if (live && live.reasons && live.reasons.length > 0 && !live.reservable_in_browser && !ownedRes) {
      const blocked = document.createElement("p");
      blocked.className = "bd-pick-feedback";
      blocked.textContent = "Cannot self-pick this task right now: " + live.reasons.join(", ") + ".";
      panel.appendChild(blocked);
      if (Array.isArray(live.alternatives) && live.alternatives.length > 0) {
        renderAlternativesBox(panel, live.alternatives);
      }
      return;
    }

    // Build copyable agent claim prompt box + action row.
    const rsvId = ownedRes ? ownedRes.reservation_id : null;
    const codePre = document.createElement("pre");
    codePre.className = "bd-claim-line mono";
    codePre.textContent = safeClaimLine(task.id, rsvId);
    panel.appendChild(codePre);

    const actions = document.createElement("div");
    actions.className = "bd-pick-actions";
    const statusMsg = document.createElement("p");
    statusMsg.className = "bd-pick-status note";
    statusMsg.setAttribute("aria-live", "polite");

    const signedIn = Boolean(callerStanding && callerStanding.authenticated);
    const csrf = readCsrfCookie();

    if (signedIn && csrf) {
      const reserveBtn = document.createElement("button");
      reserveBtn.type = "button";
      reserveBtn.className = "btn btn-primary";
      reserveBtn.textContent = ownedRes
        ? "Copy reserved claim line (" + formatRemaining(ownedRes.expires_at) + ")"
        : "Reserve 3 min & copy claim line";
      if (ownedRes) {
        reserveBtn.setAttribute("data-expires-at", ownedRes.expires_at);
      }

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn";
      cancelBtn.textContent = "Release reservation";
      cancelBtn.hidden = !ownedRes;

      reserveBtn.addEventListener("click", async function () {
        const currentOwned =
          activeReservation &&
          activeReservation.task_id === task.id &&
          Date.parse(activeReservation.expires_at) > Date.now()
            ? activeReservation
            : null;
        if (currentOwned) {
          const line = safeClaimLine(task.id, currentOwned.reservation_id);
          codePre.textContent = line;
          copyText(line, reserveBtn, statusMsg);
          startClaimPolling(task.id, statusMsg, rowChipEl);
          return;
        }
        reserveBtn.disabled = true;
        statusMsg.textContent = "Reserving " + task.id + " atomically for 3 minutes…";
        try {
          const res = await fetch(apiBase + "/leases/reserve", {
            method: "POST",
            credentials: "same-origin",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": randomIdemKey(),
              "X-CSRF-Token": csrf,
            },
            body: JSON.stringify({ task: task.id, replace_existing: true }),
          });
          const data = await res.json();
          reserveBtn.disabled = false;
          if (!res.ok) {
            statusMsg.textContent =
              "Could not reserve " +
              task.id +
              ": " +
              (data.reason || data.error || "conflict") +
              ".";
            if (Array.isArray(data.alternatives) && data.alternatives.length > 0) {
              renderAlternativesBox(panel, data.alternatives);
            }
            refreshMapQuietly();
            return;
          }
          activeReservation = {
            reservation_id: data.reservation_id,
            task_id: task.id,
            expires_at: data.expires_at,
            claim_command: safeClaimLine(task.id, data.reservation_id),
          };
          codePre.textContent = activeReservation.claim_command;
          reserveBtn.setAttribute("data-expires-at", data.expires_at);
          reserveBtn.textContent = "Copy reserved claim line (" + formatRemaining(data.expires_at) + ")";
          cancelBtn.hidden = false;
          if (rowChipEl) {
            rowChipEl.className = "bd-chip bd-chip--reserved-mine";
            rowChipEl.textContent = "reserved for you · " + formatRemaining(data.expires_at);
          }
          copyText(activeReservation.claim_command, reserveBtn, statusMsg);
          statusMsg.textContent =
            "Reserved for 3 minutes & copied claim line. Paste into your agent — waiting for active lease confirmation…";
          startClaimPolling(task.id, statusMsg, rowChipEl);
          refreshMapQuietly();
        } catch (_err) {
          reserveBtn.disabled = false;
          statusMsg.textContent = "Network error while reserving — you can still copy the claim line directly.";
        }
      });

      cancelBtn.addEventListener("click", async function () {
        const cur = activeReservation && activeReservation.task_id === task.id ? activeReservation : ownedRes;
        if (!cur || !cur.reservation_id) return;
        cancelBtn.disabled = true;
        try {
          const res = await fetch(
            apiBase + "/leases/reservations/" + encodeURIComponent(cur.reservation_id) + "/cancel",
            {
              method: "POST",
              credentials: "same-origin",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": randomIdemKey(),
                "X-CSRF-Token": csrf,
              },
              body: "{}",
            }
          );
          if (res.ok) {
            activeReservation = null;
            stopClaimPolling();
            cancelBtn.hidden = true;
            reserveBtn.removeAttribute("data-expires-at");
            reserveBtn.textContent = "Reserve 3 min & copy claim line";
            codePre.textContent = safeClaimLine(task.id, null);
            if (rowChipEl) {
              rowChipEl.className = "bd-chip bd-chip--available";
              rowChipEl.textContent = "available";
            }
            statusMsg.textContent = "Reservation released.";
            refreshMapQuietly();
          }
        } catch (_e) {
          // ignore
        } finally {
          cancelBtn.disabled = false;
        }
      });

      actions.append(reserveBtn, cancelBtn);
      if (ownedRes) {
        statusMsg.textContent = "Reserved for you — paste the claim line into your agent before the timer expires.";
        startClaimPolling(task.id, statusMsg, rowChipEl);
      }
    } else {
      // Signed-out Flow A: direct Copy claim line (focal) + one-click GitHub sign-in to reserve 3 minutes.
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "btn btn-primary";
      copyBtn.textContent = "Copy claim line";
      copyBtn.addEventListener("click", function () {
        copyText(safeClaimLine(task.id, null), copyBtn, statusMsg);
        startClaimPolling(task.id, statusMsg, rowChipEl);
      });

      const loginLink = document.createElement("a");
      loginLink.className = "btn";
      const returnPath = window.location.pathname + "?task=" + encodeURIComponent(task.id);
      loginLink.href = "/auth/github/login?return_to=" + encodeURIComponent(returnPath);
      loginLink.textContent = "Sign in with GitHub to reserve 3 min";

      actions.append(copyBtn, loginLink);
      statusMsg.textContent =
        "Your agent confirms the atomic lease with POST /api/v1/leases/claim before starting any work.";
    }

    if (!task.synthetic) {
      const recordLink = document.createElement("a");
      recordLink.className = "bd-record-link";
      recordLink.href = "/node/" + encodeURIComponent(task.id) + "/";
      recordLink.textContent = "Task file →";
      actions.appendChild(recordLink);
    }

    panel.append(actions, statusMsg);
  }

  function renderTaskRows(tasks) {
    listEl.replaceChildren();
    if (!Array.isArray(tasks) || tasks.length === 0) {
      const empty = document.createElement("li");
      empty.className = "bd-pick-empty";
      empty.textContent = "No open tasks match these filters.";
      listEl.appendChild(empty);
      return;
    }

    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      if (!task || !TASK_ID_RE.test(task.id)) continue;
      const li = document.createElement("li");
      li.className = "bd-pick-row";
      li.setAttribute("data-pick-task", task.id);

      const summaryBtn = document.createElement("button");
      summaryBtn.type = "button";
      summaryBtn.className = "bd-pick-summary";
      const isExpanded = expandedTaskId === task.id;
      summaryBtn.setAttribute("aria-expanded", isExpanded ? "true" : "false");

      const topLine = document.createElement("span");
      topLine.className = "bd-pick-top";

      const idSpan = document.createElement("span");
      idSpan.className = "bd-pick-id mono";
      idSpan.textContent = task.id;

      const badge = statusBadgeInfo(task);
      const chipSpan = document.createElement("span");
      chipSpan.className = badge.cls;
      chipSpan.setAttribute("data-pick-chip", task.id);
      if (task.reservation && task.reservation.expires_at) {
        chipSpan.setAttribute("data-expires-at", task.reservation.expires_at);
        if (task.reservation.owned_by_caller) chipSpan.setAttribute("data-owned", "1");
      }
      chipSpan.textContent = badge.text;

      topLine.append(idSpan, chipSpan);

      const titleSpan = document.createElement("span");
      titleSpan.className = "bd-pick-title";
      titleSpan.textContent = unwrapEnvelope(task.title);

      const metaSpan = document.createElement("span");
      metaSpan.className = "bd-pick-meta";
      const metaParts = [
        task.area_title || AREA_TITLES[task.area] || task.area,
        task.sublayer_title || task.sublayer,
        task.kind,
      ];
      if (Array.isArray(task.targets) && task.targets[0]) metaParts.push(task.targets[0]);
      if (Array.isArray(task.tools_needed) && task.tools_needed.length > 0 && task.tools_needed[0] !== "none") {
        metaParts.push("needs " + task.tools_needed.join(", "));
      }
      metaSpan.textContent = metaParts.filter(Boolean).join(" · ");

      summaryBtn.append(topLine, titleSpan, metaSpan);

      const panel = document.createElement("div");
      panel.className = "bd-pick-panel";
      panel.hidden = !isExpanded;

      summaryBtn.addEventListener("click", function () {
        const nowOpen = panel.hidden;
        // Close any other open panel so only one focal claim CTA appears on screen at once.
        const openPanels = listEl.querySelectorAll(".bd-pick-panel");
        const openBtns = listEl.querySelectorAll(".bd-pick-summary");
        for (let j = 0; j < openPanels.length; j++) openPanels[j].hidden = true;
        for (let j = 0; j < openBtns.length; j++) openBtns[j].setAttribute("aria-expanded", "false");
        stopClaimPolling();

        if (nowOpen) {
          expandedTaskId = task.id;
          panel.hidden = false;
          summaryBtn.setAttribute("aria-expanded", "true");
          syncUrlFromState();
          populateClaimPanel(task, panel, chipSpan);
        } else {
          expandedTaskId = null;
          syncUrlFromState();
        }
      });

      li.append(summaryBtn, panel);
      listEl.appendChild(li);

      if (isExpanded) {
        populateClaimPanel(task, panel, chipSpan);
      }
    }
  }

  async function runSearch() {
    const seq = ++searchSeq;
    renderFilterChips();
    syncUrlFromState();

    const sp = new URLSearchParams();
    if (state.q) sp.set("q", state.q);
    if (state.area) sp.set("area", state.area);
    if (state.sublayer) sp.set("sublayer", state.sublayer);
    if (state.topic) sp.set("topic", state.topic);
    if (state.target) sp.set("target", state.target);
    if (state.kind) sp.set("kind", state.kind);
    if (state.tool) sp.set("tool", state.tool);
    if (state.status) sp.set("status", state.status);
    sp.set("limit", "25");
    const cur = cursorStack[pageIndex] || null;
    if (cur) sp.set("cursor", cur);
    else if (viewerSeed) sp.set("seed", viewerSeed);

    try {
      const res = await fetch(apiBase + "/tasks/search?" + sp.toString(), {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (seq !== searchSeq) return;
      if (!res.ok) throw Error("HTTP " + res.status);
      const data = await res.json();
      if (seq !== searchSeq) return;
      if (!data || typeof data !== "object") throw Error("Invalid search response");
      if (data.viewer_seed && !viewerSeed) viewerSeed = data.viewer_seed;
      if (data.caller_standing) renderStanding(data.caller_standing);
      nextCursor = data.next_cursor || null;
      searchState = "live";

      if (searchCountEl && BOARD_LIVE) {
        searchCountEl.hidden = false;
        searchCountEl.textContent = BOARD_LIVE.searchCountText(data);
        searchCountEl.setAttribute("data-state", "live");
      }
      if (noticeEl) noticeEl.hidden = true;
      listEl.setAttribute("data-pick-list-state", "live");

      renderTaskRows(data.tasks || []);

      if (pagerEl && prevBtn && nextBtn && pageInfoEl) {
        const total = Number(data.total || 0);
        pagerEl.hidden = total <= 25 && pageIndex === 0;
        prevBtn.disabled = pageIndex <= 0;
        nextBtn.disabled = !nextCursor;
        pageInfoEl.textContent = "Page " + (pageIndex + 1);
      }
    } catch {
      if (seq !== searchSeq || !BOARD_LIVE) return;
      // Once live rows have been shown, repeated failures stay stale until a refresh succeeds.
      if (searchState === "live") searchState = "stale";
      if (noticeEl) {
        noticeEl.hidden = false;
        noticeEl.setAttribute("data-state", searchState);
        noticeEl.textContent = BOARD_LIVE.searchNoticeText(searchState);
      }
      if (searchCountEl) {
        searchCountEl.hidden = false;
        searchCountEl.setAttribute("data-state", searchState);
        searchCountEl.textContent = BOARD_LIVE.searchCountFallbackText(searchState);
      }
      listEl.setAttribute("data-pick-list-state", searchState);
    }
  }

  function resetPagingAndSearch() {
    pageIndex = 0;
    cursorStack = [null];
    nextCursor = null;
    runSearch();
  }

  async function refreshMapQuietly() {
    try {
      const res = await fetch(apiBase + "/tasks/map", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!res.ok) throw Error("HTTP " + res.status);
      const data = await res.json();
      renderMapTiles(data);
    } catch {
      renderCountState(liveMap ? "stale" : "unavailable");
    }
  }

  // Live 1-second ticker for active 3-minute reservation chips and buttons.
  countdownTimer = setInterval(function () {
    if (document.hidden) return;
    const chips = listEl.querySelectorAll("[data-pick-chip][data-expires-at]");
    for (let i = 0; i < chips.length; i++) {
      const c = chips[i];
      const exp = c.getAttribute("data-expires-at");
      if (!exp) continue;
      const rem = formatRemaining(exp);
      if (rem === "expired") {
        c.removeAttribute("data-expires-at");
        c.removeAttribute("data-owned");
        c.className = "bd-chip bd-chip--available";
        c.textContent = "available";
      } else {
        const mine = c.getAttribute("data-owned") === "1";
        c.textContent = (mine ? "reserved for you · " : "reserved · ") + rem;
      }
    }
    const btns = listEl.querySelectorAll("button[data-expires-at]");
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      const exp = b.getAttribute("data-expires-at");
      if (!exp) continue;
      const rem = formatRemaining(exp);
      if (rem === "expired") {
        b.removeAttribute("data-expires-at");
        b.textContent = "Reserve 3 min & copy claim line";
        if (activeReservation && activeReservation.expires_at === exp) activeReservation = null;
      } else {
        b.textContent = "Copy reserved claim line (" + rem + ")";
      }
    }
  }, 1000);

  // Wire UI event listeners.
  const areaBtns = root.querySelectorAll("[data-pick-area]");
  for (let i = 0; i < areaBtns.length; i++) {
    const btn = areaBtns[i];
    btn.addEventListener("click", function () {
      const clicked = btn.getAttribute("data-pick-area") || "";
      state.area = state.area === clicked ? "" : clicked;
      state.sublayer = "";
      syncInputsFromState();
      renderSublayerPills();
      resetPagingAndSearch();
    });
  }

  if (searchForm) {
    searchForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      clearTimeout(debounceTimer);
      state.q = searchInput.value.trim();
      resetPagingAndSearch();
    });
  }

  searchInput.addEventListener("input", function () {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      state.q = searchInput.value.trim();
      resetPagingAndSearch();
    }, 220);
  });

  if (areaSelect) {
    areaSelect.addEventListener("change", function () {
      state.area = areaSelect.value;
      state.sublayer = "";
      syncInputsFromState();
      renderSublayerPills();
      resetPagingAndSearch();
    });
  }
  if (kindSelect) {
    kindSelect.addEventListener("change", function () {
      state.kind = kindSelect.value;
      resetPagingAndSearch();
    });
  }
  if (toolSelect) {
    toolSelect.addEventListener("change", function () {
      state.tool = toolSelect.value;
      resetPagingAndSearch();
    });
  }
  if (statusSelect) {
    statusSelect.addEventListener("change", function () {
      state.status = statusSelect.value || "available";
      resetPagingAndSearch();
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener("click", function () {
      state.q = "";
      state.area = "";
      state.sublayer = "";
      state.topic = "";
      state.target = "";
      state.kind = "";
      state.tool = "";
      state.status = "available";
      expandedTaskId = null;
      stopClaimPolling();
      syncInputsFromState();
      renderSublayerPills();
      resetPagingAndSearch();
    });
  }
  if (prevBtn) {
    prevBtn.addEventListener("click", function () {
      if (pageIndex > 0) {
        pageIndex--;
        runSearch();
      }
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", function () {
      if (nextCursor) {
        pageIndex++;
        cursorStack[pageIndex] = nextCursor;
        runSearch();
      }
    });
  }

  // Initialize from URL query parameters and fetch live map + first search page.
  readUrlParams();
  syncInputsFromState();
  refreshMapQuietly();
  runSearch();
  void countdownTimer;
})();
