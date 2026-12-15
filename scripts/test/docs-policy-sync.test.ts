// Unsigned docs and task templates stay aligned with policy/tiers.yaml, policy/points.yaml,
// baseline/CURRENT, and the required remote MCP pre-submit checks.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

describe("CONTRIBUTING.md pre-submit checks", () => {
  const contributing = read("CONTRIBUTING.md");
  const checkSection = contributing.slice(
    contributing.indexOf("## Check locally first"),
    contributing.indexOf("## Follow-up questions"),
  );

  it("documents the required remote MCP duplicate_check and validate_draft calls beside the local checklist", () => {
    expect(checkSection).toContain("duplicate_check");
    expect(checkSection).toContain("validate_draft");
    expect(checkSection).toContain("POST https://shrincs.review/api/v1/mcp");
  });
});

describe("AGENTS.md policy alignment", () => {
  const agents = read("AGENTS.md");
  const tiers = parse(read("policy/tiers.yaml")) as {
    entry_bar: { account_age_days: number };
    new_account: { under_days: number; lease_total: number };
  };
  const points = parse(read("policy/points.yaml")) as {
    guardrail_release: number;
  };

  it("§1.1 entry bar wording matches policy/tiers.yaml and GOVERNANCE.md", () => {
    const sec = agents.slice(
      agents.indexOf("### 1.1 Joining, consent and sign-in"),
      agents.indexOf("### 1.2 The active baseline"),
    );
    expect(tiers.entry_bar.account_age_days).toBe(0);
    expect(sec).not.toContain("is the age of the GitHub account only (90 days)");
    expect(sec).toContain("policy/tiers.yaml");
    expect(sec).toContain("entry_bar.account_age_days: 0");
    expect(sec).toContain(`${tiers.new_account.lease_total}`);
    expect(sec).toContain(`${tiers.new_account.under_days}`);
    expect(sec).toContain("GOVERNANCE.md");
  });

  it("§1.7 guardrail release pay wording defers to policy/points.yaml", () => {
    const sec = agents.slice(
      agents.indexOf("### 1.7 If your model refuses a task"),
      agents.indexOf("### 1.8 Consulting the Knowledge Atlas"),
    );
    expect(points.guardrail_release).toBe(0);
    expect(sec).not.toMatch(/paid like a null\s+result/i);
    expect(sec).toContain("policy/points.yaml");
    expect(sec).toContain("guardrail_release");
  });
});

describe("protocol/templates baseline references", () => {
  const dir = join(ROOT, "protocol", "templates");
  const files = readdirSync(dir).filter((f) => f.endsWith(".md"));

  it("no template cites stale 'R3 since'", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(join(dir, file), "utf8");
      expect(content, file).not.toMatch(/R3 since/i);
    }
  });
});
