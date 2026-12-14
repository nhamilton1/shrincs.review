import { join } from "node:path";
import { expect, it } from "vitest";
import { INFRA, read, resources } from "./hcl.ts";

it("routes API worker and shutdown markers from the host log group to SNS without auto-review", () => {
  const host = read(join(INFRA, "modules/web-host/main.tf"));
  const monitoring = read(join(INFRA, "modules/observability/main.tf"));
  const filter = resources(monitoring, "aws_cloudwatch_log_metric_filter").find((r) => r.name === "api_alert")?.body ?? "";
  const alarm = resources(monitoring, "aws_cloudwatch_metric_alarm").find((r) => r.name === "api_alert")?.body ?? "";
  expect(host + monitoring).not.toContain('"api_failure"');
  expect(read(join(INFRA, "envs/prod/main.tf"))).toMatch(/api_log_group_name\s+= module.web_host.log_group_name/);
  const runbook = read(join(INFRA, "host/README.md"));
  const journalPattern = new RegExp(/Regex MESSAGE (.+)/.exec(runbook)?.[1] ?? "(?!)");
  const source = ["api-workers.ts", "server.ts"].map((file) => read(join(INFRA, "../api/src", file))).join("\n");
  for (const marker of ["api-worker-failed", "api-shutdown-failed"]) {
    const lines = source.split("\n").filter((line) => line.includes(`ALERT ${marker}`));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.slice(line.indexOf("ALERT"))).toMatch(journalPattern);
    for (const body of [filter, alarm]) {
      expect(monitoring).toContain(`"${marker}"`);
      expect(body).toMatch(/for_each\s+= local.api_alerts/);
      expect(body).toMatch(/namespace\s+= "Shrincs\/Api"/);
    }
  }
  expect(filter).toMatch(/log_group_name\s+= var\.api_log_group_name/);
  expect(filter).toMatch(/pattern\s+= "\\"ALERT \$\{each\.key\}\\""/);
  expect(filter).toMatch(/\bname\s+= each\.value\.metric/);
  expect(alarm).toMatch(/metric_name\s+= each\.value\.metric/);
  expect(alarm).toMatch(/alarm_actions\s+= \[aws_sns_topic\.alerts\.arn\]/);
});
