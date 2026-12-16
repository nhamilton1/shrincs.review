// Issue 50990: /leaderboards/ ranking tables keep their column names visible while long lists scroll.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const boardCss = readFileSync(join(__dirname, "../src/styles/pages-board.css"), "utf8");
const globalCss = readFileSync(join(__dirname, "../src/styles/global.css"), "utf8");
const leaderboard = readFileSync(join(__dirname, "../src/components/Leaderboard.astro"), "utf8");
const rising = readFileSync(join(__dirname, "../src/components/RisingBoard.astro"), "utf8");

const rule = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = boardCss.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!m) throw new Error(`missing CSS rule: ${selector}`);
  return Object.fromEntries(m[1]!.split(";").map((line) => line.trim()).filter(Boolean).map((line) => {
    const i = line.indexOf(":");
    return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
  }));
};

describe("sticky leaderboard headings", () => {
  it("pins the table header cells with an opaque panel background, a rule and a z-index below the site header", () => {
    const th = rule(".lb-table thead th");
    expect(th.position).toBe("sticky");
    expect(th.top).toBe("0");
    expect(th.background).toBe("var(--color-panel)");
    expect(th["border-bottom"]).toContain("1px solid");
    const z = Number(th["z-index"]);
    expect(z).toBeGreaterThan(0);
    const siteHeaderZ = Number(globalCss.match(/\.site-header\s*\{[^}]*z-index:\s*(\d+)/)?.[1]);
    expect(z).toBeLessThan(siteHeaderZ);
  });

  it("gives the scroll wrapper a bounded vertical scrollport so sticky can stick despite horizontal overflow", () => {
    const wrap = rule(".table-scroll.lb-scroll");
    expect(wrap["overflow-y"]).toBe("auto");
    expect(wrap["max-height"]).toMatch(/min\(|vh/);
    expect(globalCss).toContain(".table-scroll { position: relative; max-width: 100%; overflow-x: auto;");
    expect(leaderboard.match(/table-scroll lb-scroll/g)?.length).toBeGreaterThanOrEqual(2);
    expect(rising).toContain("table-scroll lb-scroll");
  });
});
