// ADR 0036: Ruleset M requires only `shrincs-gate`; hygiene completes it on a merge group after `ci-merge-group`
// succeeded there. The ADR 0027 ruleset check stays in the module as a switch that is off.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INFRA, read, resources, stripComments } from "./hcl.ts";

const code = (p: string) => stripComments(read(join(INFRA, p)));
const varDefault = (p: string, name: string) =>
  new RegExp(`variable\\s+"${name}"\\s*\\{[\\s\\S]*?\\n\\s*default\\s*=\\s*([^\\n]+)`).exec(code(p))?.[1]?.trim();

describe("ci-merge-group is enforced through shrincs-gate, not as a ruleset check (ADR 0036)", () => {
  const main = resources(code("modules/github/main.tf"), "github_repository_ruleset").find((r) => r.name === "main")!.body;
  it("is off by default in the module and in prod", () => {
    expect(varDefault("modules/github/variables.tf", "require_ci_merge_group")).toBe("false");
    expect(varDefault("envs/prod/variables.tf", "require_ci_merge_group")).toBe("false");
  });
  it("keeps shrincs-gate unconditional and adds ci-merge-group only behind the variable", () => {
    expect(main).toMatch(/required_check\s*\{\s*context\s*=\s*var\.required_check\s*integration_id\s*=\s*var\.bot_app_id/);
    expect(main).toMatch(/dynamic\s+"required_check"\s*\{\s*for_each\s*=\s*var\.require_ci_merge_group\s*\?\s*\[1\]\s*:\s*\[\]/);
    expect(main).toMatch(/context\s*=\s*var\.ci_merge_group_check/);
    expect(varDefault("modules/github/variables.tf", "ci_merge_group_check")).toBe('"ci-merge-group"');
  });
  it("prod passes the switch through, and the job of that name exists on merge_group", () => {
    expect(code("envs/prod/main.tf")).toMatch(/require_ci_merge_group\s*=\s*var\.require_ci_merge_group/);
    const ci = readFileSync(join(INFRA, "../.github/workflows/ci.yml"), "utf8");
    expect(ci).toMatch(/\n  ci-merge-group:\n    if: github\.event_name == 'merge_group'/);
    expect(read(join(INFRA, "envs/prod/launch.tfvars.example"))).toMatch(/^require_ci_merge_group = false\b/m);
  });
  it("hygiene waits for the job of that name", () => {
    const name = /export const CI_CHECK_NAME = "([^"]+)";/.exec(read(join(INFRA, "lambdas/hygiene/handler.ts")))?.[1];
    expect(name).toBe("ci-merge-group");
    expect(`"${name}"`).toBe(varDefault("modules/github/variables.tf", "ci_merge_group_check"));
    expect(readFileSync(join(INFRA, "../.github/workflows/ci.yml"), "utf8")).toContain(`\n  ${name}:\n`);
  });
  it("the hygiene token scope is unchanged: reading the verdict needs no new permission", () => {
    expect(code("modules/github-app-broker/main.tf")).toMatch(/hygiene\s+= \{ enabled = true, app = "bot"[^\n]*permissions = \{ contents = "read", checks = "write", issues = "write", pull_requests = "write", discussions = "write" \} \}\n/);
  });
});
