// Regression fixture for issue #54799: tested citation examples for a whole-tree pin whose
// `paths` map is empty (`PIN-R4-impl-gsr`, `paths: {}`). A path-only citation is the documented
// whole-tree form; adding a blob cannot be verified and is rejected as `pin.path-unknown`.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseFrontMatter } from "../src/frontmatter.ts";
import type { PinFrontMatter, PinRef, RecordFile } from "../src/model.ts";
import { buildPinMap, checkNodePinCitations } from "../src/pins.ts";
import { rec, ROOT } from "./fixtures.ts";

const PIN_KEY = "impl-gsr";
const PIN_ID = "PIN-R4-impl-gsr";
const PIN_PATH = "baseline/R4/PIN-R4-impl-gsr.md";
const REPO = "bitcoin-gsr/shrincs-gsr";
const COMMIT = "83ec6cc7f2028736796c44b8cb67019930792ebb";
// Blob recorded in the pin's own BIP-window evidence for gsr/verifiers.py (not in `paths`).
const GSR_VERIFIERS_BLOB = "e2cda66904afe1dc650c098113c07684585d6d2b";

function loadPin(): RecordFile<PinFrontMatter> {
  const parsed = parseFrontMatter(readFileSync(join(ROOT, PIN_PATH), "utf8"), PIN_PATH);
  return rec(PIN_PATH, parsed.data as unknown as PinFrontMatter);
}

const pin = loadPin();
const pinMap = buildPinMap([pin.data]);
const check = (refs: PinRef[]) =>
  checkNodePinCitations("graveyard/GRV-999999.md", "R4", refs, pinMap)
    .map((i) => `${i.level}:${i.rule}`);

describe("whole-tree citation examples for PIN-R4-impl-gsr with an empty paths map (issue #54799)", () => {
  it("loads the real R4 pin with an empty paths map and no supplementary entries", () => {
    expect(pin.data.id).toBe(PIN_ID);
    expect(pin.data.key).toBe(PIN_KEY);
    expect(pin.data.repo).toBe(REPO);
    expect(pin.data.commit).toBe(COMMIT);
    expect(pin.data.paths).toEqual({});
    const indexed = pinMap.get(PIN_ID);
    expect(indexed?.hasPaths).toBe(false);
  });

  it("accepts the documented path-only whole-tree citation example", () => {
    const pathOnlyExample: PinRef = {
      pin: PIN_ID,
      path: "gsr/verifiers.py",
      lines: "226-296",
      symbol: "WOTS_TW_DIGITS, stateless_macros, stage4",
      permalink: `https://github.com/${REPO}/blob/${COMMIT}/gsr/verifiers.py#L226-L296`,
    };
    expect(check([pathOnlyExample])).toEqual([]);
    expect(check([
      { pin: PIN_ID, path: "." },
      { pin: PIN_ID, path: "impl/shrincs.py", lines: "242-345" },
    ])).toEqual([]);
  });

  it("rejects a path-plus-blob citation because an empty paths map verifies no blob", () => {
    const issues = checkNodePinCitations("graveyard/GRV-999999.md", "R4", [
      {
        pin: PIN_ID,
        path: "gsr/verifiers.py",
        blob: GSR_VERIFIERS_BLOB,
        lines: "226-296",
        permalink: `https://github.com/${REPO}/blob/${COMMIT}/gsr/verifiers.py#L226-L296`,
      },
    ], pinMap);
    expect(issues.map((i) => `${i.level}:${i.rule}`)).toEqual(["error:pin.path-unknown"]);
    expect(issues[0]?.message).toContain("PIN-R4-impl-gsr lists no paths, so blob");
    expect(issues[0]?.message).toContain(GSR_VERIFIERS_BLOB);
  });

  it("still checks the commit-pinned permalink on path-only citations", () => {
    expect(check([
      {
        pin: PIN_ID,
        path: "gsr/verifiers.py",
        permalink: `https://github.com/${REPO}/blob/${"f".repeat(40)}/gsr/verifiers.py`,
      },
    ])).toEqual(["error:pin.permalink-commit"]);
  });
});

describe("user-facing whole-tree citation guidance in CONTRIBUTING.md (issue #54799)", () => {
  const marker = "**Whole-tree pins (`paths: {}`).**";
  const contributing = readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8");
  const start = contributing.indexOf(marker);
  const end = contributing.indexOf("\nEvery contributor PR body", start);
  const guidance = start >= 0 && end > start ? contributing.slice(start, end) : "";

  it("explains path-only citations, omitted blobs, tree references and commit-pinned permalinks", () => {
    expect(guidance).not.toBe("");
    expect(guidance).toContain("paths: {}");
    expect(guidance).toContain("baseline/R4/PIN-R4-impl-gsr.md");
    expect(guidance).toContain("whole-tree reference");
    expect(guidance).toContain("leave out `blob`");
    expect(guidance).toContain("pin.path-unknown");
    expect(guidance).toContain('path: "."');
    expect(guidance).toContain("tree/");
    expect(guidance).toContain(PIN_ID);
    expect(guidance).toContain(COMMIT);
    expect(guidance).toContain("pin.permalink-commit");
  });

  it("publishes valid YAML examples that the checker accepts without blob fields", () => {
    const examples = [...guidance.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => parse(m[1]!) as { pins: PinRef[] });
    expect(examples).toHaveLength(2);
    expect(examples[0]!.pins).toHaveLength(1);
    expect(examples[0]!.pins[0]).toMatchObject({ pin: PIN_ID, path: "gsr/verifiers.py", lines: "226-296" });
    expect(examples[0]!.pins[0]).not.toHaveProperty("blob");
    expect(examples[1]!.pins).toEqual([
      {
        pin: PIN_ID,
        path: ".",
        permalink: `https://github.com/${REPO}/tree/${COMMIT}/`,
      },
    ]);
    for (const example of examples) expect(check(example.pins)).toEqual([]);
  });
});
