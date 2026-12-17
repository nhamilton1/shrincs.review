/**
 * Out-of-runner mechanical patch checker for sandboxed mirror Fix PRs (ADR 0048 defense-in-depth pattern).
 *
 * The sandboxed patch-writer agent runs with ZERO network access and ZERO GitHub/AWS secrets, returning only a
 * unified diff, commit message, and sandbox test transcript. Before the mirror worker ever pushes a branch or opens
 * a Pull Request on `shrincsnet/review-*`, this mechanical checker independently verifies:
 *  1. Sandbox tests passed (`testsPassed === true`).
 *  2. Unified diff touches only safe paths (no `..`, no absolute paths, no `.github/workflows/`, no `.git/`, no secrets).
 *  3. File count and changed-line count stay within `config/mirrors.yaml` `patch_writer` bounds.
 *  4. Commit message and PR description pass `lintMirrorText()` (Protocol F5 + zero internal jargon).
 *  5. Every mirror-repo `blob`/`tree` link in the commit message or PR description resolves at its target ref,
 *     failing closed when the resolver is unavailable or rejects the target.
 */
import { findBrokenMirrorLinks, lintMirrorText, type MirrorLinkTargetExists } from "../../../checker/src/mirror-docs.ts";

export interface PatchCandidate {
  findingId: string;
  mirrorRepo: string;
  pinnedCommit: string;
  unifiedDiff: string;
  commitMessage: string;
  prBody: string;
  testsPassed: boolean;
  testCommand?: string;
}

export interface PatchCheckLimits {
  maxFiles: number;
  maxChangedLines: number;
  forbiddenPrefixes?: readonly string[];
  /** Resolver for mirror-repo blob/tree links in the PR body/commit message. Omitting it fails closed. */
  mirrorLinkTargetExists?: MirrorLinkTargetExists;
}

export interface PatchCheckIssue {
  rule: string;
  message: string;
}

export interface PatchCheckResult {
  ok: boolean;
  files: string[];
  addedLines: number;
  removedLines: number;
  issues: PatchCheckIssue[];
}

const DEFAULT_FORBIDDEN_PREFIXES = [
  ".github/workflows/",
  ".github/actions/",
  ".git/",
  ".gitlab-ci.yml",
  ".circleci/",
];

const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; name: string }> = [
  { re: /\bgh[psou]_[A-Za-z0-9]{20,}\b/, name: "GitHub token" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, name: "GitHub fine-grained PAT" },
  { re: /\bAKIA[0-9A-Z]{16}\b/, name: "AWS access key ID" },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, name: "private key block" },
];

export function parseUnifiedDiffStats(diff: string): { files: string[]; addedLines: number; removedLines: number; invalidPaths: string[] } {
  const files = new Set<string>();
  const invalidPaths: string[] = [];
  let addedLines = 0;
  let removedLines = 0;

  for (const line of diff.split(/\r?\n/)) {
    const hdr = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (hdr) {
      for (const p of [hdr[1]!, hdr[2]!]) {
        if (p.startsWith("/") || p.includes("..") || p.includes("\0")) invalidPaths.push(p);
        else files.add(p);
      }
      continue;
    }
    if (line.startsWith("+++ b/")) {
      const p = line.slice(6);
      if (p !== "/dev/null") {
        if (p.startsWith("/") || p.includes("..") || p.includes("\0")) invalidPaths.push(p);
        else files.add(p);
      }
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) addedLines++;
    else if (line.startsWith("-") && !line.startsWith("---")) removedLines++;
  }

  return { files: [...files].sort(), addedLines, removedLines, invalidPaths };
}

export function checkPatchCandidate(candidate: PatchCandidate, limits: PatchCheckLimits): PatchCheckResult {
  const issues: PatchCheckIssue[] = [];

  if (!candidate.mirrorRepo.toLowerCase().startsWith("shrincsnet/")) {
    issues.push({ rule: "patch.f4-org-only", message: `mirrorRepo ${candidate.mirrorRepo} is outside shrincsnet/` });
  }
  if (!candidate.testsPassed) {
    issues.push({ rule: "patch.tests-required", message: "sandbox test suite did not pass" });
  }
  if (!candidate.unifiedDiff.trim()) {
    issues.push({ rule: "patch.empty-diff", message: "unifiedDiff is empty" });
  }

  const stats = parseUnifiedDiffStats(candidate.unifiedDiff);
  if (stats.invalidPaths.length > 0) {
    issues.push({ rule: "patch.unsafe-path", message: `unsafe path(s) in diff: ${stats.invalidPaths.join(", ")}` });
  }
  if (stats.files.length === 0 && candidate.unifiedDiff.trim()) {
    issues.push({ rule: "patch.no-file-headers", message: "unifiedDiff contains no valid file headers" });
  }
  if (stats.files.length > limits.maxFiles) {
    issues.push({
      rule: "patch.max-files",
      message: `diff touches ${stats.files.length} files (limit ${limits.maxFiles})`,
    });
  }
  const changed = stats.addedLines + stats.removedLines;
  if (changed > limits.maxChangedLines) {
    issues.push({
      rule: "patch.max-lines",
      message: `diff changes ${changed} lines (limit ${limits.maxChangedLines})`,
    });
  }

  const forbidden = [...DEFAULT_FORBIDDEN_PREFIXES, ...(limits.forbiddenPrefixes ?? [])];
  for (const file of stats.files) {
    const norm = file.toLowerCase();
    for (const pre of forbidden) {
      if (norm === pre.toLowerCase() || norm.startsWith(pre.toLowerCase())) {
        issues.push({ rule: "patch.forbidden-path", message: `diff modifies forbidden path "${file}"` });
      }
    }
  }

  for (const { re, name } of SECRET_PATTERNS) {
    if (re.test(candidate.unifiedDiff) || re.test(candidate.commitMessage) || re.test(candidate.prBody)) {
      issues.push({ rule: "patch.secret-detected", message: `potential ${name} detected in patch payload` });
    }
  }

  for (const lint of lintMirrorText(`${candidate.commitMessage}\n${candidate.prBody}`)) {
    issues.push({ rule: `patch.${lint.rule}`, message: lint.message });
  }

  for (const broken of findBrokenMirrorLinks(`${candidate.commitMessage}\n${candidate.prBody}`, {
    mirrorRepo: candidate.mirrorRepo,
    targetExists: limits.mirrorLinkTargetExists,
  })) {
    issues.push({ rule: "patch.broken-mirror-link", message: broken.message });
  }

  return {
    ok: issues.length === 0,
    files: stats.files,
    addedLines: stats.addedLines,
    removedLines: stats.removedLines,
    issues,
  };
}
