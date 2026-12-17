// Regression fixture for issue #41279: PIN-R4-bip-vectors records three Git blob IDs and
// two SHA-256 fingerprints of generated CSV outputs (ADR 3005). README guidance must state
// which values are blobs and which are outputs, using the real pin at its exact commit.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFrontMatter } from "../src/frontmatter.ts";
import type { PinFrontMatter, PinRef, RecordFile } from "../src/model.ts";
import { buildPinMap, checkNodePinCitations } from "../src/pins.ts";
import { rec, ROOT } from "./fixtures.ts";

const PIN_PATH = "baseline/R4/PIN-R4-bip-vectors.md";
const PIN_ID = "PIN-R4-bip-vectors";
const REPO = "SHRINCS/shrincs-bip";
const COMMIT = "aba7b302fbd97059a52f06c3feb2acde9d3f56e0";
const BLOBS = {
  "tools/gen_test_vectors.py": "2dfbbec79496aa958a73889410961f10d1c263a5",
  "vectors/keygen.csv.fp": "b60cb27aa990692acf250ded00cc9eac8ac2995c",
  "vectors/signatures_valid.csv.fp": "c1401ce51e4cd6f9beed1f08954dfecf9602a181",
};
const FINGERPRINTS = {
  "vectors/keygen.csv": "bb95274a3fdcca72c7743fe0f4336827e62bab92f8a048320edacfc0548f672a",
  "vectors/signatures_valid.csv": "d63891b6bbc7076b8e7b2b7e8c8e6a8ed346d45f1b2f77c2d37f49a9e21c364a",
};

function loadPin(): RecordFile<PinFrontMatter> {
  const parsed = parseFrontMatter(readFileSync(join(ROOT, PIN_PATH), "utf8"), PIN_PATH);
  return rec(PIN_PATH, parsed.data as unknown as PinFrontMatter);
}

const pin = loadPin();
const pinMap = buildPinMap([pin.data]);
const check = (refs: PinRef[]) =>
  checkNodePinCitations("graveyard/GRV-999999.md", "R4", refs, pinMap)
    .map((i) => `${i.level}:${i.rule}`);

describe("PIN-R4-bip-vectors: Git blobs versus output CSV fingerprints (issue #41279)", () => {
  it("loads the real R4 pin and separates its 40-hex blob IDs from 64-hex output fingerprints", () => {
    expect(pin.data.id).toBe(PIN_ID);
    expect(pin.data.repo).toBe(REPO);
    expect(pin.data.commit).toBe(COMMIT);
    expect(pin.data.paths).toEqual({ ...BLOBS, ...FINGERPRINTS });
    for (const value of Object.values(BLOBS)) expect(value).toMatch(/^[0-9a-f]{40}$/);
    for (const value of Object.values(FINGERPRINTS)) expect(value).toMatch(/^[0-9a-f]{64}$/);
  });

  it("documents the exact pin example and semantics in README", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const marker = "**Git blob IDs and output fingerprints.**";
    const start = readme.indexOf(marker);
    const end = readme.indexOf("\n### Optional MCP servers", start);
    const guidance = start >= 0 && end > start ? readme.slice(start, end) : "";
    expect(guidance).not.toBe("");
    expect(guidance).toContain("docs/adr/3005-pin-file-conventions.md");
    expect(guidance).toContain(PIN_PATH);
    expect(guidance).toContain(REPO);
    expect(guidance).toContain(COMMIT);
    expect(guidance).toContain("not all Git blobs");
    expect(guidance).toContain("SHA-256 fingerprint of generated output");
    expect(guidance).toContain("tools/gen_test_vectors.py");
    expect(guidance).toContain("committed `.fp` files");
    expect(guidance).toContain("not in the upstream tree");
    expect(guidance).toContain("no such blob exists at the pinned commit");
    expect(guidance).toContain("checker/src/pins.ts");
    expect(guidance).toContain("sha256sum vectors/keygen.csv");
    expect(guidance).toContain("sha256sum vectors/signatures_valid.csv");
    for (const [path, value] of [...Object.entries(BLOBS), ...Object.entries(FINGERPRINTS)]) {
      expect(guidance).toContain(`\`${path}\``);
      expect(guidance).toContain(`\`${value}\``);
    }
    for (const path of Object.keys(FINGERPRINTS)) {
      expect(guidance).not.toContain(`blob/${COMMIT}/${path}`);
    }
  });

  it("keeps the real pin citations aligned with ADR 3005", () => {
    expect(check([
      {
        pin: PIN_ID,
        path: "tools/gen_test_vectors.py",
        blob: BLOBS["tools/gen_test_vectors.py"],
        permalink: `https://github.com/${REPO}/blob/${COMMIT}/tools/gen_test_vectors.py`,
      },
      {
        pin: PIN_ID,
        path: "vectors/keygen.csv.fp",
        blob: BLOBS["vectors/keygen.csv.fp"],
        permalink: `https://github.com/${REPO}/blob/${COMMIT}/vectors/keygen.csv.fp`,
      },
    ])).toEqual([]);
    // The pin records the CSV's output SHA-256 in `paths`; the checker compares a citation's
    // `blob` field against that string even though it is not a Git blob.
    expect(check([
      { pin: PIN_ID, path: "vectors/keygen.csv", blob: FINGERPRINTS["vectors/keygen.csv"] },
    ])).toEqual([]);
    expect(check([
      { pin: PIN_ID, path: "vectors/keygen.csv", blob: BLOBS["tools/gen_test_vectors.py"] },
    ])).toEqual(["error:pin.blob-mismatch"]);
  });
});
