import { describe, expect, it } from "vitest";
import type { PinFrontMatter, PinRef, RecordFile } from "../src/model.ts";
import { buildPinMap, checkNodePinCitations } from "../src/pins.ts";
import { pinRec } from "./fixtures.ts";

const LIB_REPO = "SHRINCS/libshrincs";
const LIB_FULL = "8d3798fe60f03e12ad71669e55e1e993d7737029";
const FULL_DECL = "e42e5260b200a6de093784cdf9b26733a2b1cf38";
const FULL_CHECK = "c4a83d195542692803df1045d1b24eb4627b772e";
const MAIN_DECL = "f892433550476735600e45881ef055e6a5f79fbe";
const MAIN_CHECK = "89697c5605fc32b0b83742e4b003536222266159";
const OTHER = "a".repeat(40);

const fullPin = (paths: Record<string, string> = {}, extra: Partial<PinFrontMatter> = {}) =>
  pinRec("libshrincs-full", {
    id: "PIN-R4-libshrincs-full",
    baseline: "R4",
    repo: LIB_REPO,
    commit: LIB_FULL,
    paths,
    ...extra,
  });

const check = (pins: RecordFile<PinFrontMatter>[], refs: PinRef[]) =>
  checkNodePinCitations("graveyard/GRV-999999.md", "R4", refs, buildPinMap(pins.map((p) => p.data)))
    .map((i) => `${i.level}:${i.rule}`);

describe("audit-paths: PIN-R4-libshrincs-full audit source citations (issue #56675)", () => {
  it("verifies declarations.awk and check.sh at the exact full-pin commit", () => {
    expect(check([fullPin({ "proof/internal/ssprove/": "unverified" })], [
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/declarations.awk", blob: FULL_DECL },
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/check.sh", blob: FULL_CHECK },
    ])).toEqual([]);
  });

  it("rejects the main-pin audit blobs at the full-pin commit", () => {
    expect(check([fullPin()], [
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/declarations.awk", blob: MAIN_DECL },
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/check.sh", blob: MAIN_CHECK },
    ])).toEqual(["error:pin.blob-mismatch", "error:pin.blob-mismatch"]);
  });

  it("matches only the exact key, repo and commit identity", () => {
    for (const extra of [
      { commit: "f".repeat(40) },
      { key: "libshrincs-other" },
      { repo: "other/libshrincs" },
    ] satisfies Partial<PinFrontMatter>[]) {
      expect(check([fullPin({ "README.md": OTHER }, extra)], [
        { pin: "PIN-R4-libshrincs-full", path: "proof/audit/declarations.awk", blob: FULL_DECL },
        { pin: "PIN-R4-libshrincs-full", path: "proof/audit/check.sh", blob: FULL_CHECK },
      ])).toEqual(["error:pin.path-unknown", "error:pin.path-unknown"]);
    }
  });

  it("never overrides explicit listed or unverified entries", () => {
    const listed = fullPin({ "proof/audit/check.sh": OTHER });
    expect(check([listed], [
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/check.sh", blob: OTHER },
    ])).toEqual([]);
    expect(check([listed], [
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/check.sh", blob: FULL_CHECK },
    ])).toEqual(["error:pin.blob-mismatch"]);
    const unverified = fullPin({ "proof/audit/declarations.awk": "unverified" });
    expect(check([unverified], [
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/declarations.awk", blob: FULL_DECL },
    ])).toEqual(["flag:pin.blob-unverified"]);
  });
});
