// evaluatePr reads head and base file texts a few at a time: the same GitHub calls, and the same records in the
// same order, as reading them one by one.
import { describe, expect, it, vi } from "vitest";
import { loadPolicy } from "../../../checker/src/policy.ts";
import type { PrFile } from "../../../checker/src/pr.ts";
import type { GateInput } from "../hygiene/gate.ts";
import { evaluatePr, type GithubPort, type HygieneDeps, type PrDetails, type TaskApiPort } from "../hygiene/handler.ts";

const gateInputs: GateInput[] = [];
vi.mock("../hygiene/gate.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../hygiene/gate.ts")>();
  return {
    ...real,
    evaluateGate: (input: GateInput, policy: Parameters<typeof real.evaluateGate>[1]) => {
      gateInputs.push(input);
      return real.evaluateGate(input, policy);
    },
  };
});

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);

/** A read that stays in flight for a moment and records how many reads overlapped it. */
function overlapCounter() {
  const state = { inFlight: 0, max: 0, calls: [] as string[] };
  const read = async <T>(key: string, value: T): Promise<T> => {
    state.calls.push(key);
    state.inFlight++;
    state.max = Math.max(state.max, state.inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    state.inFlight--;
    return value;
  };
  return { state, read };
}

describe("evaluatePr file reads", () => {
  it("reads changed and base files with up to four in flight and builds the same records in file order", async () => {
    // Head texts: every text file but the removed one; base texts: modified .md files outside people/.
    const files: PrFile[] = [
      ...Array.from({ length: 7 }, (_, i) => ({ path: `notes/n${i}.md`, status: "modified" as const, bytes: 10 })),
      { path: "data/table.csv", status: "added", bytes: 10 },
      { path: "bin/tool.exe", status: "added", bytes: 10 },
      { path: "notes/gone.md", status: "removed", bytes: 0 },
      { path: "people/alice.md", status: "modified", bytes: 10 },
      { path: "notes/missing.md", status: "modified", bytes: 10 },
    ];
    const head = overlapCounter();
    const base = overlapCounter();
    const pr: PrDetails = { number: 5, head_sha: "b".repeat(40), head_ref: "m/notes", title: "docs: notes", body: "", author_id: 42, author_login: "alice", changed_files: files.length };
    const github: GithubPort = {
      getPr: async () => pr,
      listCommits: async () => [],
      listFiles: async () => files,
      readFile: (_sha, path) => head.read(path, path === "notes/missing.md" ? undefined : `head ${path}`),
      readBaseFile: (_n, path) => base.read(path, path === "notes/missing.md" ? undefined : `base ${path}`),
      listApprovals: async () => [],
      prsForMergeGroup: async () => [5],
      isMaintainer: async () => false,
      postCheckRun: async () => {},
      setLabels: async () => {},
      close: async () => {},
    };
    const api: TaskApiPort = {
      verifyLease: async () => ({ valid: false, reason: "no-lease" }),
      postEvent: async () => {},
      person: async () => ({ tier: "T1", open_prs: 1 }),
      approvers: async () => [],
    };
    const deps: HygieneDeps = { policy, github, api, isQueueTip: async () => false, validateTree: async () => [], repoUrl: "https://github.com/example/repo" };

    gateInputs.length = 0;
    await evaluatePr(deps, "pull_request", 5);

    const headPaths = ["notes/n0.md", "notes/n1.md", "notes/n2.md", "notes/n3.md", "notes/n4.md", "notes/n5.md", "notes/n6.md", "data/table.csv", "people/alice.md", "notes/missing.md"];
    const basePaths = ["notes/n0.md", "notes/n1.md", "notes/n2.md", "notes/n3.md", "notes/n4.md", "notes/n5.md", "notes/n6.md", "notes/missing.md"];
    // One GitHub call per file, as before.
    expect([...head.state.calls].sort()).toEqual([...headPaths].sort());
    expect([...base.state.calls].sort()).toEqual([...basePaths].sort());
    // Reads overlap, but never more than four at a time.
    expect(head.state.max).toBe(4);
    expect(base.state.max).toBe(4);
    // The records are what reading one by one produced: file order, missing texts left out.
    expect(gateInputs).toHaveLength(1);
    const input = gateInputs[0]!;
    expect(Object.entries(input.contents)).toEqual(headPaths.filter((p) => p !== "notes/missing.md").map((p) => [p, `head ${p}`]));
    expect(Object.entries(input.baseContents ?? {})).toEqual(basePaths.filter((p) => p !== "notes/missing.md").map((p) => [p, `base ${p}`]));
  });
});
