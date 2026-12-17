// Unsigned docs and task templates stay aligned with policy/tiers.yaml, policy/points.yaml,
// baseline/CURRENT, and the required remote MCP pre-submit checks.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ORG_ONLY_TICK } from "../../checker/src/pr.ts";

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

  it("§6 cites baseline/CURRENT (R4) rather than baseline/R1/ as the active baseline", () => {
    const sec = agents.slice(
      agents.indexOf("## 6. Using the signet in review work"),
      agents.indexOf("## 7. Testing on SHRINCSNET"),
    );
    expect(sec).not.toContain("`baseline/R1/`");
    expect(sec).toContain("`baseline/CURRENT`");
    expect(sec).toContain("`R4`");
  });

  it("§7 lists the closed A2 hosts rather than a *.shrincsnet.com wildcard", () => {
    const sec = agents.slice(
      agents.indexOf("## 7. Testing on SHRINCSNET"),
      agents.indexOf("## 8. The SHRINCS BIP"),
    );
    expect(sec).not.toContain("*.shrincsnet.com");
    for (const host of ["shrincsnet.com", "mempool.shrincsnet.com", "mcp.shrincsnet.com", "faucet.shrincsnet.com"]) {
      expect(sec, host).toContain(`\`${host}\``);
    }
  });

  it("§1.3 and §1.8 document dual Accept and HTTP 406 recovery for raw MCP HTTP calls (#54248)", () => {
    for (const marker of ["### 1.3 MCP servers", "### 1.8 Consulting the Knowledge Atlas"]) {
      const start = agents.indexOf(marker);
      const end = agents.indexOf("\n### ", start + marker.length);
      const sec = agents.slice(start, end < 0 ? undefined : end);
      expect(sec).toContain("Accept: application/json, text/event-stream");
      expect(sec).toContain("406");
      expect(sec).toMatch(/resend/i);
    }
  });

  it("§8 cites R4 and PIN-R4-bip as the active baseline", () => {
    const sec = agents.slice(
      agents.indexOf("## 8. The SHRINCS BIP"),
      agents.indexOf("## Sources"),
    );
    expect(sec).toContain("PIN-R4-bip");
    expect(sec).toContain("Review work is against R4");
    expect(sec).not.toContain("Review work is against R3");
  });
});

describe("protocol/templates and PR template alignment", () => {
  const dir = join(ROOT, "protocol", "templates");
  const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  const rates = parse(read("policy/rates.yaml")) as {
    follow_ups: { per_pr: number };
  };

  it("no template cites stale 'R3 since'", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(join(dir, file), "utf8");
      expect(content, file).not.toMatch(/R3 since/i);
    }
  });

  it("every PR form in protocol/templates/*.md includes the required F4 checkbox matching ORG_ONLY_TICK", () => {
    expect(files.length).toBe(17);
    let formCount = 0;
    for (const file of files) {
      const content = readFileSync(join(dir, file), "utf8");
      const forms = content.split(/(?=^## PR form:)/m).filter((part) => part.startsWith("## PR form:"));
      expect(forms.length, file).toBeGreaterThanOrEqual(1);
      for (const form of forms) {
        formCount++;
        const heading = form.split("\n", 1)[0];
        expect(form, `${file} (${heading})`).toContain("### Hard rule (required)");
        expect(ORG_ONLY_TICK.test(form), `${file} (${heading}) unchecked`).toBe(false);
        expect(
          ORG_ONLY_TICK.test(form.replace("- [ ] No writes", "- [x] No writes")),
          `${file} (${heading}) ticked`,
        ).toBe(true);
      }
    }
    expect(formCount).toBe(20);
  });

  it("no template, PR template, or seed generator says 'at most 5 per PR' (policy/rates.yaml sets per_pr: 3)", () => {
    expect(rates.follow_ups.per_pr).toBe(3);
    const prTemplate = read(".github/pull_request_template.md");
    expect(prTemplate).not.toContain("at most 5 per PR");
    expect(prTemplate).toContain("at most 3 per PR");
    const seedGen = read("scripts/seed/generate-templates.ts");
    expect(seedGen).not.toContain("at most 5 per PR");
    expect(seedGen).toContain("at most 3 per PR");
    for (const file of files) {
      const content = readFileSync(join(dir, file), "utf8");
      expect(content, file).not.toContain("at most 5 per PR");
    }
  });

  it("no template or seed generator says 'credit is attribution only' (follow-ups share follow_up_credit per §6.15)", () => {
    const expectedWording =
      "Follow-ups earn no points on submission; if someone else's finding from its task is accepted, askers share follow_up_credit (protocol §6.15; does not count toward tiers).";
    const seedGen = read("scripts/seed/generate-templates.ts");
    expect(seedGen).not.toContain("credit is attribution only");
    expect(seedGen).toContain(expectedWording);
    let updatedCount = 0;
    for (const file of files) {
      const content = readFileSync(join(dir, file), "utf8");
      expect(content, file).not.toContain("credit is attribution only");
      const matches = content.split(expectedWording).length - 1;
      updatedCount += matches;
    }
    expect(updatedCount).toBe(12);
  });
});

describe("guardrails page held-tasks wording", () => {
  it("documents pre-held #misalignment tasks and renders Held since, No recorded stop, and held from creation", () => {
    const page = read("site/src/pages/guardrails/index.astro");
    expect(page).not.toContain(">First stop<");
    expect(page).toContain(">Held since<");
    expect(page).toContain("No recorded stop");
    expect(page).toContain("held from creation");
    expect(page).toContain("#misalignment");
  });
});

describe("ADR 0041 migration version", () => {
  it("cites migration v15 for tasks.backlog", () => {
    const adr = read("docs/adr/0041-active-task-window.md");
    expect(adr).toContain("migration v15");
    expect(adr).toContain("migration is v15");
    expect(adr).not.toContain("migration v14");
    expect(adr).not.toContain("migration is v14");
  });
});
