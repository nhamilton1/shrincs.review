// Regression for TASK-035956 / issue #56667: the tutorial pin lists only the review guide
// (PDF and TeX source), not the Rocq file quoted by the guide's lstinputlisting. A direct
// citation of proof/ssprove/lib/games/smud.v therefore fails with pin.path-unknown even though
// GRV-038640 can pin the registered TeX listing lines that include the file.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFrontMatter } from "../src/frontmatter.ts";
import type { PinFrontMatter, PinRef, RecordFile } from "../src/model.ts";
import { buildPinMap, checkNodePinCitations } from "../src/pins.ts";
import { rec, ROOT } from "./fixtures.ts";

const LIB_REPO = "SHRINCS/libshrincs";
const TUTORIAL_COMMIT = "0c572e747430af5a4fa7ddd7d3089fdffeb59d7d";
const MAIN_COMMIT = "e33b4a62a686330f68b043e1c75ff70deeb8db71";
const TUTORIAL_TEX_PATH = "docs/SSPROVE_SECURITY_REVIEW.tex";
const TUTORIAL_TEX_BLOB = "e376b52e7f95da4ca0ece51b1f9a1734f76f6dad";
const SMUD_PATH = "proof/ssprove/lib/games/smud.v";

function loadPin(key: "libshrincs-tutorial" | "libshrincs" | "libshrincs-full"): RecordFile<PinFrontMatter> {
  const path = `baseline/R4/PIN-R4-${key}.md`;
  const { data } = parseFrontMatter(readFileSync(join(ROOT, path), "utf8"), path);
  return rec(path, data as unknown as PinFrontMatter);
}

const tutorialPin = loadPin("libshrincs-tutorial");
const pins = [tutorialPin, loadPin("libshrincs"), loadPin("libshrincs-full")];

function diagnostics(source: string, refs: PinRef[], pinRecords = pins) {
  return checkNodePinCitations(source, "R4", refs, buildPinMap(pinRecords.map((p) => p.data)));
}

const rules = (source: string, refs: PinRef[], pinRecords = pins) =>
  diagnostics(source, refs, pinRecords).map((i) => `${i.level}:${i.rule}`);

describe("tutorial SM-UD listing pin citation diagnostics (#56667)", () => {
  it("loads the real R4 tutorial pin at the expected repo/branch/commit with the guide registered", () => {
    const pin = tutorialPin.data;
    expect(pin.id).toBe("PIN-R4-libshrincs-tutorial");
    expect(pin.key).toBe("libshrincs-tutorial");
    expect(pin.repo).toBe(LIB_REPO);
    expect(pin.branch).toBe("tutorial");
    expect(pin.commit).toBe(TUTORIAL_COMMIT);
    expect(pin.paths?.[TUTORIAL_TEX_PATH]).toBe(TUTORIAL_TEX_BLOB);
  });

  it("keeps the registered TeX listing citation from GRV-038640 accepted as the control", () => {
    expect(rules("graveyard/GRV-038640.md", [
      {
        pin: "PIN-R4-libshrincs-tutorial",
        path: TUTORIAL_TEX_PATH,
        blob: TUTORIAL_TEX_BLOB,
        lines: "866-870",
        symbol: "lst:smud-game (lstinputlisting of proof/ssprove/lib/games/smud.v L54-113)",
        permalink: `https://github.com/${LIB_REPO}/blob/${TUTORIAL_COMMIT}/${TUTORIAL_TEX_PATH}#L866-L870`,
      },
    ])).toEqual([]);
  });

  it("accepts proof/ssprove/lib/games/smud.v on the tutorial pin once its verified tutorial entry is registered", () => {
    expect(rules("graveyard/GRV-038640.md", [
      {
        pin: "PIN-R4-libshrincs-tutorial",
        path: SMUD_PATH,
        lines: "54-113",
      },
    ])).toEqual([]);
  });

  it("does not borrow smud.v from the main or full pins, or from another commit", () => {
    const mainAndFull = diagnostics("graveyard/GRV-038640.md", [
      { pin: "PIN-R4-libshrincs", path: SMUD_PATH },
      { pin: "PIN-R4-libshrincs-full", path: SMUD_PATH },
    ]);
    expect(mainAndFull.map((i) => `${i.level}:${i.rule}`)).toEqual([
      "error:pin.path-unknown",
      "error:pin.path-unknown",
    ]);

    const wrongCommit: RecordFile<PinFrontMatter> = {
      ...tutorialPin,
      data: { ...tutorialPin.data, commit: MAIN_COMMIT },
    };
    const issues = diagnostics("graveyard/GRV-038640.md", [
      { pin: "PIN-R4-libshrincs-tutorial", path: SMUD_PATH },
    ], [wrongCommit, ...pins.slice(1)]);
    expect(issues.map((i) => `${i.level}:${i.rule}`)).toEqual(["error:pin.path-unknown"]);
    expect(issues[0]?.message).toBe(
      "pins[0] (PIN-R4-libshrincs-tutorial): path proof/ssprove/lib/games/smud.v is not listed in PIN-R4-libshrincs-tutorial",
    );
  });
});
