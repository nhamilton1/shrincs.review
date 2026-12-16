import { describe, expect, it } from "vitest";
import {
  TASK_STATUS_BACKLOG_MESSAGE,
  TASK_STATUS_FAILURE_MESSAGE,
  TASK_STATUS_OPEN_MESSAGE,
  isUsableTaskStatusResponse,
  taskStatusMessage,
} from "../src/lib/task-status.ts";

describe("lead-research task status check wording", () => {
  it("uses the issue's backlog and open messages", () => {
    expect(taskStatusMessage("backlog")).toBe(TASK_STATUS_BACKLOG_MESSAGE);
    expect(taskStatusMessage("open")).toBe(TASK_STATUS_OPEN_MESSAGE);
    expect(TASK_STATUS_FAILURE_MESSAGE).toBe("We couldn’t check this task. Try again later.");
  });

  it("names any other returned state", () => {
    expect(taskStatusMessage("awaiting-outcome")).toBe("This task’s current state is awaiting-outcome.");
  });

  it("accepts only a task object with a simple state string", () => {
    expect(isUsableTaskStatusResponse({ id: "TASK-000004", state: "backlog" })).toBe(true);
    expect(isUsableTaskStatusResponse({ state: "open" })).toBe(true);
    for (const bad of [null, [], "backlog", {}, { state: "" }, { state: "Open task" }, { state: 3 }, { state: "<b>" }]) {
      expect(isUsableTaskStatusResponse(bad)).toBe(false);
    }
  });
});
