// Session-3 owner decisions on budgets and mail (ADRs 5080-5083) as static checks over the HCL.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INFRA, read, rel, resources, stripComments, tfFiles, walk } from "./hcl.ts";

const tf = tfFiles().map((p) => ({ path: rel(p), code: stripComments(read(p)) }));
const code = (path: string): string => {
  const f = tf.find((t) => t.path === path);
  if (!f) throw new Error(`missing ${path}`);
  return f.code;
};
const block = (path: string, type: string, name: string): string => {
  const b = resources(code(path), type).find((r) => r.name === name);
  if (!b) throw new Error(`missing ${type}.${name} in ${path}`);
  return b.body;
};
const variableDefault = (path: string, name: string): string | undefined => {
  const m = new RegExp(`variable\\s+"${name}"\\s*\\{[\\s\\S]*?\\n\\s*default\\s*=\\s*([^\\n]+)`).exec(code(path));
  return m?.[1]?.trim();
};
const all = (type: string) => tf.flatMap((f) => resources(f.code, type).map((b) => ({ ...b, path: f.path })));

describe("budgets: alerts, and only CI/runner work may stall (ADR 5080)", () => {
  it("account budget $3,000 with alerts at $500/$1,000/$2,000/$3,000 to ops+alerts@", () => {
    const v = "bootstrap/variables.tf";
    expect(variableDefault(v, "monthly_budget_usd")).toBe("3000");
    expect(variableDefault(v, "budget_alert_thresholds_usd")).toBe("[500, 1000, 2000, 3000]");
    expect(variableDefault(v, "alert_email")).toBe('"ops+alerts@shrincs.review"');
    const b = block("bootstrap/main.tf", "aws_budgets_budget", "monthly");
    expect(b).toMatch(/threshold_type\s*=\s*"ABSOLUTE_VALUE"/);
    expect(b).toMatch(/notification_type\s*=\s*"ACTUAL"/);
  });

  it("the runner hard ceiling is the only Budgets action, and it can only deny RunInstances to the dispatcher", () => {
    const actions = all("aws_budgets_budget_action");
    expect(actions.map((a) => `${a.path}:${a.name}`)).toEqual(["modules/runner-fleet/main.tf:deny_dispatcher"]);
    const rf = "modules/runner-fleet/main.tf";
    const a = block(rf, "aws_budgets_budget_action", "deny_dispatcher");
    expect(a).toMatch(/action_type\s*=\s*"APPLY_IAM_POLICY"/);
    expect(a).toMatch(/roles\s*=\s*\[aws_iam_role\.fn\["dispatcher"\]\.name\]/);
    expect(a).not.toMatch(/users\s*=|groups\s*=|scp_action_definition|ssm_action_definition|target_ids/);
    // The deny policy names exactly one action.
    expect(block(rf, "aws_iam_policy", "deny_run_instances")).toMatch(/Statement\s*=\s*\[\{ Effect = "Deny", Action = "ec2:RunInstances", Resource = "\*" \}\]/);
    // The Budgets role may attach only that policy, and only to the dispatcher role.
    const role = block(rf, "aws_iam_role_policy", "budgets_action");
    expect(role).toMatch(/Action\s*=\s*\["iam:AttachRolePolicy", "iam:DetachRolePolicy"\]/);
    expect(role).toMatch(/Resource\s*=\s*aws_iam_role\.fn\["dispatcher"\]\.arn/);
    expect(role).toMatch(/"iam:PolicyARN" = aws_iam_policy\.deny_run_instances\.arn/);
    expect(variableDefault("envs/prod/variables.tf", "budget_hard_ceiling_usd")).toBe("3000");
  });

  it("no SCP, budget-triggered deny or kill switch can reach the site, API host, DNS or webhook path", () => {
    expect(all("aws_organizations_policy")).toEqual([]);
    // Only the runner fleet's dispatcher role is the target of anything budget-driven.
    for (const f of tf) {
      if (f.path === "modules/runner-fleet/main.tf") continue;
      expect(f.code, f.path).not.toMatch(/budgets\.amazonaws\.com|aws_budgets_budget_action/);
    }
  });

  it("llm_monthly_cap_usd is a root variable feeding the Bedrock budget and the orchestrator guard", () => {
    expect(variableDefault("envs/prod/variables.tf", "llm_monthly_cap_usd")).toBe("1000");
    const root = code("envs/prod/main.tf");
    expect(root).toMatch(/llm_monthly_cap_usd\s*=\s*var\.llm_monthly_cap_usd/);
    expect(root).toMatch(/monthly_cap_usd\s*=\s*var\.llm_monthly_cap_usd/);
    expect(block("modules/orchestrator/main.tf", "aws_lambda_function", "orchestrator")).toMatch(/ORCHESTRATOR_MONTHLY_CAP_USD\s*=\s*tostring\(var\.monthly_cap_usd\)/);
    const budget = block("modules/observability/main.tf", "aws_budgets_budget", "bedrock");
    expect(budget).toMatch(/limit_amount\s*=\s*tostring\(var\.llm_monthly_cap_usd\)/);
    const services = budget.match(/name\s*=\s*"Service"\s+values\s*=\s*\[([^\]]+)\]/)?.[1] ?? "";
    expect(services).toContain('"Amazon Bedrock"');
    expect(services).toContain('"Claude Opus 5.5 (Amazon Bedrock Edition)"');
  });
});

