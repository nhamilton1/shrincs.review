/**
 * Stage 2: Zero-secret sandboxed patch synthesis, real test execution, ADR 0048 mechanical checking,
 * and 3-way combined compatibility verification across proposal branches.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createMirrorLinkTargetExists } from "../../../checker/src/mirror-docs.ts";
import { checkPatchCandidate, type PatchCheckLimits } from "./checker.ts";
import { preparePublishedBody } from "./publish-links.ts";
import { extractJsonBlock } from "./triage.ts";
import type {
  ChangeNote,
  CombinedCompatibilityResult,
  EnrichedMirrorFinding,
  FileEdit,
  LlmCompleteFn,
  PatchSynthesisOutput,
  ProposalPlan,
  VerifiedProposal,
} from "./types.ts";

const FORBIDDEN_PREFIXES = [".github/workflows/", ".github/actions/", ".git/", ".gitlab-ci.yml", ".circleci/"];

function assertSafeRelativePath(rel: string): string {
  const norm = rel.trim().replace(/^\.?\//, "");
  if (!norm || norm.startsWith("/") || norm.includes("..") || norm.includes("\0")) {
    throw new Error(`Unsafe file path: "${rel}"`);
  }
  const lower = norm.toLowerCase();
  for (const pre of FORBIDDEN_PREFIXES) {
    if (lower === pre || lower.startsWith(pre)) {
      throw new Error(`Forbidden file path: "${norm}"`);
    }
  }
  return norm;
}

/** Apply structured search-and-replace or new-file edits cleanly inside a contained sandbox directory. */
export function applyFileEdits(sandboxDir: string, edits: readonly FileEdit[]): { ok: true; touched: string[] } | { ok: false; error: string } {
  const root = resolve(sandboxDir);
  const touched: string[] = [];

  for (const edit of edits) {
    let rel: string;
    try {
      rel = assertSafeRelativePath(edit.path);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const abs = resolve(root, rel);
    if (!abs.startsWith(root + sep)) {
      return { ok: false, error: `Path escapes sandbox root: ${rel}` };
    }

    if (typeof edit.createContent === "string") {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, edit.createContent, "utf8");
      touched.push(rel);
      continue;
    }

    if (!existsSync(abs)) {
      return { ok: false, error: `Target file does not exist: ${rel}` };
    }
    if (typeof edit.target !== "string" || edit.target.length === 0 || typeof edit.replacement !== "string") {
      return { ok: false, error: `Edit for ${rel} must provide non-empty target and replacement (or createContent)` };
    }

    const original = readFileSync(abs, "utf8");
    const firstIdx = original.indexOf(edit.target);
    if (firstIdx < 0) {
      return { ok: false, error: `Target snippet not found in ${rel}: ${JSON.stringify(edit.target.slice(0, 120))}` };
    }
    if (original.indexOf(edit.target, firstIdx + 1) >= 0) {
      return { ok: false, error: `Target snippet matched multiple times in ${rel}; include more surrounding context` };
    }

    const updated = original.slice(0, firstIdx) + edit.replacement + original.slice(firstIdx + edit.target.length);
    writeFileSync(abs, updated, "utf8");
    touched.push(rel);
  }

  return { ok: true, touched: [...new Set(touched)] };
}

const DOCS_EXT_RE = /\.(?:md|markdown|txt|rst|adoc)$/i;
const CODE_EXT_RE = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|rs|py|sh|bash|ts|tsx|js|mjs|cjs|v|ml|mli|cmake|toml|json|yaml|yml|kat|csv|lock|nix)$/i;

