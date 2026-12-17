// Coverage for issue #56667: every Rocq file quoted by the tutorial's 11 lstinputlisting ranges
// is reachable under PIN-R4-libshrincs-tutorial. The nine paths, line ranges and blobs come
// from local records GRV-032682 and COV-LSE-043430 and were checked against the full tutorial
// Git tree artifact (commit 0c572e747430af5a4fa7ddd7d3089fdffeb59d7d).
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

interface Listing {
  path: string;
  blob: string;
  ranges: string[];
}

const LISTINGS: Listing[] = [
  { path: "proof/ssprove/lib/sig/kots.v", blob: "a9a3ed0c7a73517d9d7f1c71b391244062977955", ranges: ["35-45", "88-119"] },
  { path: "proof/ssprove/wots/theorem.v", blob: "c84002837158b2feee7b0fe0c690f3a62a9b228b", ranges: ["286-302"] },
  { path: "proof/ssprove/lib/games/thf.v", blob: "d5107441abc7dee7a8ee5161ffcd92f2b20a179f", ranges: ["69-99"] },
  { path: "proof/ssprove/wots/games.v", blob: "a99ab09deca10daa2cbae52399d50cb061fca2d5", ranges: ["145-160", "186-192"] },
  { path: "proof/ssprove/lib/games/prf.v", blob: "f36fbb2288bffc73dff50e96a668f5e8b29f68f2", ranges: ["48-77"] },
  { path: "proof/ssprove/lib/games/smud.v", blob: "842f23d4d807a96c4f24bd6e2953465a367b57ce", ranges: ["54-113"] },
  { path: "proof/ssprove/lib/games/smtcr.v", blob: "3c62bb341ce5bd1466370ecd1d0d785f00341e01", ranges: ["51-124"] },
  { path: "proof/ssprove/lib/games/stcrp.v", blob: "96c566304c9393dbb33728eb0cbd54061e92abbf", ranges: ["71-158"] },
  { path: "proof/ssprove/lib/games/smpre.v", blob: "d2223cd0774bc6cc96b76a61b5bbae85ee009d2c", ranges: ["53-127"] },
];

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

describe("tutorial Rocq listing pin citations (#56667)", () => {
  it("loads the real R4 tutorial pin and keeps the guide citation as a control", () => {
    const pin = tutorialPin.data;
    expect(pin.id).toBe("PIN-R4-libshrincs-tutorial");
    expect(pin.key).toBe("libshrincs-tutorial");
    expect(pin.repo).toBe(LIB_REPO);
    expect(pin.branch).toBe("tutorial");
    expect(pin.commit).toBe(TUTORIAL_COMMIT);
    expect(pin.paths?.[TUTORIAL_TEX_PATH]).toBe(TUTORIAL_TEX_BLOB);
    expect(rules("graveyard/GRV-038640.md", [
      {
        pin: "PIN-R4-libshrincs-tutorial",
        path: TUTORIAL_TEX_PATH,
        blob: TUTORIAL_TEX_BLOB,
        lines: "866-870",
        permalink: `https://github.com/${LIB_REPO}/blob/${TUTORIAL_COMMIT}/${TUTORIAL_TEX_PATH}#L866-L870`,
      },
    ])).toEqual([]);
  });

  it("accepts all nine listing paths, 11 ranges and verified blobs on the tutorial pin", () => {
    expect(LISTINGS.flatMap((listing) => listing.ranges)).toHaveLength(11);
    const refs: PinRef[] = LISTINGS.flatMap((listing) => [
      { pin: "PIN-R4-libshrincs-tutorial", path: listing.path, blob: listing.blob },
      ...listing.ranges.map((lines) => ({ pin: "PIN-R4-libshrincs-tutorial", path: listing.path, lines })),
    ]);
    expect(rules("graveyard/GRV-038640.md", refs)).toEqual([]);
  });

  it("rejects a mismatched blob or permalink for every listing path", () => {
    const badBlob = LISTINGS.map((listing) => ({
      pin: "PIN-R4-libshrincs-tutorial",
      path: listing.path,
      blob: "f".repeat(40),
    }));
    expect(rules("graveyard/GRV-038640.md", badBlob)).toEqual(LISTINGS.map(() => "error:pin.blob-mismatch"));
    expect(rules("graveyard/GRV-038640.md", [{
      pin: "PIN-R4-libshrincs-tutorial",
      path: LISTINGS[0]!.path,
      blob: LISTINGS[0]!.blob,
      permalink: `https://github.com/${LIB_REPO}/blob/${MAIN_COMMIT}/${LISTINGS[0]!.path}`,
    }])).toEqual(["error:pin.permalink-commit"]);
  });

  it("does not borrow any listing path from the main or full pins", () => {
    const refs: PinRef[] = LISTINGS.flatMap((listing) => [
      { pin: "PIN-R4-libshrincs", path: listing.path, blob: listing.blob },
      { pin: "PIN-R4-libshrincs-full", path: listing.path, blob: listing.blob },
    ]);
    expect(rules("graveyard/GRV-038640.md", refs)).toEqual(
      Array.from({ length: LISTINGS.length * 2 }, () => "error:pin.path-unknown"),
    );
  });

  it("matches only the exact tutorial key, repo and commit", () => {
    for (const extra of [
      { commit: MAIN_COMMIT },
      { key: "libshrincs-tutorial-other" },
      { repo: "other/libshrincs" },
    ] satisfies Partial<PinFrontMatter>[]) {
      const variant: RecordFile<PinFrontMatter> = {
        ...tutorialPin,
        data: { ...tutorialPin.data, ...extra },
      };
      const refs: PinRef[] = LISTINGS.map((listing) => ({
        pin: "PIN-R4-libshrincs-tutorial",
        path: listing.path,
        blob: listing.blob,
      }));
      expect(rules("graveyard/GRV-038640.md", refs, [variant, ...pins.slice(1)]))
        .toEqual(LISTINGS.map(() => "error:pin.path-unknown"));
    }
  });

  it("stores exactly one supplementary entry per listing path with its verified blob", () => {
    const entries = JSON.parse(readFileSync(join(ROOT, "checker/src/pin-citations.json"), "utf8")) as Array<{
      key: string;
      repo: string;
      commit: string;
      path: string;
      blob: string;
    }>;
    const tutorialEntries = entries.filter((entry) => entry.key === "libshrincs-tutorial");
    expect(tutorialEntries).toHaveLength(LISTINGS.length);
    for (const entry of tutorialEntries) {
      expect(entry.repo).toBe(LIB_REPO);
      expect(entry.commit).toBe(TUTORIAL_COMMIT);
    }
    const byPath = new Map(tutorialEntries.map((entry) => [entry.path, entry.blob]));
    expect(byPath.size).toBe(LISTINGS.length);
    for (const listing of LISTINGS) expect(byPath.get(listing.path)).toBe(listing.blob);
  });
});
