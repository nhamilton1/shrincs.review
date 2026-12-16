import { createRequire } from "node:module";
import { expect, test } from "@playwright/test";

const req = createRequire(import.meta.url);
const axeSource = createRequire(req.resolve("@axe-core/playwright"))("axe-core").source as string;
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const TASK_ID = "TASK-000004";
const TASK_PATH = `/node/${TASK_ID}/`;
const BACKLOG_MESSAGE = "This question is waiting to be offered. Choose another lead or check again later.";
const OPEN_MESSAGE = "Wait for a lease before you start. Someone may already hold the task or have an answer under review.";
const FAILURE_MESSAGE = "We couldn’t check this task. Try again later.";

test("lead-research task page shows the status check beside slots and loads no task data", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the status check button needs scripts");
  const taskRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/v1/tasks")) taskRequests.push(request.url());
  });
  await page.goto(TASK_PATH);
  const button = page.getByRole("button", { name: "Check current status" });
  await expect(button).toBeVisible();
  const hint = page.locator(`[id="${TASK_ID}-status-hint"]`);
  await expect(hint).toHaveText("Checks this task only. No lease is created.");
  await expect(button).toHaveAttribute("aria-describedby", `${TASK_ID}-status-hint`);
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(taskRequests).toEqual([]);
  // Loading the page sends no lease or status request.
  await expect(page.locator("[data-task-status-result]")).toHaveText("");
});

test("one click reads only this task and shows backlog, open, other state and out-of-date failure in text", async ({ page, context, baseURL, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the status check button needs scripts");
  await context.addCookies([{ name: "session", value: "secret", url: baseURL! }]);
  let mode: "backlog" | "open" | "done" | "fail" | "invalid" = "backlog";
  let calls = 0;
  const seen: { method: string; path: string; cookie?: string; authorization?: string }[] = [];
  await page.route(`**/api/v1/tasks/${TASK_ID}`, async (route) => {
    calls++;
    const request = route.request();
    const url = new URL(request.url());
    seen.push({
      method: request.method(),
      path: url.pathname + url.search,
      cookie: request.headers().cookie,
      authorization: request.headers().authorization,
    });
    if (mode === "fail") return route.fulfill({ status: 500, json: { error: "failed" } });
    if (mode === "invalid") return route.fulfill({ json: { state: 7 } });
    return route.fulfill({ json: { id: TASK_ID, state: mode, slots: 2, active: 0, fulfilled: 0 } });
  });

  await page.goto(TASK_PATH);
  expect(calls).toBe(0);
  const button = page.getByRole("button", { name: "Check current status" });
  const result = page.locator("[data-task-status-result]");

  await button.click();
  await expect(result).toContainText(BACKLOG_MESSAGE);
  await expect(result.locator("time")).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  expect(calls).toBe(1);

  mode = "open";
  await button.click();
  await expect(result).toContainText(OPEN_MESSAGE);
  await expect(result.locator("time")).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  expect(calls).toBe(2);

  mode = "done";
  await button.click();
  await expect(result).toContainText("This task’s current state is done.");
  expect(calls).toBe(3);

  mode = "fail";
  await button.click();
  await expect(result).toContainText(FAILURE_MESSAGE);
  await expect(result).toContainText("out of date");
  await expect(result).toContainText("This task’s current state is done.");
  await expect(result).toHaveAttribute("data-task-status-stale", "true");
  expect(calls).toBe(4);

  mode = "invalid";
  await button.click();
  await expect(result).toContainText(FAILURE_MESSAGE);
  await expect(result).toContainText("out of date");
  expect(calls).toBe(5);

  for (const request of seen) {
    expect(request.method).toBe("GET");
    expect(request.path).toBe(`/api/v1/tasks/${TASK_ID}`);
    expect(request.cookie).toBeUndefined();
    expect(request.authorization).toBeUndefined();
  }
});

test("status check and result have no serious axe violations", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "axe needs page scripts");
  await page.addInitScript({ content: axeSource });
  await page.route(`**/api/v1/tasks/${TASK_ID}`, (route) => route.fulfill({ json: { id: TASK_ID, state: "backlog" } }));
  await page.goto(TASK_PATH);
  const button = page.getByRole("button", { name: "Check current status" });
  await button.click();
  await expect(page.locator("[data-task-status-result]")).toContainText(BACKLOG_MESSAGE);
  const violations = await page.evaluate(async (tags) => {
    const axe = (window as unknown as { axe: { run: (ctx: Document, opts: unknown) => Promise<{ violations: { id: string; impact?: string | null }[] }> } }).axe;
    const res = await axe.run(document, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] });
    return res.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id);
  }, TAGS);
  expect(violations).toEqual([]);
});

test("with scripts off the task page keeps its static state and links to the public task record", async ({ page, javaScriptEnabled }) => {
  test.skip(javaScriptEnabled, "checks the no-JavaScript fallback");
  const taskRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/v1/tasks")) taskRequests.push(request.url());
  });
  const res = await page.goto(TASK_PATH);
  expect(res?.status()).toBe(200);
  // The build-time task state and slot counts remain readable without scripts.
  const fields = page.locator("[data-record-fields]");
  await expect(fields).toContainText("Task state");
  await expect(fields).toContainText("paused");
  await expect(page.locator("[data-task-slots]")).toHaveText("0 of 2 leased, 0 fulfilled");
  // The script-only button, hint and result area stay hidden or empty.
  await expect(page.locator("[data-task-status-check]")).toBeHidden();
  await expect(page.locator("[data-task-status-check-wrap]")).toBeHidden();
  await expect(page.locator(`[id="${TASK_ID}-status-hint"]`)).toBeHidden();
  await expect(page.locator("[data-task-status-result]")).toHaveText("");
  // A visible fallback explains the missing live check and links to the public task endpoint.
  const fallback = page.locator(".task-status-nojs");
  await expect(fallback).toBeVisible();
  await expect(fallback).toContainText("Scripts are off");
  await expect(fallback.locator("a")).toHaveAttribute("href", `/api/v1/tasks/${TASK_ID}`);
  expect(taskRequests).toEqual([]);
});
