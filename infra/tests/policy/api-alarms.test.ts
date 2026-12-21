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
  const cloudInit = read(join(INFRA, "modules/web-host/cloud-init.yaml.tftpl"));
  const shipperRaw = /ALERT_RE\s*=\s*re\.compile\(r"([^"]+)"\)/.exec(cloudInit)?.[1] ?? "(?!)";
  const shipperPattern = new RegExp(shipperRaw.replace("?P<marker>", "?<marker>"));
  // The lines as the API writes them. `api_workers.rs` puts the marker of a failed worker together: rust-api/tests/workers.rs has the
  // whole line.
  const source = [
    "src/api_workers.rs",
    "src/server.rs",
    "src/snapshot_service.rs",
    "src/contentsync.rs",
    "src/bugreport.rs",
    "tests/workers.rs",
    "tests/contentsync.rs",
  ].map((file) => read(join(INFRA, "../rust-api", file))).join("\n");
  for (const marker of ["api-worker-failed", "api-shutdown-failed", "content-sync-failed", "bug-report-record-failed"]) {
    const lines = [...source.matchAll(new RegExp(`"(ALERT ${marker}.*)`, "g"))].map((m) => m[1]!);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatch(journalPattern);
      expect(line, `shrincs-alert-shipper must ship ${marker}`).toMatch(shipperPattern);
    }
    for (const body of [filter, alarm]) {
      expect(monitoring).toContain(`"${marker}"`);
      expect(body).toMatch(/for_each\s+= local.api_alerts/);
      expect(body).toMatch(/namespace\s+= "Shrincs\/Api"/);
    }
  }
  for (const autoLine of [
    'ALERT auto-review-failed {"stage":"dispatch","error":"failure"}',
    'ALERT auto-review-budget-exhausted {"budget":100}',
  ]) {
    expect(autoLine).toMatch(journalPattern);
  }
  expect(monitoring).toMatch(/"content-sync-failed"\s*=\s*\{[^}]*evaluation_periods\s*=\s*6[^}]*datapoints_to_alarm\s*=\s*3/);
  expect(filter).toMatch(/log_group_name\s+= var\.api_log_group_name/);
  expect(filter).toMatch(/pattern\s+= "\\"ALERT \$\{each\.key\}\\""/);
  expect(filter).toMatch(/\bname\s+= each\.value\.metric/);
  expect(alarm).toMatch(/metric_name\s+= each\.value\.metric/);
  expect(alarm).toMatch(/evaluation_periods\s+= each\.value\.evaluation_periods/);
  expect(alarm).toMatch(/datapoints_to_alarm\s+= each\.value\.datapoints_to_alarm/);
  expect(alarm).toMatch(/alarm_actions\s+= \[aws_sns_topic\.alerts\.arn\]/);
});