describe("DNS never touches mail records (ADR 5081)", () => {
  const records = all("aws_route53_record");
  it("no MX record, no _domainkey record, no apex TXT anywhere in HCL", () => {
    expect(records.length).toBeGreaterThan(3);
    for (const r of records) {
      expect(r.body, `${r.path} ${r.name}`).not.toMatch(/type\s*=\s*"MX"/);
      expect(r.body, `${r.path} ${r.name}`).not.toMatch(/_domainkey/);
      if (/type\s*=\s*"TXT"/.test(r.body)) expect(r.body, r.name).toMatch(/name\s*=\s*"_dmarc\.\$\{var\.apex_domain\}"/);
    }
    for (const f of tf) expect(f.code, f.path).not.toMatch(/null_mx|"0 \."/);
  });
  it("allow_overwrite only on the apex alias, www and apex CAA", () => {
    const over = records.filter((r) => /allow_overwrite/.test(r.body)).map((r) => `${r.path}:${r.name}`);
    expect(over.sort()).toEqual(["modules/dns/main.tf:alias", "modules/dns/main.tf:caa", "modules/dns/main.tf:www", "modules/web-host/main.tf:acm_validation"]);
    // ACM validation records are the `_<token>.<name>` CNAMEs ACM hands out, never a mail record.
    expect(block("modules/web-host/main.tf", "aws_route53_record", "acm_validation")).toMatch(/resource_record_name/);
    expect(block("modules/dns/main.tf", "aws_route53_record", "dmarc")).not.toMatch(/allow_overwrite/);
  });
  it("DMARC is p=reject with strict DKIM alignment and the ops+dmarc@ rua", () => {
    const dns = code("modules/dns/main.tf");
    expect(dns).toMatch(/"v=DMARC1; p=reject; adkim=s; rua=mailto:\$\{var\.dmarc_rua_email\};"/);
    expect(variableDefault("envs/prod/variables.tf", "dmarc_rua_email")).toBe('"ops+dmarc@shrincs.review"');
    expect(variableDefault("envs/prod/variables.tf", "caa_iodef_email")).toBe('"ops+caa@shrincs.review"');
  });
});

