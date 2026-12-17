// Regression for TASK-033831 / issue #56672: the task names test/spec/kat_to_v.awk under PIN-R4-libshrincs,
// but the R4 pin's paths map omits it, so a pins[] citation fails with pin.path-unknown even though the file
// exists at the pinned commit. Resolution must be exact (key, repo, commit, path) and reject wrong-commit blobs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFrontMatter } from "../src/frontmatter.ts";
import type { PinFrontMatter, PinRef, RecordFile } from "../src/model.ts";
import { buildPinMap, checkNodePinCitations } from "../src/pins.ts";
import { ROOT } from "./fixtures.ts";

const LIB_REPO = "SHRINCS/libshrincs";
const LIB_R4_COMMIT = "e33b4a62a686330f68b043e1c75ff70deeb8db71";
const LIB_FULL_COMMIT = "8d3798fe60f03e12ad71669e55e1e993d7737029";
const KAT_PATH = "test/spec/kat_to_v.awk";
// Verified from artifacts/wave-five/lib.json (tree sha e33b4a62..., truncated: false).
const KAT_R4_BLOB = "fda1b80cd0bb5d1f733baf094a7f617cd3b3b484";
// Same path on ssprove/shrincs-rom from artifacts/wave-five/full.json (tree sha 8d3798fe..., truncated: false).
const KAT_FULL_BLOB = "5944966772b4469b60b4d47fede5d7e38323daf9";
const REGISTERED_PATH = "test/spec/gen_vectors.py";
const REGISTERED_BLOB = "a91f8b6f7d60aff34ea68d4fe578d287e63f5ef5";

function r4Pin(): RecordFile<PinFrontMatter> {
  const path = "baseline/R4/PIN-R4-libshrincs.md";
  const { data } = parseFrontMatter(readFileSync(join(ROOT, path), "utf8"), path);
  return { path, data: data as unknown as PinFrontMatter, body: "" };
}

function diagnostics(pins: RecordFile<PinFrontMatter>[], refs: PinRef[]) {
  return checkNodePinCitations("tasks/TASK-033831.md", "R4", refs, buildPinMap(pins.map((p) => p.data)));
}

const rules = (pins: RecordFile<PinFrontMatter>[], refs: PinRef[]) =>
  diagnostics(pins, refs).map((i) => `${i.level}:${i.rule}`);

describe("TASK-033831 kat_to_v.awk pin citation diagnostics (#56672)", () => {
  it("loads the real R4 libshrincs pin at the expected repo and commit", () => {
    const pin = r4Pin().data;
    expect(pin.id).toBe("PIN-R4-libshrincs");
    expect(pin.key).toBe("libshrincs");
    expect(pin.repo).toBe(LIB_REPO);
    expect(pin.commit).toBe(LIB_R4_COMMIT);
  });

  it("accepts test/spec/kat_to_v.awk with the verified R4 blob despite omission from paths", () => {
    expect(rules([r4Pin()], [
      { pin: "PIN-R4-libshrincs", path: KAT_PATH, blob: KAT_R4_BLOB },
    ])).toEqual([]);
  });

  it("keeps a registered R4 path and commit-pinned permalink accepted as controls", () => {
    expect(rules([r4Pin()], [
      { pin: "PIN-R4-libshrincs", path: REGISTERED_PATH, blob: REGISTERED_BLOB },
      {
        pin: "PIN-R4-libshrincs",
        path: KAT_PATH,
        blob: KAT_R4_BLOB,
        permalink: `https://github.com/${LIB_REPO}/blob/${LIB_R4_COMMIT}/${KAT_PATH}`,
      },
    ])).toEqual([]);
  });

  it("rejects the R4 path when the pin points at a different commit (wrong-commit control)", () => {
    const pin = r4Pin();
    const wrongCommit: RecordFile<PinFrontMatter> = {
      ...pin,
      data: { ...pin.data, commit: LIB_FULL_COMMIT },
    };
    const issues = diagnostics([wrongCommit], [
      { pin: "PIN-R4-libshrincs", path: KAT_PATH, blob: KAT_R4_BLOB },
    ]);
    expect(issues.map((i) => `${i.level}:${i.rule}`)).toEqual(["error:pin.path-unknown"]);
    expect(issues[0]?.message).toBe(
      "pins[0] (PIN-R4-libshrincs): path test/spec/kat_to_v.awk is not listed in PIN-R4-libshrincs",
    );
  });

  it("rejects the wrong-commit blob for the R4 path", () => {
    expect(rules([r4Pin()], [
      { pin: "PIN-R4-libshrincs", path: KAT_PATH, blob: KAT_FULL_BLOB },
    ])).toEqual(["error:pin.blob-mismatch"]);
  });
});
