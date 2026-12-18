#!/usr/bin/env python3
"""Offline Lean 4 axiom & sorry audit helper for shrincs.review runner VMs.

Stdlib only (Python 3.12+). Scans Lean proof files under `proofs/lean/review/` (or specified paths) for:
  1. Static forbidden constructs outside comments/strings: `sorry`, `admit`, `sorryAx`, `native_decide`,
     `ofReduceBool`, `trustCompiler`, `axiom`/`opaque` declarations (with any modifier), and
     `implemented_by`/`extern` attributes (including command-form `attribute [...]`).
  2. Optional dynamic audit via `lake env lean` (when `--run-lean` is passed and `lake` is available):
     inspect EVERY constant declared in each target module (no truncation) through
     `env.header.moduleData` + `Lean.collectAxioms`, asserting zero custom axioms, zero unsafe
     declarations, and only Lean's three standard axioms (`propext`, `Classical.choice`, `Quot.sound`);
     also run chunked `#print axioms` checks over the declarations in each module.

Outputs a structured JSON summary to stdout and exits 0 iff zero violations are found.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

STANDARD_AXIOMS = {"propext", "Classical.choice", "Quot.sound"}
FORBIDDEN_TOKEN_RE = re.compile(
    r"(?<![\w'])(sorryAx|native_decide|sorry|admit|ofReduceBool|trustCompiler)(?![\w'])"
)

_LEAN_COMPONENT = r"(?:«[^»\n]+»|[^\W\d][\w'!?]*)"
_LEAN_NAME = _LEAN_COMPONENT + r"(?:\." + _LEAN_COMPONENT + r")*"
_MODIFIER = r"(?:private|protected|noncomputable|unsafe|partial|public|nonrec)"
_DECL_PREFIX = r"(?:(?:@\[[^\[\]]*\]|" + _MODIFIER + r")\s+)*"

CUSTOM_AXIOM_RE = re.compile(
    r"^[ \t]*" + _DECL_PREFIX + r"(axiom|opaque)\s+(" + _LEAN_NAME + r")",
    re.MULTILINE,
)
UNSAFE_ATTR_RE = re.compile(
    r"(?:(?:@\[)|(?:\b(?:local\s+|scoped\s+)?attribute\s*\[))[^\]]*\b(implemented_by|extern)\b[^\]]*\]",
    re.MULTILINE,
)
THEOREM_DECL_RE = re.compile(
    r"^[ \t]*" + _DECL_PREFIX
    + r"(theorem|lemma|def|instance|abbrev)\s+(?:\([^)]*\)\s+)?(" + _LEAN_NAME + r")",
    re.MULTILINE,
)
VALID_MODULE_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_']*(?:\.[A-Za-z_][A-Za-z0-9_']*)*$")
VIOLATION_LINE_RE = re.compile(r"^SHRINCS_VIOLATION\s+([A-Za-z0-9_-]+)\s+(.*)$", re.MULTILINE)
AUDIT_OK_RE = re.compile(r"^SHRINCS_AUDIT_OK\s+checked=(\d+)$", re.MULTILINE)
PRINT_AXIOMS_RE = re.compile(r"depends on axioms:\s*\[([^\]]*)\]")

RAW_STRING_RE = re.compile(r'r(#*)"')
CHAR_LITERAL_RE = re.compile(r"'(?:\\u\{[0-9A-Fa-f]+\}|\\x[0-9A-Fa-f]{2}|\\.|[^\\'\n])'")
AXIOM_CHECK_CHUNK_SIZE = 100


def _is_ident_char(ch: str) -> bool:
    return bool(ch) and (ch.isalnum() or ch in "_'!?")


def _string_end(src: str, i: int) -> int:
    quote = '"""' if src.startswith('"""', i) else '"'
    j = i + len(quote)
    n = len(src)
    while j < n:
        if src[j] == "\\" and j + 1 < n:
            j += 2
            continue
        if src.startswith(quote, j):
            return j + len(quote)
        j += 1
    return n


def _raw_string_end(src: str, i: int) -> int | None:
    m = RAW_STRING_RE.match(src, i)
    if not m:
        return None
    if i > 0 and _is_ident_char(src[i - 1]):
        return None
    close = '"' + m.group(1)
    end = src.find(close, m.end())
    return len(src) if end == -1 else end + len(close)


def _char_literal_end(src: str, i: int) -> int | None:
    if i > 0 and _is_ident_char(src[i - 1]):
        return None
    m = CHAR_LITERAL_RE.match(src, i)
    return m.end() if m else None


def _match_char_literal(src: str, i: int) -> int:
    """Return index past closing quote if `src[i]` starts a Lean character literal, else 0."""
    n = len(src)
    if i >= n or src[i] != "'":
        return 0
    if i > 0 and _is_ident_char(src[i - 1]):
        return 0  # identifier prime suffix such as `f'` or `h''`
    if i + 2 >= n:
        return 0
    if src[i + 1] == "\\":
        if i + 3 < n and src[i + 2] in ("x", "X"):
            if i + 5 < n and all(c in "0123456789abcdefABCDEF" for c in src[i + 3 : i + 5]) and src[i + 5] == "'":
                return i + 6
        if i + 3 < n and src[i + 2] == "u":
            if i + 7 < n and all(c in "0123456789abcdefABCDEF" for c in src[i + 3 : i + 7]) and src[i + 7] == "'":
                return i + 8
        if i + 3 < n and src[i + 2] != "\n" and src[i + 3] == "'":
            return i + 4
        return 0
    if src[i + 1] not in ("\n", "'") and src[i + 2] == "'":
        return i + 3
    return 0


def _match_raw_string(src: str, i: int) -> int:
    """Return index past closing delimiter if `src[i]` starts a Lean raw string `r#*"..."#*`, else 0."""
    n = len(src)
    if i >= n or src[i] != "r":
        return 0
    if i > 0 and _is_ident_char(src[i - 1]):
        return 0
    j = i + 1
    while j < n and src[j] == "#":
        j += 1
    hashes = j - (i + 1)
    if j >= n or src[j] != '"':
        return 0
    end_delim = '"' + ("#" * hashes)
    end_idx = src.find(end_delim, j + 1)
    if end_idx < 0:
        return n
    return end_idx + len(end_delim)


def strip_lean_comments(src: str) -> str:
    """Blank Lean line/nested block comments while preserving offsets, newlines and literals.

    Handles Lean character literals (`'"'`, `'\\''`, `'\\u0022'`), raw strings (`r#"..."#`), and
    guillemet-escaped identifiers (`«...»`) so comment and string boundaries are tracked accurately.
    """
    out: list[str] = []
    i = 0
    n = len(src)
    depth = 0
    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""
        if depth > 0:
            if ch == "/" and nxt == "-":
                depth += 1
                out.append("  ")
                i += 2
            elif ch == "-" and nxt == "/":
                depth -= 1
                out.append("  ")
                i += 2
            else:
                out.append("\n" if ch == "\n" else " ")
                i += 1
            continue
        if ch == '"':
            end = _string_end(src, i)
            out.append(src[i:end])
            i = end
            continue
        if ch == "r":
            end = _raw_string_end(src, i)
            if end is not None:
                out.append(src[i:end])
                i = end
                continue
        if ch == "'":
            end = _char_literal_end(src, i)
            if end is not None:
                out.append(src[i:end])
                i = end
                continue
        if ch == "«":
            end = src.find("»", i + 1)
            if end != -1:
                out.append(src[i : end + 1])
                i = end + 1
                continue
        if ch == "/" and nxt == "-":
            depth = 1
            out.append("  ")
            i += 2
            continue
        if ch == "-" and nxt == "-":
            while i < n and src[i] != "\n":
                out.append(" ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def mask_literals(src: str, *, mask_quoted_identifiers: bool) -> str:
    """Blank string/character literal contents (and optionally escaped identifiers), preserving offsets."""
    out = list(src)
    i = 0
    n = len(src)

    def blank(start: int, end: int) -> None:
        for k in range(start, end):
            if out[k] != "\n":
                out[k] = " "

    while i < n:
        ch = src[i]
        if ch == '"':
            end = _string_end(src, i)
            blank(i, end)
            i = end
            continue
        if ch == "r":
            end = _raw_string_end(src, i)
            if end is not None:
                blank(i, end)
                i = end
                continue
        if ch == "'":
            end = _char_literal_end(src, i)
            if end is not None:
                blank(i, end)
                i = end
                continue
        if ch == "«" and mask_quoted_identifiers:
            end = src.find("»", i + 1)
            if end != -1:
                blank(i, end + 1)
                i = end + 1
                continue
        i += 1
    return "".join(out)


def _line_of(src: str, pos: int) -> int:
    return src.count("\n", 0, pos) + 1


def scan_file(path: Path) -> list[dict]:
    text = path.read_text(encoding="utf-8", errors="replace")
    cleaned = strip_lean_comments(text)
    token_view = mask_literals(cleaned, mask_quoted_identifiers=True)
    code_view = mask_literals(cleaned, mask_quoted_identifiers=False)
    violations: list[dict] = []
    for m in FORBIDDEN_TOKEN_RE.finditer(token_view):
        violations.append({
            "file": str(path),
            "line": _line_of(token_view, m.start()),
            "kind": m.group(1),
            "detail": f"forbidden `{m.group(1)}`",
        })
    for m in CUSTOM_AXIOM_RE.finditer(code_view):
        violations.append({
            "file": str(path),
            "line": _line_of(code_view, m.start(1)),
            "kind": "custom-axiom",
            "detail": f"custom {m.group(1)} `{m.group(2)}`",
        })
    for m in UNSAFE_ATTR_RE.finditer(code_view):
        violations.append({
            "file": str(path),
            "line": _line_of(code_view, m.start()),
            "kind": m.group(1),
            "detail": f"unsafe attribute `{m.group(1)}`",
        })
    return violations


def collect_lean_files(targets: list[str]) -> list[Path]:
    files: list[Path] = []
    for t in targets:
        p = Path(t)
        if p.is_file() and p.suffix == ".lean":
            files.append(p)
        elif p.is_dir():
            files.extend(sorted(p.rglob("*.lean")))
    return sorted(set(files))


def build_lean_audit_snippet(mod: str) -> str:
    """Build a Lean 4 metaprogram inspecting EVERY constant declared in `mod` (no 100-cap)."""
    return "\n".join([
        "import Lean",
        f"import {mod}",
        "",
        "open Lean in",
        "#eval show CoreM Unit from do",
        "  let env ← getEnv",
        f"  let some modIdx := env.getModuleIdx? `{mod}",
        f"    | throwError \"SHRINCS_AUDIT_ERROR: module not found: {mod}\"",
        "  let modData := env.header.moduleData[modIdx.toNat]!",
        "  let allowed : Array Name := #[`propext, `Classical.choice, `Quot.sound]",
        "  let mut checked : Nat := 0",
        "  let mut failed : Bool := false",
        "  for info in modData.constants do",
        "    let name := info.name",
        "    checked := checked + 1",
        "    match info with",
        "    | .axiomInfo _ =>",
        "      if !allowed.contains name then",
        "        IO.println s!\"SHRINCS_VIOLATION custom-axiom {name}\"",
        "        failed := true",
        "    | _ => pure ()",
        "    if info.isUnsafe then",
        "      IO.println s!\"SHRINCS_VIOLATION unsafe-decl {name}\"",
        "      failed := true",
        "    let axioms ← Lean.collectAxioms name",
        "    let bad := axioms.filter fun a => !allowed.contains a",
        "    if !bad.isEmpty then",
        "      let badList := \", \".intercalate (bad.toList.map toString)",
        "      IO.println s!\"SHRINCS_VIOLATION non-standard-axiom {name}: [{badList}]\"",
        "      failed := true",
        "  IO.println s!\"SHRINCS_AUDIT_OK checked={checked}\"",
        "  if failed then",
        "    throwError \"SHRINCS_AUDIT_FAILED\"",
    ])


def run_lean_axiom_print(lean_dir: Path, files: list[Path]) -> list[dict]:
    """Dynamic module-wide axiom and safety audit using `lake env lean` (offline, no truncation)."""
    if not shutil.which("lake"):
        return [{"file": str(lean_dir), "line": 0, "kind": "toolchain-missing", "detail": "`lake` not found on PATH"}]
    violations: list[dict] = []
    review_dir = lean_dir / "review"
    for f in files:
        try:
            rel = f.resolve().relative_to(review_dir.resolve())
        except ValueError:
            violations.append({
                "file": str(f),
                "line": 0,
                "kind": "outside-review-dir",
                "detail": f"file is outside {review_dir}",
            })
            continue
        mod = ".".join(rel.with_suffix("").parts)
        if not VALID_MODULE_RE.fullmatch(mod):
            violations.append({
                "file": str(f),
                "line": 0,
                "kind": "invalid-module-name",
                "detail": f"unsafe Lean module name `{mod}`",
            })
            continue
        snippet = build_lean_audit_snippet(mod)
        proc = subprocess.run(
            ["lake", "env", "lean", "--stdin"],
            cwd=str(lean_dir),
            input=snippet.encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=180,
            env={**os.environ, "LAKE_NO_FETCH": "1"},
        )
        output = proc.stdout.decode("utf-8", errors="replace")
        file_violations: list[dict] = []
        for m in VIOLATION_LINE_RE.finditer(output):
            file_violations.append({"file": str(f), "line": 0, "kind": m.group(1), "detail": m.group(2).strip()})
        for m in PRINT_AXIOMS_RE.finditer(output):
            axioms = [a.strip() for a in m.group(1).split(",") if a.strip()]
            bad = [a for a in axioms if a not in STANDARD_AXIOMS]
            if bad:
                file_violations.append({
                    "file": str(f),
                    "line": 0,
                    "kind": "non-standard-axiom",
                    "detail": f"non-standard axioms: {', '.join(bad)}",
                })
        if file_violations:
            violations.extend(file_violations)
            continue
        if proc.returncode != 0:
            violations.append({
                "file": str(f),
                "line": 0,
                "kind": "lean-check-failed",
                "detail": f"lake env lean exited {proc.returncode}: {output.strip()[:200]}",
            })
            continue
        if not AUDIT_OK_RE.search(output):
            violations.append({
                "file": str(f),
                "line": 0,
                "kind": "lean-check-failed",
                "detail": f"lake env lean did not emit SHRINCS_AUDIT_OK sentinel: {output.strip()[:200]}",
            })
            continue

        cleaned = strip_lean_comments(f.read_text(encoding="utf-8", errors="replace"))
        code_view = mask_literals(cleaned, mask_quoted_identifiers=False)
        declarations = list(dict.fromkeys(m.group(2) for m in THEOREM_DECL_RE.finditer(code_view)))
        for start in range(0, len(declarations), AXIOM_CHECK_CHUNK_SIZE):
            chunk = declarations[start : start + AXIOM_CHECK_CHUNK_SIZE]
            snippet_lines = [f"import {mod}"] + [f"#print axioms {name}" for name in chunk]
            proc = subprocess.run(
                ["lake", "env", "lean", "--stdin"],
                cwd=str(lean_dir),
                input="\n".join(snippet_lines).encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=120,
                env={**os.environ, "LAKE_NO_FETCH": "1"},
            )
            output = proc.stdout.decode("utf-8", errors="replace")
            if proc.returncode != 0:
                violations.append({
                    "file": str(f),
                    "line": 0,
                    "kind": "lean-check-failed",
                    "detail": f"lake env lean exited {proc.returncode}: {output.strip()[:200]}",
                })
                continue
            for m in PRINT_AXIOMS_RE.finditer(output):
                axioms = [a.strip() for a in m.group(1).split(",") if a.strip()]
                bad = [a for a in axioms if a not in STANDARD_AXIOMS]
                if bad:
                    violations.append({
                        "file": str(f),
                        "line": 0,
                        "kind": "non-standard-axiom",
                        "detail": f"non-standard axioms: {', '.join(bad)}",
                    })
    return violations


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Check Lean 4 files for sorry/admit/custom axioms.")
    ap.add_argument("targets", nargs="*", default=["proofs/lean/review"], help="Lean files or directories to audit")
    ap.add_argument("--lean-dir", default="proofs/lean", help="Lake project root directory")
    ap.add_argument("--run-lean", action="store_true", help="Also run offline `lake env lean` full module axiom audit")
    args = ap.parse_args(argv)

    files = collect_lean_files(args.targets)
    violations: list[dict] = []
    for f in files:
        violations.extend(scan_file(f))
    if args.run_lean and files:
        violations.extend(run_lean_axiom_print(Path(args.lean_dir), files))

    summary = {
        "schema": "shrincs-lean-axioms/1",
        "files_checked": len(files),
        "passed": len(files) if not violations else max(0, len(files) - len({v["file"] for v in violations})),
        "failed": len({v["file"] for v in violations}),
        "skipped": 0,
        "total": len(files),
        "violations": violations,
    }
    print(json.dumps(summary, sort_keys=True))
    return 0 if not violations else 1


if __name__ == "__main__":
    sys.exit(main())
