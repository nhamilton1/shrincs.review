import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { checkFindingMissionScope, checkFindingRecordScope, parseBranch } from "../src/index.ts";
import { evaluateGate, type GateInput } from "../../infra/lambdas/hygiene/gate.ts";
import { policy } from "./fixtures.ts";

const branch = parseBranch("t/TASK-000001/7/FND-090001");
const GENERIC = {
  title: "Sorted multisig key order differs for uncompressed keys",
  summary: "Key comparison uses the compressed form.",
  claim: "The sorted order differs from the serialized-byte order.",
};

function rules(data: Record<string, unknown>, opts: { policy?: typeof policy; branch?: ReturnType<typeof parseBranch> } = {}) {
  return checkFindingRecordScope("findings/FND-090001/finding.md", data, {
    branch: opts.branch ?? branch,
    policy: opts.policy ?? policy,
  }).map((i) => i.rule);
}

function finding(extra: Record<string, unknown>) {
  return { id: "FND-090001", task: "TASK-000001", finding_type: "impl-bug", claimed_severity: "low", ...GENERIC, links: [], ...extra };
}

describe("finding scope — core-library targets come from policy (#50963)", () => {
  it("exempts net-miniscript and net-wallet findings that only cite net-node, while preserving the node rule for mixed targets", () => {
    const miniscript = finding({
      targets: ["IMP-net-miniscript"],
      pins: [{ pin: "PIN-R4-net-miniscript", path: "src/miniscript/astelem.rs", symbol: "Terminal::Multi::encode" }],
      links: [{ type: "cites", target: "IMP-net-node" }],
    });
    expect(rules(miniscript)).toEqual([]);
    expect(rules(finding({
      targets: ["COD-net-miniscript-mux", "IMP-net-wallet"],
      pins: [{ pin: "PIN-R4-net-miniscript", path: "src/miniscript/mod.rs" }],
      links: [{ type: "cites", target: "PIN-R4-net-node" }],
    }))).toEqual([]);

    const mixed = finding({
      targets: ["IMP-net-node", "IMP-net-miniscript"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/validation.cpp" }],
    });
    expect(rules(mixed)).toEqual(["finding.out-of-scope-generic-node"]);

    const mixedCod = finding({
      targets: ["COD-net-node-legacy", "IMP-net-miniscript"],
      pins: [{ pin: "PIN-R4-net-node", path: "src/wallet/spend.cpp", symbol: "CreateTransactionInternal" }],
    });
    expect(rules(mixedCod)).toEqual(["finding.out-of-scope-generic-node"]);
  });

  it("reads core_library_pin_keys from policy instead of hard-coding the core libraries", () => {
    const miniscript = finding({
      targets: ["IMP-net-miniscript"],
      pins: [{ pin: "PIN-R4-net-miniscript", path: "src/miniscript/astelem.rs" }],
      links: [{ type: "cites", target: "IMP-net-node" }],
    });
    const configured = structuredClone(policy);
    configured.strata!.core_library_pin_keys = ["net-wallet"];
    expect(rules(miniscript, { policy: configured })).toEqual(["finding.out-of-scope-generic-node"]);

    const custom = finding({
      targets: ["IMP-net-extra"],
      pins: [{ pin: "PIN-R4-net-extra", path: "src/lib.rs" }],
      links: [{ type: "cites", target: "IMP-net-node" }],
    });
    const withExtra = structuredClone(policy);
    withExtra.strata!.core_library_pin_keys = ["net-wallet", "net-miniscript", "net-extra"];
    expect(rules(custom, { policy: withExtra })).toEqual([]);
    expect(rules(custom)).toEqual(["finding.out-of-scope-generic-node"]);
  });

  it("preserves the shared interpreter path distinction: no prose nexus stays generic, prose nexus passes", () => {
    const pinned = { targets: ["IMP-net-node"], pins: [{ pin: "PIN-R4-net-node", path: "src/script/interpreter.cpp", symbol: "EvalScript" }] };
    expect(rules(finding(pinned))).toEqual(["finding.out-of-scope-generic-node"]);
    expect(rules(finding({ ...pinned, claim: "EvalScript skips the SHRINCS P2MR check on 0xc2 leaves." }))).toEqual([]);
  });
});

describe("finding scope — pin condition and Qt graveyard records (#51237)", () => {
  it("rejects a pin-less IMP-net-node finding on a task lease even when its prose has a P2MR nexus", () => {
    const pinless = {
      id: "FND-090001",
      type: "finding",
      baseline: "R4",
      task: "TASK-000001",
      lease: "LSE-000007",
      finding_type: "impl-bug",
      claimed_severity: "low",
      title: "P2MR control block length is not bounded",
      summary: "P2MR spends accept long control blocks.",
      claim: "The P2MR control block check differs.",
      targets: ["IMP-net-node"],
      pins: [],
      links: [],
    };
    expect(rules(pinless)).toEqual(["finding.pin-required"]);
    expect(rules({ ...pinless, pins: [{ pin: "PIN-R4-bip", path: "SHRINCS.md" }] })).toContain(
      "finding.out-of-scope-generic-node",
    );
  });

  const nullResult = (extra: Record<string, unknown> = {}) => ({
    id: "GRV-090001",
    type: "graveyard",
    kind: "null-result",
    task: "TASK-000001",
    lease: "LSE-000007",
    subject: "IMP-net-node",
    reason_code: "claim-survived",
    title: "WalletModel fee display holds",
    summary: "bitcoin-qt QDialog path in src/qt/walletmodel.cpp",
    what_was_tried: "Read the pin.",
    where_it_broke: "Held.",
    links: [{ type: "about", target: "IMP-net-node" }],
    pins: [{ pin: "PIN-R4-net-node", path: "src/qt/walletmodel.cpp" }],
    ...extra,
  });

  it("applies the Qt rule to graveyard records by pin path or text and leaves finding-only rules findings-only", () => {
    const record = (extra: Record<string, unknown> = {}) =>
      checkFindingRecordScope("graveyard/GRV-090001.md", nullResult(extra), {
        branch: parseBranch("t/TASK-000001/7"),
        policy,
      }).map((i) => i.rule);
    expect(record()).toEqual(["finding.out-of-scope-qt"]);
    expect(record({ summary: "Checked fee display.", pins: [{ pin: "PIN-R4-net-node", path: "src/qt/walletmodel.cpp" }] })).toEqual([
      "finding.out-of-scope-qt",
    ]);
    expect(record({ title: "QDialog fee display holds", summary: "Checked fee display.", pins: [{ pin: "PIN-R4-net-node", path: "src/script/p2mr.cpp" }] })).toEqual([
      "finding.out-of-scope-qt",
    ]);
    expect(record({
      title: "P2MR control block check holds",
      summary: "P2MR spend validation rejects long control blocks.",
      pins: [],
    })).toEqual([]);
    expect(record({ title: "P2MR control block check holds", summary: "P2MR spend validation rejects long control blocks.", pins: [{ pin: "PIN-R4-net-node", path: "src/script/p2mr.cpp" }] })).toEqual([]);
  });

  it("rejects a Qt null result at the gate (issue #51237 reproduction)", () => {
    const TICK = "- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
    const md = `---\n${stringify(nullResult())}---\nDetails.\n`;
    const path = "graveyard/GRV-090001.md";
    const title = "TASK-000001 lead-research: probe";
    const input = {
      event: "pull_request",
      pr: {
        number: 900,
        head_sha: "b".repeat(40),
        branch: "t/TASK-000001/7",
        title,
        body: `## Record\n\n\`\`\`\ntask: TASK-000001\nlease: 7\n\`\`\`\n\n${TICK}`,
        author_id: 42,
        author_login: "alice",
      },
      commits: [{ sha: "c".repeat(40), message: `${title}\n\nbody\n\nAgent: test-tool/test-model\nTask: TASK-000001\nSigned-off-by: A <a@example.org>\n` }],
      files: [{ path, status: "added", bytes: md.length }],
      contents: { [path]: md },
      author: { tier: "T1", open_prs: 1, maintainer: false },
      lease: { status: "active", lease: "LSE-000007", task_kind: "lead-research", reserved_ids: ["GRV-090001"] },
      approvals: [],
      treeIssues: [],
    } as unknown as GateInput;
    const decision = evaluateGate(input, policy);
    expect(decision.conclusion).toBe("failure");
    expect(decision.issues).toContainEqual({ path, rule: "finding.out-of-scope-qt" });

    const mission = checkFindingMissionScope({ [path]: md }, [{ path, status: "added", bytes: md.length }], policy, {
      branch: parseBranch("t/TASK-000001/7"),
    });
    expect(mission.map((i) => i.rule)).toEqual(["finding.out-of-scope-qt"]);
  });
});
