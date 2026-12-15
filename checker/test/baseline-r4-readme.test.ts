import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT } from "./fixtures.ts";

describe("baseline/R4/README.md pin references (issue #32300)", () => {
  it("every pin key referenced in baseline/R4/README.md resolves to an existing PIN-R4-<key>.md file", () => {
    const r4Dir = join(ROOT, "baseline", "R4");
    const text = readFileSync(join(r4Dir, "README.md"), "utf8");
    const keys = new Set<string>();

    // Explicit `PIN-R4-<key>` mentions anywhere in the README.
    for (const m of text.matchAll(/`PIN-R4-([a-zA-Z0-9-]+)`/g)) {
      if (m[1]) keys.add(m[1]);
    }

    // Backticked pin keys in the `## Primary cross-review lanes at R4` table's `Pins` column.
    const lanesSection = text.split(/^## Primary cross-review lanes at R4\s*$/m)[1]?.split(/^## /m)[0] ?? "";
    expect(lanesSection.length).toBeGreaterThan(0);
    for (const line of lanesSection.split("\n")) {
      if (!line.startsWith("|")) continue;
      const cells = line.split("|").map((c) => c.trim());
      // Row shape: | Lane | Pins | Priority | What cross-review covers at R4 |
      const pinsCell = cells[2] ?? "";
      if (!pinsCell || pinsCell === "Pins" || /^-+$/.test(pinsCell)) continue;
      for (const m of pinsCell.matchAll(/`([a-zA-Z0-9-]+)`/g)) {
        if (m[1]) keys.add(m[1]);
      }
    }

    expect(keys.size).toBeGreaterThan(0);
    expect(keys.has("bip-src")).toBe(true);
    expect(keys.has("bip-pr")).toBe(false);

    const missing = [...keys].filter((key) => !existsSync(join(r4Dir, `PIN-R4-${key}.md`)));
    expect(missing).toEqual([]);
  });
});
