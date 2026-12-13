#!/usr/bin/env python3
"""List every reference to the PSBT input field `sighash_type` (and every place a P2MR or
mux signature is read) in the pinned rust-miniscript-dev PSBT and descriptor code, with the
enclosing Rust function. Reads files with `git show <commit>:<path>`; runs nothing else.

Usage: python3 -I sighash_type_uses.py <path to rust-miniscript-dev checkout>
"""
import re, subprocess, sys

COMMIT = "5365f5e14b8cd98ed564e226441faf93ed03565c"
FILES = ["src/psbt/finalizer.rs", "src/psbt/mod.rs", "src/descriptor/mr.rs", "src/descriptor/mux.rs"]
PATTERNS = [r"\.sighash_type\b", r"lookup_mr_sig\(", r"lookup_shrincs_sig\(", r"\bsanity_check\("]
FN = re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?fn\s+(\w+)")

repo = sys.argv[1]
for path in FILES:
    blob = subprocess.check_output(["git", "-C", repo, "rev-parse", f"{COMMIT}:{path}"], text=True).strip()
    src = subprocess.check_output(["git", "-C", repo, "show", f"{COMMIT}:{path}"], text=True)
    print(f"== {path} (blob {blob})")
    current = "<top level>"
    for n, line in enumerate(src.splitlines(), 1):
        m = FN.match(line)
        if m:
            current = m.group(1)
        for p in PATTERNS:
            if re.search(p, line):
                print(f"  L{n:<5} fn {current:<28} {line.strip()[:90]}")
                break