/** Return true iff every touched path is strictly documentation (never executable code, tests, headers, or build files). */
export function isDocsOnlyDiff(files: readonly string[]): boolean {
  if (files.length === 0) return false;
  return files.every((raw) => {
    const norm = raw.trim().replace(/^\.?\//, "");
    if (!norm) return false;
    const base = norm.split("/").pop() ?? norm;
    if (DOCS_EXT_RE.test(base)) return true;
    if (/^(?:README|CHANGELOG|LICENSE|COPYING|SECURITY|CONTRIBUTING)$/i.test(base)) return true;
    if (/^(?:doc|docs)\//i.test(norm) && !CODE_EXT_RE.test(base)) return true;
    return false;
  });
}

/** Build a zero-secret environment for executing untrusted repository test commands. */
export function buildZeroSecretSandboxEnv(opts?: { cacheDir?: string }): Record<string, string> {
  const cargoHome = process.env.CARGO_HOME ?? (process.env.HOME ? join(process.env.HOME, ".cargo") : undefined);
  const rustupHome = process.env.RUSTUP_HOME ?? (process.env.HOME ? join(process.env.HOME, ".rustup") : undefined);
  const basePath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const cargoBin = cargoHome ? join(cargoHome, "bin") : null;
  const pathVal = cargoBin && !basePath.split(":").includes(cargoBin) ? `${cargoBin}:${basePath}` : basePath;

  const env: Record<string, string> = {
    PATH: pathVal,
    HOME: process.env.HOME ?? "/tmp",
    TMPDIR: "/tmp",
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
  };
  if (cargoHome && existsSync(cargoHome)) env.CARGO_HOME = cargoHome;
  if (rustupHome && existsSync(rustupHome)) env.RUSTUP_HOME = rustupHome;

  if (opts?.cacheDir) {
    const rootCache = resolve(opts.cacheDir);
    const cargoTarget = join(rootCache, "cargo-target");
    const ccacheDir = join(rootCache, "ccache");
    mkdirSync(cargoTarget, { recursive: true });
    mkdirSync(ccacheDir, { recursive: true });
    env.SHRINCS_MIRROR_CACHE_DIR = rootCache;
    env.CARGO_TARGET_DIR = cargoTarget;
    env.CCACHE_DIR = ccacheDir;
    env.CCACHE_BASEDIR = "/tmp";
    env.CCACHE_NOHASHDIR = "1";
    env.CCACHE_SLOPPINESS = "time_macros,include_file_mtime,include_file_ctime";
  }
  return env;
}

/** Run the repository's configured test command inside the sandbox with ZERO AWS/GitHub secrets. */
export function runSandboxTestCommand(
  sandboxDir: string,
  testCommand: string,
  timeoutMs = 180_000,
  cacheDir?: string,
): { passed: boolean; exitCode: number; output: string } {
  const res = spawnSync("bash", ["-lc", testCommand], {
    cwd: sandboxDir,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    env: buildZeroSecretSandboxEnv({ cacheDir }),
  });
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
  const tail = combined.length > 3000 ? combined.slice(-3000) : combined;
  return {
    passed: res.status === 0,
    exitCode: res.status ?? 1,
    output: tail,
  };
}

/**
 * Systemic preflight gate: verify the mirror's `test_command` compiles and passes on the unmodified pinned `main`
 * commit inside a disposable zero-secret sandbox before attempting patch synthesis.
 */
export function verifyBaselineTestCommand(opts: {
  mirrorCloneDir: string;
  testCommand: string;
  cacheDir?: string;
  timeoutMs?: number;
}): { passed: boolean; exitCode: number; output: string; durationMs: number } {
  const started = Date.now();
  const sandboxDir = mkdtempSync(join(tmpdir(), "shrincs-preflight-"));
  try {
    const cloneRes = spawnSync("git", ["clone", "--quiet", "--no-hardlinks", opts.mirrorCloneDir, sandboxDir], {
      encoding: "utf8",
      env: buildZeroSecretSandboxEnv(),
    });
    if (cloneRes.status !== 0) {
      return {
        passed: false,
        exitCode: cloneRes.status ?? 1,
        output: `preflight clone failed: ${(cloneRes.stderr || "").slice(0, 400)}`,
        durationMs: Date.now() - started,
      };
    }
    const run = runSandboxTestCommand(sandboxDir, opts.testCommand, opts.timeoutMs ?? 300_000, opts.cacheDir);
    return { ...run, durationMs: Date.now() - started };
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

function listGitFiles(sandboxDir: string, gitArgs: readonly string[]): string[] | null {
  const res = spawnSync("git", [...gitArgs], {
    cwd: sandboxDir,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    env: buildZeroSecretSandboxEnv(),
  });
  if (res.status !== 0) return null;
  return (res.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function readRelevantFiles(sandboxDir: string, targetFiles: readonly string[], maxBytesTotal = 80_000): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  let total = 0;
  for (const rel of targetFiles) {
    try {
      const safe = assertSafeRelativePath(rel);
      const abs = join(sandboxDir, safe);
      if (!existsSync(abs)) continue;
      let content = readFileSync(abs, "utf8");
      if (content.length > 30_000) {
        content = content.slice(0, 30_000) + "\n... [truncated]";
      }
      if (total + content.length > maxBytesTotal) break;
      total += content.length;
      out.push({ path: safe, content });
    } catch {
      // skip invalid paths
    }
  }
  return out;
}

const PATCH_SYSTEM_PROMPT = `You are a careful, senior open-source engineer writing a minimal, surgical, test-verified Pull Request against a pinned repository commit.
STRICT RULES:
- Make ONLY the smallest, cleanest change needed to address the cited findings (never refactor unrelated code).
- Keep edits under 400 changed lines and <= 8 files.
- Never touch .github/workflows/, .git/, or any CI config.
- Add or update unit tests whenever you change executable code so the fix is directly proven.
- Write plain, developer-friendly prose with zero internal jargon (no "REQ-*", "centipoints", "shrincs-gate", "work packet", "graveyard") and zero bare @mentions or clickable upstream GitHub URLs.
- Return ONLY valid JSON with exact search-and-replace snippets ("target" must appear verbatim and uniquely in the file) or "createContent" for new test files.`;

function buildPatchPrompt(opts: {
  sourceRepo: string;
  plan: ProposalPlan;
  findings: readonly EnrichedMirrorFinding[];
  files: ReadonlyArray<{ path: string; content: string }>;
  testCommand: string;
  priorFailure?: string;
}): string {
  const findingContext = opts.findings.map((f) => ({
    id: f.findingId,
    severity: f.severity,
    type: f.findingType,
    title: f.title,
    summary: f.summary,
    theIssue: (f.theIssue ?? "").slice(0, 1200),
    whatWouldFixIt: (f.whatWouldFixIt ?? "").slice(0, 800),
    pinnedPaths: f.pinnedPaths,
  }));

  const fileBlocks = opts.files
    .map((f) => `--- FILE: ${f.path} ---\n${f.content}\n--- END FILE: ${f.path} ---`)
    .join("\n\n");

  return [
    `Repository: ${opts.sourceRepo}`,
    `Proposal: proposal/${opts.plan.slug} — ${opts.plan.title}`,
    `Question: ${opts.plan.question}`,
    `Edit plan: ${opts.plan.editPlan ?? opts.plan.summary}`,
    `Test command that MUST pass: ${opts.testCommand}`,
    "",
    "Grouped findings:",
    JSON.stringify(findingContext, null, 2),
    "",
    "Current file contents at pinned commit:",
    fileBlocks || "(No target files preloaded; create a focused test or doc file only if appropriate.)",
    ...(opts.priorFailure
      ? ["", "PREVIOUS ATTEMPT FAILED — fix the exact error below and return corrected JSON:", opts.priorFailure.slice(0, 2000)]
      : []),
    "",
    "Respond ONLY with JSON matching this schema:",
    `{
  "commitTitle": "Short imperative commit headline (<= 72 chars)",
  "commitBody": "2-3 sentences explaining the change and which FND-* IDs it resolves.",
  "edits": [
    {
      "path": "relative/path/to/file",
      "target": "exact verbatim unique snippet from file above",
      "replacement": "exact replacement text"
    }
  ],
  "changeNotes": [
    {
      "file": "relative/path/to/file",
      "reason": "1 concise sentence explaining what changed and why",
      "findingIds": ["FND-000001"]
    }
  ],
  "checksNote": "1-2 sentences describing what the test suite verifies for this change."
}`,
  ].join("\n");
}

function parsePatchSynthesis(raw: unknown): PatchSynthesisOutput {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Partial<PatchSynthesisOutput>;
  if (!Array.isArray(obj.edits) || obj.edits.length === 0) {
    throw new Error("Patch synthesis returned zero edits");
  }
  const changeNotes: ChangeNote[] = Array.isArray(obj.changeNotes)
    ? obj.changeNotes
        .filter((n): n is ChangeNote => Boolean(n && typeof n.file === "string" && typeof n.reason === "string"))
        .map((n) => ({
          file: n.file.trim(),
          reason: n.reason.trim(),
          findingIds: Array.isArray(n.findingIds) ? n.findingIds.map(String) : [],
        }))
    : [];
  return {
    edits: obj.edits,
    changeNotes,
    commitTitle: String(obj.commitTitle ?? "Apply reviewed fix").trim().slice(0, 72),
    commitBody: String(obj.commitBody ?? "").trim(),
    checksNote: typeof obj.checksNote === "string" ? obj.checksNote.trim() : undefined,
  };
}

/**
 * Synthesize, test, and mechanically gate a single Draft PR proposal inside a disposable zero-secret sandbox.
 */
export async function synthesizeAndVerifyProposal(opts: {
  sourceRepo: string;
  mirrorRepo: string;
  pinnedCommit: string;
  mirrorCloneDir: string;
  plan: ProposalPlan;
  findings: readonly EnrichedMirrorFinding[];
  testCommand: string;
  docsTestCommand?: string;
  cacheDir?: string;
  limits: PatchCheckLimits;
  llmComplete: LlmCompleteFn;
  renderPrBody: (args: {
    plan: ProposalPlan;
    findings: readonly EnrichedMirrorFinding[];
    changeNotes: readonly ChangeNote[];
    testCommand: string;
    testSummary: string;
    checksNote?: string;
  }) => string;
  maxAttempts?: number;
  testTimeoutMs?: number;
}): Promise<{ ok: true; verified: VerifiedProposal } | { ok: false; reason: string }> {
  const maxAttempts = opts.maxAttempts ?? 2;
  let priorFailure: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const sandboxDir = mkdtempSync(join(tmpdir(), `shrincs-patch-${opts.plan.slug.slice(0, 20)}-`));
    try {
      // Export a clean git checkout of the mirror's frozen main commit into the disposable sandbox.
      const cloneRes = spawnSync("git", ["clone", "--quiet", "--no-hardlinks", opts.mirrorCloneDir, sandboxDir], {
        encoding: "utf8",
        env: buildZeroSecretSandboxEnv(),
      });
      if (cloneRes.status !== 0) {
        return { ok: false, reason: `sandbox clone failed: ${(cloneRes.stderr || "").slice(0, 300)}` };
      }

      const files = readRelevantFiles(sandboxDir, opts.plan.targetFiles);
      const raw = await opts.llmComplete({
        system: PATCH_SYSTEM_PROMPT,
        prompt: buildPatchPrompt({
          sourceRepo: opts.sourceRepo,
          plan: opts.plan,
          findings: opts.findings,
          files,
          testCommand: opts.testCommand,
          priorFailure,
        }),
        maxTokens: 16000,
      });

      const synth = parsePatchSynthesis(extractJsonBlock(raw));
      const applied = applyFileEdits(sandboxDir, synth.edits);
      if (!applied.ok) {
        priorFailure = `Edit application error: ${applied.error}`;
        continue;
      }

      // Stage new files so `git diff --cached` produces a full unified diff including newly created tests.
      spawnSync("git", ["add", "-A"], { cwd: sandboxDir, env: buildZeroSecretSandboxEnv() });
      const diffRes = spawnSync("git", ["diff", "--cached"], {
        cwd: sandboxDir,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        env: buildZeroSecretSandboxEnv(),
      });
      const unifiedDiff = diffRes.stdout ?? "";
      if (!unifiedDiff.trim()) {
        priorFailure = "Applied edits produced an empty git diff.";
        continue;
      }

      const docsOnly = isDocsOnlyDiff(applied.touched);
      let effectiveTestCommand = opts.testCommand;
      let testSummary: string;
      if (docsOnly && !opts.docsTestCommand) {
        effectiveTestCommand = "docs-only (no executable code changed)";
        testSummary =
          "Documentation-only patch verified via clean git apply, ADR 0048 mechanical checks, and Protocol F5/jargon lint (no executable code modified).";
      } else {
        effectiveTestCommand = docsOnly && opts.docsTestCommand ? opts.docsTestCommand : opts.testCommand;
        const testRun = runSandboxTestCommand(
          sandboxDir,
          effectiveTestCommand,
          opts.testTimeoutMs ?? 180_000,
          opts.cacheDir,
        );
        if (!testRun.passed) {
          priorFailure = `Test command \`${effectiveTestCommand}\` failed (exit ${testRun.exitCode}):\n${testRun.output}`;
          continue;
        }
        testSummary = `\`${effectiveTestCommand}\` passed (exit 0).`;
      }

      const commitMessage = `${synth.commitTitle}\n\n${synth.commitBody || `Addresses ${opts.plan.findingIds.join(", ")}.`}`.trim();
      const prBody = opts.renderPrBody({
        plan: opts.plan,
        findings: opts.findings,
        changeNotes: synth.changeNotes,
        testCommand: effectiveTestCommand,
        testSummary,
        checksNote: synth.checksNote,
      });

      // Fail-closed link-target resolver for the future proposal branch (staged diff) and frozen main tree.
      const mirrorTrees = new Map<string, readonly string[]>();
      const mainFiles = listGitFiles(sandboxDir, ["ls-tree", "-r", "--name-only", "HEAD"]);
      if (mainFiles) mirrorTrees.set("main", mainFiles);
      const branchFiles = listGitFiles(sandboxDir, ["ls-files"]);
      if (branchFiles) mirrorTrees.set(`proposal/${opts.plan.slug}`, branchFiles);
      const mirrorLinkTargetExists =
        opts.limits.mirrorLinkTargetExists ?? createMirrorLinkTargetExists(mirrorTrees);

      // Omit unavailable mirror links instead of dropping an otherwise valid proposal, then fail closed on any residue.
      const preparedPrBody = preparePublishedBody(prBody, {
        mirrorRepo: opts.mirrorRepo,
        targetExists: mirrorLinkTargetExists,
      });
      const preparedCommitMessage = preparePublishedBody(commitMessage, {
        mirrorRepo: opts.mirrorRepo,
        targetExists: mirrorLinkTargetExists,
      });

      const check = checkPatchCandidate(
        {
          findingId: opts.plan.findingIds[0] ?? "FND-000000",
          mirrorRepo: opts.mirrorRepo,
          pinnedCommit: opts.pinnedCommit,
          unifiedDiff,
          commitMessage: preparedCommitMessage.body,
          prBody: preparedPrBody.body,
          testsPassed: true,
          testCommand: effectiveTestCommand,
        },
        {
          ...opts.limits,
          mirrorLinkTargetExists,
        },
      );
      if (!check.ok) {
        priorFailure = `ADR 0048 patch checker rejected candidate:\n${check.issues.map((i) => `- [${i.rule}] ${i.message}`).join("\n")}`;
        continue;
      }

      return {
        ok: true,
        verified: {
          plan: opts.plan,
          branch: `proposal/${opts.plan.slug}`,
          unifiedDiff,
          filesChanged: check.files,
          addedLines: check.addedLines,
          removedLines: check.removedLines,
          commitMessage: preparedCommitMessage.body,
          changeNotes: synth.changeNotes,
          testCommand: effectiveTestCommand,
          testPassed: true,
          testSummary,
        },
      };
    } catch (err) {
      priorFailure = err instanceof Error ? err.message : String(err);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  }

  return { ok: false, reason: priorFailure ?? "Patch synthesis failed after retries" };
}

/**
 * Verify 3-way combined merge compatibility across a set of verified proposal diffs in a disposable checkout.
 */
export function checkCombinedCompatibility(
  mirrorCloneDir: string,
  proposals: readonly VerifiedProposal[],
): CombinedCompatibilityResult {
  if (proposals.length === 0) {
    return { checkedBranches: [], cleanMerge: true, conflictingBranches: [], changedFiles: [], detail: "No proposals to combine." };
  }
  const scratch = mkdtempSync(join(tmpdir(), "shrincs-combined-"));
  try {
    const env = {
      ...buildZeroSecretSandboxEnv(),
      GIT_AUTHOR_NAME: "shrincs-mirror-bot",
      GIT_AUTHOR_EMAIL: "ops+mirror@shrincs.review",
      GIT_COMMITTER_NAME: "shrincs-mirror-bot",
      GIT_COMMITTER_EMAIL: "ops+mirror@shrincs.review",
    };
    spawnSync("git", ["clone", "--quiet", "--no-hardlinks", mirrorCloneDir, scratch], { env });
    const conflicting: string[] = [];
    const checked: string[] = [];

    for (const p of proposals) {
      checked.push(p.branch);
      const applyRes = spawnSync("git", ["apply", "--3way", "-"], {
        cwd: scratch,
        input: p.unifiedDiff,
        encoding: "utf8",
        env,
      });
      if (applyRes.status !== 0) {
        conflicting.push(p.branch);
        // Reset conflicted paths back to HEAD so remaining proposals can still be checked.
        spawnSync("git", ["checkout", "--", "."], { cwd: scratch, env });
        spawnSync("git", ["clean", "-fd"], { cwd: scratch, env });
      } else {
        spawnSync("git", ["add", "-A"], { cwd: scratch, env });
        spawnSync("git", ["commit", "-q", "-m", `Combine ${p.branch}`], { cwd: scratch, env });
      }
    }

    const filesRes = spawnSync("git", ["diff", "--name-only", "origin/main..HEAD"], {
      cwd: scratch,
      encoding: "utf8",
      env,
    });
    const changedFiles = (filesRes.stdout ?? "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    return {
      checkedBranches: checked,
      cleanMerge: conflicting.length === 0,
      conflictingBranches: conflicting,
      changedFiles,
      detail:
        conflicting.length === 0
          ? `All ${checked.length} proposal branches combined cleanly onto pinned main (${changedFiles.length} total files touched).`
          : `${conflicting.length} of ${checked.length} proposal branches had overlapping hunks: ${conflicting.join(", ")}.`,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