describe("mail root: imports, least privilege, own state (ADRs 5082, 5083)", () => {
  const m = "envs/mail/main.tf";
  it("has its own state key", () => {
    expect(read(join(INFRA, "envs/mail/backend.tf"))).toMatch(/key\s*=\s*"mail\/terraform\.tfstate"/);
  });
  it("imports the operator-created rule set, bucket, bucket policy and topic, and protects them", () => {
    const imports = [...code(m).matchAll(/import\s*\{\s*to\s*=\s*([\w.]+)/g)].map((x) => x[1]);
    expect(imports.sort()).toEqual(["aws_s3_bucket.mail", "aws_s3_bucket_policy.mail", "aws_ses_active_receipt_rule_set.inbound", "aws_ses_receipt_rule_set.inbound", "aws_sns_topic.inbound"]);
    for (const [t, n] of [["aws_s3_bucket", "mail"], ["aws_s3_bucket_policy", "mail"], ["aws_ses_receipt_rule_set", "inbound"], ["aws_ses_active_receipt_rule_set", "inbound"], ["aws_sns_topic", "inbound"]] as const) {
      expect(block(m, t, n), `${t}.${n}`).toMatch(/prevent_destroy\s*=\s*true/);
    }
    // The receipt rule, the domain identity and Route 53 mail records stay operator-managed.
    expect(code(m)).not.toMatch(/resource\s+"aws_ses_receipt_rule"|resource\s+"aws_sesv2_email_identity"|resource\s+"aws_ses_domain|resource\s+"aws_route53_record"/);
  });
  it("the bucket policy keeps SES writing, scoped by SourceAccount and SourceArn", () => {
    const p = block(m, "aws_s3_bucket_policy", "mail");
    expect(p).toMatch(/Principal\s*=\s*\{ Service = "ses\.amazonaws\.com" \}/);
    expect(p).toMatch(/"aws:SourceAccount" = var\.account_id/);
    expect(p).toMatch(/"aws:SourceArn" = local\.ses_rule_arns/);
    expect(code(m)).toMatch(/receipt-rule-set\/\$\{var\.receipt_rule_set_name\}:receipt-rule\/\*/);
  });
  it("the forwarder role reads only the mail prefix and sends only as forwarder@", () => {
    const d = code(m);
    const pol = /data\s+"aws_iam_policy_document"\s+"forwarder"\s*\{([\s\S]*?)\n\}/.exec(d)?.[1] ?? "";
    const actions = [...pol.matchAll(/actions\s*=\s*\[([^\]]*)\]/g)].flatMap((x) => (x[1] ?? "").split(",").map((s) => s.trim().replace(/"/g, "")));
    expect(actions.sort()).toEqual(["kms:Decrypt", "logs:CreateLogStream", "logs:PutLogEvents", "s3:GetObject", "ses:SendRawEmail"]);
    expect(pol).toMatch(/resources\s*=\s*\["\$\{aws_s3_bucket\.mail\.arn\}\/\$\{var\.mail_object_prefix\}\*"\]/);
    expect(pol).toMatch(/variable\s*=\s*"ses:FromAddress"\s*\n\s*values\s*=\s*\[var\.forward_from\]/);
    expect(pol).not.toMatch(/"\*"/);
    expect(variableDefault("envs/mail/variables.tf", "forward_from")).toBe('"forwarder@shrincs.review"');
  });
  it("forward_to has no default, and the forwarder subscribes next to (not instead of) the existing subscription", () => {
    const fwdTo = /variable\s+"forward_to"\s*\{([\s\S]*?)\n\}/.exec(code("envs/mail/variables.tf"))?.[1] ?? "";
    expect(fwdTo).toMatch(/type\s*=\s*string/);
    expect(fwdTo).not.toMatch(/default\s*=/);
    expect(block(m, "aws_sns_topic_subscription", "forwarder")).toMatch(/protocol\s*=\s*"lambda"/);
    expect(all("aws_sns_topic_subscription").filter((s) => s.path === m)).toHaveLength(1);
    expect(block(m, "aws_lambda_permission", "sns")).toMatch(/source_arn\s*=\s*aws_sns_topic\.inbound\.arn/);
  });
});

describe("no personal email addresses in infra (common rules)", () => {
  it("every address is an ops+/forwarder@ shrincs.review address, a placeholder, or example.*", () => {
    const files = walk().filter((p) => !/\.(zip|lock\.hcl)$/.test(p) && !rel(p).startsWith("tests/"));
    for (const p of files) {
      for (const a of read(p).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g) ?? []) {
        expect(a, rel(p)).toMatch(/^(ops(\+[a-z]+)?|forwarder)@shrincs\.review$|@example\.(com|net|org|invalid)$|@users\.noreply\.github\.com$/);
      }
    }
  });
});
