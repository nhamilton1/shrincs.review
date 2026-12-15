import { existsSync, readdirSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { parseFrontMatter } from "./frontmatter.ts";
import { err, type Issue } from "./issues.ts";
import { governancePaths, isAdapterRecord, isContainedPath, nameMatches, parseGovernance, repoPath, safeWalk } from "./loader.ts";
import { nodeKindOf, type RecordKind } from "./schema.ts";
import type {
  CommonFrontMatter,
  DecisionFrontMatter,
  FindingBundle,
  FindingFrontMatter,
  GraveyardFrontMatter,
  LeadFrontMatter,
  PersonFile,
  PinFrontMatter,
  RecordFile,
  RepoContent,
  ReviewFrontMatter,
  TaskFrontMatter,
  WithdrawalFrontMatter,
} from "./model.ts";

const checked = <A>(run: () => A) => Effect.try({ try: run, catch: (cause) => cause as Error });

/** Discovery is sorted; content reads are interruptible. */
export class CheckoutFiles extends Context.Service<
  CheckoutFiles,
  {
    read: (path: string) => Effect.Effect<string, Error>;
    exists: (path: string) => Effect.Effect<boolean>;
    list: (dir: string) => Effect.Effect<string[], Error>;
    walk: (dir: string, pred: (path: string) => boolean, root?: string) => Effect.Effect<string[], Error>;
  }
>()("@checker/CheckoutFiles") {}

/** One filesystem implementation for the checker commands and content importer. */
export const checkoutLayer = Layer.succeed(CheckoutFiles, {
  exists: (path) => Effect.sync(() => existsSync(path)),
  list: (dir) => checked(() => existsSync(dir) ? readdirSync(dir).sort() : []),
  walk: (dir, pred, root) => checked(() => safeWalk(dir, pred, root ?? dir)),
  read: (path) =>
    Effect.tryPromise({
      try: (signal) => readFile(path, { encoding: "utf8", signal }),
      catch: (cause) => cause as Error,
    }),
});

/** Baseline pin records: files under `baseline/` with this name. */
export const PIN_FILE = /^PIN-R\d+-.+\.md$/;

export interface LoadCheckoutOptions {
  issues?: Issue[];
  yieldEvery?: number;
  order?: "import" | "cli";
  /**
   * Called with each record as soon as it is parsed, in load order, before it is stored. The CLI's validate uses it
   * to run per-record checks, drop bodies and compact front matter (streamChecksWhileLoading). An exception fails the load.
   */
  onRecord?: (rec: RecordFile<unknown>, kind: RecordKind | undefined) => void;
}

/** Bound both pending I/O and retained text, even if the caller disables cooperative yields. */
export const loadCheckout = Effect.fn("Checker.loadCheckout")(function* (
  root: string, { issues, yieldEvery = 25, order = "import", onRecord }: LoadCheckoutOptions = {},
) {
  const files = yield* CheckoutFiles;
  const width = Number.isSafeInteger(yieldEvery) && yieldEvery > 0 ? Math.min(yieldEvery, 64) : 64;
  // Replay failures in path order so a later I/O error cannot beat an earlier parse error.
  const readBatch = (paths: string[]) =>
    Effect.forEach(paths, (path) => Effect.result(files.read(path)), { concurrency: 8 });
  function* batch<F>(paths: string[], kindOf: RecordKind | ((path: string) => RecordKind | undefined), strict = false) {
    const out: RecordFile<F>[] = [];
    for (let i = 0; i < paths.length; i += width) {
      const chunk = paths.slice(i, i + width);
      const reads = yield* readBatch(chunk);
      for (const [index, read] of reads.entries()) {
        const path = repoPath(root, chunk[index]!);
        let rec: RecordFile<F>;
        try {
          if (Result.isFailure(read)) throw read.failure;
          const { data, body } = parseFrontMatter(read.success, path);
          rec = { path, data: data as F, body };
        } catch (cause) {
          const error = cause as Error;
          if (strict || !issues) return yield* Effect.fail(error);
          issues.push(err(path, "schema.front-matter", error.message.replace(`${path}: `, "")));
          continue;
        }
        // Outside the try above: a failing hook is a command failure, never a front-matter issue of this file.
        if (onRecord) {
          const kind = typeof kindOf === "function" ? kindOf(path) : kindOf;
          yield* Effect.try({ try: () => onRecord(rec as RecordFile<unknown>, kind), catch: (cause) => cause as Error });
        }
        out.push(rec);
      }
      if (chunk.length === width) yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    }
    return out;
  }
  let rootReal: string | undefined;
  const isSafeDiskPath = (p: string): boolean => {
    if (!existsSync(p)) return true; // allow virtual/fake CheckoutFiles layers in tests
    if (rootReal === undefined) {
      try {
        rootReal = realpathSync(root);
      } catch {
        rootReal = "";
      }
    }
    return isContainedPath(p, rootReal);
  };
  function* records<F>(dir: string, re: RegExp, kindOf: RecordKind | ((path: string) => RecordKind | undefined)) {
    return yield* batch<F>(yield* files.walk(join(root, dir), nameMatches(re), root), kindOf);
  }
  function* findings() {
    const base = join(root, "findings");
    if (!isSafeDiskPath(base)) return [];
    const out: FindingBundle[] = [];
    for (const name of yield* files.list(base)) {
      if (!/^FND-\d{6,}$/.test(name)) continue;
      const dir = join(base, name);
      if (!isSafeDiskPath(dir)) continue;
      const path = join(dir, "finding.md");
      if (!isSafeDiskPath(path) || !(yield* files.exists(path))) continue;
      const [finding] = yield* batch<FindingFrontMatter>([path], "finding");
      if (!finding) continue;
      const withdrawal = join(dir, "withdrawal.md");
      const hasWithdrawal = isSafeDiskPath(withdrawal) && (yield* files.exists(withdrawal));
      out.push({
        dir: repoPath(root, dir),
        finding,
        reviews: yield* records<ReviewFrontMatter>(join("findings", name, "reviews"), /^REV-\d+\.md$/, "review"),
        decisions: yield* records<DecisionFrontMatter>(join("findings", name, "decisions"), /^DEC-\d+\.md$/, "decision"),
        withdrawal: hasWithdrawal ? (yield* batch<WithdrawalFrontMatter>([withdrawal], "withdrawal"))[0] : undefined,
        evidence: (yield* files.walk(join(dir, "evidence"), () => true, root)).map((p) => repoPath(root, p)),
      });
    }
    return out;
  }
  function* governance() {
    const paths = governancePaths(root);
    const present: string[] = [];
    for (const path of Object.values(paths)) {
      if (isSafeDiskPath(path) && (yield* files.exists(path))) present.push(path);
    }
    const reads = yield* readBatch(present);
    const byPath = new Map(present.map((path, i) => [path, reads[i]!]));
    return yield* checked(() => parseGovernance(paths, (path) => {
      const read = byPath.get(path);
      return read && Result.getOrThrow(read);
    }, issues));
  }
  const current = join(root, "baseline", "CURRENT");
  const baselineCurrent = isSafeDiskPath(current) && (yield* files.exists(current)) ? (yield* files.read(current)).trim() : "R0";
  // The importer historically checks strict adapters first. CLI errors follow loadRepo's graph-first order.
  function* readAdapters() {
    return yield* batch<CommonFrontMatter>(yield* files.walk(join(root, "crosstest/adapters"), isAdapterRecord, root), nodeKindOf, true);
  }
  const adapters = order === "import" ? yield* readAdapters() : undefined;
  const nodes = [
    ...(yield* records<CommonFrontMatter>("graph", /^(CON|SPC|COD|IMP|QST)-.+\.md$/, nodeKindOf)),
    ...(yield* records<CommonFrontMatter>("web/digests", /^DIG-.+\.md$/, nodeKindOf)),
    ...(yield* records<CommonFrontMatter>("web/topics", /^TOP-.+\.md$/, nodeKindOf)),
    ...(yield* records<CommonFrontMatter>("explainer/modules", /^EXP-.+\.md$/, nodeKindOf)),
    ...(yield* records<CommonFrontMatter>("proofs/registry", /^PRF-.+\.md$/, nodeKindOf)),
    ...(yield* records<CommonFrontMatter>("crosstest/vectors", /^TVS-.+\.md$/, nodeKindOf)),
    ...(adapters ?? (yield* readAdapters())),
  ];
  return {
    root,
    baselineCurrent,
    pins: yield* records<PinFrontMatter>("baseline", PIN_FILE, "baseline-pin"),
    tasks: yield* records<TaskFrontMatter>("tasks", /^TASK-\d+\.md$/, "task"),
    findings: yield* findings(),
    reviews: yield* records<ReviewFrontMatter>("reviews", /^REV-\d+\.md$/, "review"),
    decisions: yield* records<DecisionFrontMatter>("decisions", /^DEC-\d+\.md$/, "decision"),
    leads: yield* records<LeadFrontMatter>("leads", /^LEAD-\d+\.md$/, "lead"),
    graveyard: yield* records<GraveyardFrontMatter>("graveyard", /^GRV-\d+\.md$/, "graveyard"),
    nodes,
    coverage: yield* records<Record<string, unknown>>("findings/coverage", /^COV-.+\.md$/, "coverage"),
    people: yield* records<PersonFile>("people", /^u\d+\.md$/, "person"),
    governance: yield* governance(),
  } satisfies RepoContent;
});

/**
 * The front matter of the pin records alone, the same list `loadCheckout(...).pins` holds: same files, same order,
 * malformed ones skipped (loadCheckout reports those). The quote lint needs the pins before the other records load.
 */
export const loadPinData = Effect.fn("Checker.loadPinData")(function* (root: string) {
  const files = yield* CheckoutFiles;
  const out: PinFrontMatter[] = [];
  for (const abs of yield* files.walk(join(root, "baseline"), nameMatches(PIN_FILE), root)) {
    const read = yield* Effect.result(files.read(abs));
    if (Result.isFailure(read)) continue;
    try {
      out.push(parseFrontMatter(read.success, repoPath(root, abs)).data as unknown as PinFrontMatter);
    } catch {
      // reported by loadCheckout
    }
  }
  return out;
});

/** Promise boundary for loadRepoAsync; callers rely on the original FrontMatterError and filesystem errors. */
export function runRepoLoad(root: string, issues?: Issue[], yieldEvery?: number): Promise<RepoContent> {
  return Effect.runPromise(loadCheckout(root, { issues, yieldEvery }).pipe(Effect.provide(checkoutLayer)));
}
