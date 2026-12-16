// Live client-side countdown and rolling Tuesday 9:00 AM ET timer for / and /prizes/. The time left is written into
// [data-prize-remaining] as "6d 21h remaining", or with the element's own data-prize-suffix ("left in this round").
(() => {
  const root = document.querySelector("[data-prize-cycle]");
  const remEl = root && root.querySelector("[data-prize-remaining]");
  const barEl = root && root.querySelector("[data-prize-progress]");
  const stateEl = root && root.querySelector("[data-prize-cycle-label]");
  if (!root || !remEl) return;

  const baseStart = Number(root.getAttribute("data-cycle-start"));
  const baseEnd = Number(root.getAttribute("data-cycle-end"));
  if (!Number.isFinite(baseStart) || !Number.isFinite(baseEnd) || baseEnd <= baseStart) return;

  const WEEK_MS = 7 * 24 * 3_600_000;
  const suffix = remEl.getAttribute("data-prize-suffix") || "remaining";

  function fmtDuration(ms) {
    const clamped = Math.max(0, ms);
    const totalMinutes = Math.floor(clamped / 60_000);
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${Math.max(1, minutes)}m`;
  }

  function tick() {
    const now = Date.now();
    if (now < baseStart) {
      remEl.textContent = `Starts in ${fmtDuration(baseStart - now)}`;
      if (barEl) barEl.setAttribute("width", "2");
      if (stateEl) stateEl.textContent = "Upcoming prize week:";
      return;
    }
    let start = baseStart;
    let end = baseEnd;
    if (now >= end) {
      const weeks = Math.floor((now - baseStart) / WEEK_MS);
      start = baseStart + weeks * WEEK_MS;
      end = start + WEEK_MS;
    }
    if (stateEl) stateEl.textContent = "Current prize week:";
    remEl.textContent = `${fmtDuration(end - now)} ${suffix}`;
    if (barEl) {
      const pct = Math.max(0, Math.min(1, (now - start) / Math.max(1, end - start)));
      barEl.setAttribute("width", String(Math.max(2, Math.round(pct * 168))));
    }
  }

  tick();
  setInterval(tick, 30_000);
})();
