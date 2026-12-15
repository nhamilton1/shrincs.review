// Round-4 regressions: new records bound to their branch's task, supersedes links limited to shared authors, and
// rejected records that stay rejected for settlement after their authors deprecate them.
import { describe, expect, it } from "vitest";
import { supersessions } from "../src/derive.ts";
import type { CommonFrontMatter, GraveyardFrontMatter, RecordFile, ReviewFrontMatter } from "../src/model.ts";
import { checkRecordTaskBinding, parseBranch, type PrFile } from "../src/pr.ts";
import { matchedObjectReviews, rejectedObjects } from "../src/points.ts";
import { common, conRec, ctx, decisionRec, emptyRepo, rec, reviewRec } from "./fixtures.ts";

describe("checkRecordTaskBinding (pr.ts)", () => {
  const branch = parseBranch("t/TASK-000005/12");
  const generated = parseBranch("t/TASK-909001/12");
  const FND = "findings/FND-000401/finding.md";
  const GRV = "graveyard/GRV-000401.md";
  const added = (path: string): PrFile[] => [{ path, status: "added", bytes: 100 }];
  const md = (fm: string) => `---\n${fm}---\nbody\n`;
  const rules = (b: ReturnType<typeof parseBranch>, files: PrFile[], contents: Record<string, string>) => checkRecordTaskBinding(b, files, contents).map((i) => i.rule);

  it("parses the branches as task branches", () => {
    expect(branch?.task).toBe("TASK-000005");
    expect(generated?.task).toBe("TASK-909001");
  });
  it("refuses a new finding naming another task", () => {
    expect(rules(branch, added(FND), { [FND]: md("id: FND-000401\ntask: TASK-000777\n") })).toEqual(["record.task-mismatch"]);
  });
  it("passes a new finding naming the branch's task", () => {
    expect(rules(branch, added(FND), { [FND]: md("id: FND-000401\ntask: TASK-000005\n") })).toEqual([]);
  });
  it("refuses a new graveyard record whose subject names another task", () => {
    expect(rules(branch, added(GRV), { [GRV]: md("id: GRV-000401\nsubject: TASK-000777\n") })).toEqual(["record.task-mismatch"]);
  });
  it("on a generated-task branch, binds only task: a graveyard subject naming the older task passes", () => {
    expect(rules(generated, added(GRV), { [GRV]: md("id: GRV-000401\nsubject: TASK-000777\ntask: TASK-909001\n") })).toEqual([]);
  });
  it("on a generated-task branch, refuses a graveyard subject naming another task when the record carries no task", () => {
    expect(rules(generated, added(GRV), { [GRV]: md("id: GRV-000401\nsubject: TASK-000777\n") })).toEqual(["record.task-mismatch"]);
  });
  it("on a generated-task branch, a graveyard subject that is not a task needs no task field", () => {
    expect(rules(generated, added(GRV), { [GRV]: md("id: GRV-000401\nsubject: COD-something\n") })).toEqual([]);
  });
  it("ignores modified records", () => {
    const modified: PrFile[] = [{ path: FND, status: "modified", bytes: 100 }, { path: GRV, status: "modified", bytes: 100 }];
    expect(rules(branch, modified, { [FND]: md("id: FND-000401\ntask: TASK-000777\n"), [GRV]: md("id: GRV-000401\nsubject: TASK-000777\n") })).toEqual([]);
  });
});

describe("supersessions need a shared author (derive.ts)", () => {
  const nodes = (supersederAuthors: number[]) => [
    conRec("old", { authors: [1] }),
    conRec("new", { authors: supersederAuthors, links: [{ type: "supersedes", target: "CON-old" }] }),
  ];
  const decisions = () => [decisionRec("CON-old", { outcome: "accepted" }), decisionRec("CON-new", { outcome: "accepted" })];

  it("an accepted node does not deprecate another author's accepted node", () => {
    expect(supersessions(emptyRepo({ nodes: nodes([2]), decisions: decisions() }), ctx()).has("CON-old")).toBe(false);
  });
  it("control: it does when its first author is an author of the target", () => {
    expect(supersessions(emptyRepo({ nodes: nodes([1, 2]), decisions: decisions() }), ctx()).get("CON-old")).toEqual(["CON-new"]);
  });
  it("listing the target's author as a co-author does not unlock it: only the first author is tied to the pull request", () => {
    expect(supersessions(emptyRepo({ nodes: nodes([2, 1]), decisions: decisions() }), ctx()).has("CON-old")).toBe(false);
  });
});

describe("a maintainer-rejected record stays rejected after its author deprecates it (points.ts)", () => {
  let seq = 0;
  const objReview = (subject: string, reviewer: number): RecordFile<ReviewFrontMatter> => {
    const r = reviewRec(subject, reviewer, "invalid").data;
    const id = `REV-9${String(++seq).padStart(5, "0")}`;
    return rec(`reviews/${id}.md`, { ...r, id, subject, created: "2026-12-01", updated: "2026-12-01" } as ReviewFrontMatter);
  };
  const grv = (deprecated: boolean) =>
    rec("graveyard/GRV-000402.md", {
      ...common("GRV-000402", "graveyard", deprecated ? { deprecated: true } : {}),
      kind: "null-result", subject: "TASK-000001", reason_code: "other", what_was_tried: "x", where_it_broke: "y",
    } as unknown as GraveyardFrontMatter);
  const node = (deprecated: boolean) => conRec("rej", deprecated ? { deprecated: true } : {}) as RecordFile<CommonFrontMatter>;

  for (const [label, subject, repoFor] of [
    ["graveyard", "GRV-000402", (d: boolean) => ({ graveyard: [grv(d)] })],
    ["graph", "CON-rej", (d: boolean) => ({ nodes: [node(d)] })],
  ] as const) {
    const repo = (deprecated: boolean) =>
      emptyRepo({ ...repoFor(deprecated), reviews: [objReview(subject, 8), objReview(subject, 9)], decisions: [decisionRec(subject, { outcome: "rejected" })] });

    it(`a ${label} record stays in rejectedObjects after deprecated: true`, () => {
      expect(rejectedObjects(repo(false), ctx())).toEqual([{ subject, authors: [1] }]);
      expect(rejectedObjects(repo(true), ctx())).toEqual([{ subject, authors: [1] }]);
    });
    it(`matchedObjectReviews still pays the refuting reviewers of the deprecated ${label} record`, () => {
      expect(matchedObjectReviews(repo(true), ctx()).map((m) => [m.reviewer, m.subject])).toEqual([[8, subject], [9, subject]]);
    });
  }
});
