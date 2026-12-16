// Pure labels and validation shared by /board/ (public/js/board-explorer.js). Loaded before the explorer so the
// page can say plainly whether its counts and rows are from the build snapshot, the live Task API, or a failed check.
(function (root) {
  "use strict";

  function isCount(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  }

  function formatNumber(value) {
    return Number(value).toLocaleString("en-US");
  }

  function parseTime(value) {
    if (typeof value !== "string") return null;
    var ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }

  function clockTime(ms) {
    var date = new Date(ms);
    function pad(n) { return (n < 10 ? "0" : "") + n; }
    return pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes()) + " UTC";
  }

  // Read and validate the parts of GET /api/v1/tasks/map the page uses. Returns null for a malformed response so
  // the caller can keep a clearly marked snapshot or stale state instead of silently trusting bad data.
  function readMap(data) {
    if (!data || typeof data !== "object" || !Array.isArray(data.areas)) return null;
    var total = 0;
    for (var i = 0; i < data.areas.length; i++) {
      var area = data.areas[i];
      if (!area || !area.counts || !isCount(area.counts.available)) return null;
      total += area.counts.available;
    }
    var available = data.totals && isCount(data.totals.available) ? data.totals.available : total;
    return { available: available, generatedAt: parseTime(data.generated_at), raw: data };
  }

  // Header count text for the source currently shown.
  function countText(state) {
    state = state || {};
    if (state.source === "live") {
      var liveAt = typeof state.generatedAt === "number" ? " at " + clockTime(state.generatedAt) : "";
      return formatNumber(state.available) + " available to pick · live" + liveAt;
    }
    if (state.source === "stale") {
      var lastAt = typeof state.generatedAt === "number" ? " " + clockTime(state.generatedAt) : "";
      return formatNumber(state.available) + " available to pick · stale (last live" + lastAt + ")";
    }
    if (state.source === "unavailable") {
      return "Snapshot: " + formatNumber(state.snapshotAvailable) + " available to pick · live counts unavailable";
    }
    return "Snapshot: " + formatNumber(state.snapshotAvailable) + " available to pick";
  }

  // Status line under the header count. Every non-live state names what is shown and why.
  function countStatusText(state) {
    state = state || {};
    if (state.source === "live") {
      return typeof state.generatedAt === "number"
        ? "Live counts updated at " + clockTime(state.generatedAt) + "."
        : "Live counts updated.";
    }
    if (state.source === "stale") {
      return typeof state.generatedAt === "number"
        ? "Live count refresh failed; showing last live counts from " + clockTime(state.generatedAt) + "."
        : "Live count refresh failed; showing last live counts.";
    }
    if (state.source === "unavailable") {
      return "Live counts unavailable; showing build snapshot counts, which may be out of date.";
    }
    return "Counts are from the build snapshot; checking live availability…";
  }

  function areaCountText(available, live) {
    return formatNumber(available) + (live ? " available" : " available in snapshot");
  }

  function auxSummaryText(available, live) {
    return "Other software (" + formatNumber(available) + (live ? " available" : " available in snapshot") + ")";
  }

  function searchCountText(data) {
    var total = Number(data && data.total || 0);
    if (total === 0) return "0 matching tasks";
    var offset = Number(data.offset || 0);
    var count = Array.isArray(data.tasks) ? data.tasks.length : 0;
    var start = offset + 1;
    var end = Math.min(total, offset + count);
    return "Showing " + start + "–" + end + " of " + total.toLocaleString() + " open tasks";
  }

  function searchNoticeText(state) {
    if (state === "stale") return "Live availability search refresh failed; showing the last live results, which may be out of date.";
    if (state === "snapshot") return "Live availability search failed; showing build snapshot rows, which may be out of date.";
    return "";
  }

  function searchCountFallbackText(state) {
    if (state === "stale") return "Live search refresh failed";
    if (state === "snapshot") return "Live search unavailable · snapshot rows shown";
    return "";
  }

  root.ShrincsBoardLive = {
    readMap: readMap,
    countText: countText,
    countStatusText: countStatusText,
    areaCountText: areaCountText,
    auxSummaryText: auxSummaryText,
    searchCountText: searchCountText,
    searchNoticeText: searchNoticeText,
    searchCountFallbackText: searchCountFallbackText,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
