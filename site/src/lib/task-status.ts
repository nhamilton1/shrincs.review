// Plain wording and response guard for the lead-research task page's on-demand status check.
// site/public/js/task-status-check.js mirrors these strings; keep the two in step.

export const TASK_STATUS_BACKLOG_MESSAGE = "This question is waiting to be offered. Choose another lead or check again later.";
export const TASK_STATUS_OPEN_MESSAGE = "Wait for a lease before you start. Someone may already hold the task or have an answer under review.";
export const TASK_STATUS_FAILURE_MESSAGE = "We couldn’t check this task. Try again later.";

/** True when a public GET /api/v1/tasks/<id> response carries a displayable task state. */
export function isUsableTaskStatusResponse(value: unknown): value is { state: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const state = (value as { state?: unknown }).state;
  return typeof state === "string" && /^[A-Za-z][A-Za-z0-9-]*$/.test(state);
}

/** Reader-facing wording for a state returned by the public task route. */
export function taskStatusMessage(state: string): string {
  if (state === "backlog") return TASK_STATUS_BACKLOG_MESSAGE;
  if (state === "open") return TASK_STATUS_OPEN_MESSAGE;
  return `This task’s current state is ${state}.`;
}
