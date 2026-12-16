// On-demand public status check for a lead-research task page. One explicit click reads only this task's
// public record; loading the page reads nothing. Strict CSP: external file, no inline styles, no innerHTML.
// The control starts hidden so a no-JavaScript page keeps only its static state and fallback link.
// Wording mirrors site/src/lib/task-status.ts; keep the two in step.
(() => {
  const button = document.querySelector("[data-task-status-check]");
  if (!button || typeof fetch !== "function") return;
  const id = button.getAttribute("data-task-id");
  const result = document.getElementById(`${id}-status-result`);
  const wrap = button.closest("[data-task-status-check-wrap]");
  if (!id || !result) return;
  const BACKLOG_MESSAGE = "This question is waiting to be offered. Choose another lead or check again later.";
  const OPEN_MESSAGE = "Wait for a lease before you start. Someone may already hold the task or have an answer under review.";
  const FAILURE_MESSAGE = "We couldn’t check this task. Try again later.";
  let checking = false;
  let lastResult = null; // { state, text, iso, display }

  button.hidden = false;
  if (wrap) wrap.hidden = false;

  function utcParts(date) {
    const pad = (n) => String(n).padStart(2, "0");
    const day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
    const time = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
    return { iso: `${day}T${time}:${pad(date.getUTCSeconds())}Z`, display: `${day} ${time} UTC` };
  }

  function messageFor(state) {
    if (state === "backlog") return BACKLOG_MESSAGE;
    if (state === "open") return OPEN_MESSAGE;
    return `This task’s current state is ${state}.`;
  }

  function appendChecked(parent, text, when) {
    const message = document.createElement("span");
    message.textContent = text + " Checked ";
    const time = document.createElement("time");
    time.dateTime = when.iso;
    time.textContent = when.display;
    parent.append(message, time, ".");
  }

  function renderSuccess(state, when) {
    const text = messageFor(state);
    lastResult = { state, text, iso: when.iso, display: when.display };
    result.removeAttribute("data-task-status-stale");
    result.replaceChildren();
    appendChecked(result, text, when);
  }

  function renderFailure() {
    result.replaceChildren();
    if (!lastResult) {
      const message = document.createElement("span");
      message.textContent = FAILURE_MESSAGE;
      result.append(message);
      return;
    }
    const failure = document.createElement("span");
    failure.textContent = FAILURE_MESSAGE;
    const stale = document.createElement("span");
    stale.setAttribute("data-task-status-stale", "true");
    stale.textContent = " Previous result (out of date): ";
    const old = document.createElement("span");
    appendChecked(old, lastResult.text, { iso: lastResult.iso, display: lastResult.display });
    stale.append(old);
    result.setAttribute("data-task-status-stale", "true");
    result.append(failure, stale);
  }

  button.addEventListener("click", async () => {
    if (checking) return;
    checking = true;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    const idleLabel = button.textContent;
    button.textContent = "Checking…";
    try {
      const response = await fetch(`/api/v1/tasks/${encodeURIComponent(id)}`, {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      });
      if (!response.ok) throw Error("Task status request failed");
      const body = await response.json();
      const state = body && typeof body === "object" ? body.state : null;
      if (typeof state !== "string" || !/^[A-Za-z][A-Za-z0-9-]*$/.test(state)) throw Error("Invalid task status response");
      renderSuccess(state, utcParts(new Date()));
    } catch {
      renderFailure();
    } finally {
      checking = false;
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.textContent = idleLabel;
    }
  });
})();
