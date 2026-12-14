import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, expect, it } from "vitest";
import { FrontMatterError } from "../src/frontmatter.ts";
import type { Issue } from "../src/issues.ts";
import { loadRepo, loadRepoAsync } from "../src/loader.ts";
import { CheckoutFiles, checkoutLayer, loadCheckout } from "../src/repo-load.ts";

const roots: string[] = [];
function checkout(paths: string[]) {
  const root = mkdtempSync(join(tmpdir(), "checkout-"));
  roots.push(root);
  for (const path of paths) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), `---\nid: ${path}\n---\nbody`);
  }
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("matches sync order, missing data and skipped malformed bundles with independent issue lists", async () => {
  const root = checkout([
    "tasks/TASK-2.md",
    "tasks/TASK-1.md",
    "graph/spec/SPC-root.md",
    "crosstest/adapters/ADP-a/ADP-a.md",
    "findings/FND-000001/finding.md",
    "findings/FND-000001/reviews/REV-1.md",
    "findings/FND-000001/evidence/a",
    "findings/FND-000002/finding.md",
    "findings/FND-000002/reviews/REV-2.md",
    "governance/badges.yaml",
  ]);
  for (const path of ["tasks/TASK-2.md", "findings/FND-000002/finding.md", "findings/FND-000002/reviews/REV-2.md", "governance/badges.yaml"]) {
    writeFileSync(join(root, path), "[");
  }
  const issues: Issue[] = [];
  const expected: Issue[] = [];
  const [repo, empty] = await Promise.all([loadRepoAsync(root, issues, 1), loadRepoAsync(checkout([]))]);
  expect(empty.baselineCurrent).toBe("R0");
  expect(repo).toStrictEqual(loadRepo(root, expected));
  expect(issues).toEqual(expected);
  expect(issues).toHaveLength(3);
  await expect(loadRepoAsync(root)).rejects.toBeInstanceOf(FrontMatterError);
  writeFileSync(join(root, "crosstest/adapters/ADP-a/ADP-a.md"), "bad");
  writeFileSync(join(root, "graph/spec/SPC-root.md"), "bad");
  await expect(loadRepoAsync(root)).rejects.toThrow("ADP-a.md: missing front matter");
  await expect(loadRepoAsync(root, [])).rejects.toThrow("ADP-a.md: missing front matter");
  await expect(Effect.runPromise(loadCheckout(root, { order: "cli" }).pipe(Effect.provide(checkoutLayer))))
    .rejects.toThrow("SPC-root.md: missing front matter");
});

it("reports governance parse and read errors in roster order and keeps later entries", async () => {
  const root = checkout(["governance/maintainers.yaml", "governance/badges.yaml", "governance/org-admins.yaml"]);
  const failure = new Error("badges unavailable");
  const load = (issues?: Issue[]) => Effect.runPromise(loadCheckout(root, { issues }).pipe(
    Effect.updateService(CheckoutFiles, (files) => ({
      ...files,
      read: (path) => {
        if (path.endsWith("badges.yaml")) return Effect.fail(failure);
        if (path.endsWith("maintainers.yaml")) return Effect.as(Effect.yieldNow, "maintainers: []\nmaintainers: []");
        return Effect.succeed("org_admins: [{id: 42}]");
      },
    })),
    Effect.provide(checkoutLayer),
  ));
  await expect(load()).rejects.toThrow(/unique/);
  const issues: Issue[] = [];
  const { governance } = await load(issues);
  expect(issues.map(({ path, rule }) => [path, rule])).toEqual([
    [join(root, "governance/maintainers.yaml"), "schema.yaml"],
    [join(root, "governance/badges.yaml"), "schema.yaml"],
  ]);
  expect(issues[1]?.message).toBe(failure.message);
  expect(governance).toMatchObject({ maintainers: [], badges: [], org_admins: [{ id: 42 }] });
  rmSync(join(root, "governance/maintainers.yaml"));
  await expect(load()).rejects.toBe(failure);
});

it("returns directory discovery errors through the typed failure channel", async () => {
  const root = checkout(["tasks"]);
  const result = await Effect.runPromise(loadCheckout(root, { issues: [] }).pipe(Effect.provide(checkoutLayer), Effect.result));
  expect(result).toMatchObject({ _tag: "Failure", failure: { code: "ENOTDIR" } });
});

it("lets the event loop run between full batches even when reads complete synchronously", async () => {
  const root = checkout(["tasks/TASK-1.md", "tasks/TASK-2.md"]);
  let yielded = false;
  const repo = await Effect.runPromise(loadCheckout(root, { yieldEvery: 1 }).pipe(
    Effect.updateService(CheckoutFiles, (files) => ({
      ...files,
      read: (path) => Effect.sync(() => {
        if (path.endsWith("TASK-1.md")) setImmediate(() => { yielded = true; });
        return `---\nyielded: ${yielded}\n---\nbody`;
      }),
    })),
    Effect.provide(checkoutLayer),
  ));
  expect(repo.tasks.map(({ data }) => data)).toEqual([{ yielded: false }, { yielded: true }]);
});

it("bounds concurrent reads and reports the first file even if a later read fails first", async () => {
  const root = checkout(Array.from({ length: 24 }, (_, i) => `tasks/TASK-${i}.md`));
  let active = 0;
  let peak = 0;
  const load = loadCheckout(root).pipe(
    Effect.updateService(CheckoutFiles, (files) => ({
      ...files,
      read: (path) =>
        Effect.gen(function* () {
          peak = Math.max(peak, ++active);
          yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
          if (path.endsWith("TASK-0.md")) yield* Effect.yieldNow;
          active--;
          return yield* Effect.fail(new Error(path));
        }),
    })),
    Effect.provide(checkoutLayer),
  );
  await expect(Effect.runPromise(load)).rejects.toThrow("TASK-0.md");
  expect(peak).toBe(8);
});
