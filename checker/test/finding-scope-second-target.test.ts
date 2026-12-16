import { describe, expect, it } from "vitest";
import { checkFindingRecordScope } from "../src/finding-scope.ts";
import { parseBranch } from "../src/pr.ts";

const branch = parseBranch("t/TASK-000001/7/FND-090001");
const GENERIC = {
  title: "CWallet coin selection rounds the fee down",
  summary: "Legacy wallet fee rounding in upstream code.",
  claim: "The wallet rounds the fee down by one unit.",
};
const finding = (extra: Record<string, unknown>) => ({
  id: "FND-090001",
  task: "TASK-000001",
  finding_type: "impl-bug",
  claimed_severity: "low",
  ...GENERIC,
  targets: ["IMP-net-node"],
  links: [],
  ...extra,
});
const rules = (data: Record<string, unknown>) =>
  checkFindingRecordScope("findings/FND-090001/finding.md", data, { branch }).map((i) => i.rule);

describe("generic node finding (no upgrade word in title, summary or claim)", () => {
  it("control: pinned to a shared file, it is rejected", () => {
    expect(rules(finding({ pins: [{ pin: "PIN-R4-net-node", path: "src/validation.cpp" }] }))).toContain(
      "finding.out-of-scope-generic-node",
    );
  });

  it("a second target IMP-net-wallet does not switch the net-node rule off", () => {
    const data = finding({
      targets: ["IMP-net-node", "IMP-net-wallet"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/validation.cpp" }],
    });
    expect(rules(data)).toContain("finding.out-of-scope-generic-node");
  });

  it("a mixed COD-net-node target does not switch the net-node rule off either", () => {
    const data = finding({
      targets: ["COD-net-node-legacy", "IMP-net-wallet"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/validation.cpp" }],
    });
    expect(rules(data)).toContain("finding.out-of-scope-generic-node");
  });

  it("control: a wallet finding that only links to the node stays exempt", () => {
    const data = finding({
      targets: ["IMP-net-wallet"],
      pins: [{ pin: "PIN-R4-net-wallet", path: "crates/wallet/src/psbt/mod.rs" }],
      links: [{ type: "cites", target: "IMP-net-node" }],
    });
    expect(rules(data)).toEqual([]);
  });

  it("mixed targets with a verified net-node upgrade pin still pass", () => {
    const data = finding({
      targets: ["IMP-net-node", "IMP-net-wallet"],
      pins: [{ pin: "PIN-R4-net-node", path: "doc/p2mr-pqc.md" }],
    });
    expect(rules(data)).toEqual([]);
  });
});
