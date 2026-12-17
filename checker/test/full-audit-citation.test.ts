// Regression for issue #56689: TASK-036478 cites proof/audit/check.sh on PIN-R4-libshrincs-full,
// whose path map omits the script. Exercise the real R4 pin maps and distinguish the full-tree blob
// from the main-pin check.sh blob.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFrontMatter } from "../src/frontmatter.ts";
import type { PinFrontMatter, PinRef, RecordFile } from "../src/model.ts";
import { buildPinMap, checkNodePinCitations } from "../src/pins.ts";
import { rec, ROOT } from "./fixtures.ts";

const LIB_REPO = "SHRINCS/libshrincs";
const FULL_COMMIT = "8d3798fe60f03e12ad71669e55e1e993d7737029";
const MAIN_COMMIT = "e33b4a62a686330f68b043e1c75ff70deeb8db71";
const FULL_CHECK = "c4a83d195542692803df1045d1b24eb4627b772e";
const MAIN_CHECK = "89697c5605fc32b0b83742e4b003536222266159";

function loadPin(key: "libshrincs" | "libshrincs-full"): RecordFile<PinFrontMatter> {
  const path = `baseline/R4/PIN-R4-${key}.md`;
  const parsed = parseFrontMatter(readFileSync(join(ROOT, path), "utf8"), path);
  return rec(path, parsed.data as unknown as PinFrontMatter);
}

const pins = [loadPin("libshrincs"), loadPin("libshrincs-full")];
const check = (refs: PinRef[]) =>
  checkNodePinCitations("graveyard/GRV-037003.md", "R4", refs, buildPinMap(pins.map((p) => p.data)))
    .map((i) => `${i.level}:${i.rule}`);

describe("full-pin audit check.sh citation for TASK-036478 (issue #56689)", () => {
  it("resolves proof/audit/check.sh on PIN-R4-libshrincs-full with its full-tree blob", () => {
    expect(check([
      {
        pin: "PIN-R4-libshrincs-full",
        path: "proof/audit/check.sh",
        blob: FULL_CHECK,
        permalink: `https://github.com/${LIB_REPO}/blob/${FULL_COMMIT}/proof/audit/check.sh`,
      },
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/check.sh" },
    ])).toEqual([]);
  });

  it("distinguishes the main-pin check.sh blob from the full-pin blob", () => {
    expect(check([
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/check.sh", blob: MAIN_CHECK },
    ])).toEqual(["error:pin.blob-mismatch"]);
    expect(check([
      { pin: "PIN-R4-libshrincs", path: "proof/audit/check.sh", blob: MAIN_CHECK },
    ])).toEqual([]);
    expect(check([
      { pin: "PIN-R4-libshrincs", path: "proof/audit/check.sh", blob: FULL_CHECK },
    ])).toEqual(["error:pin.blob-mismatch"]);
  });

  it("binds the full-pin supplement to the full commit for permalinks and wrong blobs", () => {
    expect(check([
      {
        pin: "PIN-R4-libshrincs-full",
        path: "proof/audit/check.sh",
        blob: FULL_CHECK,
        permalink: `https://github.com/${LIB_REPO}/blob/${MAIN_COMMIT}/proof/audit/check.sh`,
      },
    ])).toEqual(["error:pin.permalink-commit"]);
    expect(check([
      { pin: "PIN-R4-libshrincs-full", path: "proof/audit/check.sh", blob: "f".repeat(40) },
    ])).toEqual(["error:pin.blob-mismatch"]);
  });
});
