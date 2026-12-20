#!/bin/bash
# Container entrypoint for isolated runner jobs (CONTRACT.md §6.6). Runs INSIDE the --network none, read-only,
# cap-drop ALL container as uid 1000; installed at /opt/shrincs/harness/run-harness.sh, mounted at /harness.
#
#   /input/input.tar.gz  raw PR tarball (read-only)       /input/job.json  validated job file (read-only)
#   /work                bounded ext4 work volume (rw)     /tmp             noexec tmpfs
#
# Dispatches by `job_type`:
#   - harness-untrusted: executes declarative `witness.json` (shrincs-witness/1) or falls back to `sh run.sh`
#   - crosstest:         runs read-only `/harness/run_tvs.py` offline against mounted pins (never from PR checkout)
#   - lean-build:        runs read-only `/harness/check-lean-axioms.py` (full tree static + `--run-lean`) + offline `lake build`
#   - lean-check:        runs read-only `/harness/check-lean-axioms.py` (static + `--run-lean` without `lake build`)
#   - rocq-build:        runs read-only `/harness/check-rocq-axioms.py` (static + `--run-rocq`) + offline `rocq compile`/`coqc`
#   - rocq-check:        runs read-only `/harness/check-rocq-axioms.py` (static + `--run-rocq` without compiling)
#
# Exit: 0 all passed, 1 any failed (or an entry was refused), 3 unpack failed or harness script missing, 4 bad job file,
#       5 nothing ran (evidence_dirs non-empty on harness-untrusted, none refused, none had witness.json or run.sh),
#       6 skipped (crosstest dry-run without pinned binaries — schema checked only, cannot attest execution).
# Everything printed here is untrusted log text; the result-collector sanitises it.
#
# SHRINCS_HARNESS_INPUT / SHRINCS_HARNESS_WORK / SHRINCS_HARNESS_DIR exist for the local tests only
# (infra/tests/runner-agent.test.ts); the agent never sets them, so in a job they are always the contract paths.
set -u
umask 022

INPUT=${SHRINCS_HARNESS_INPUT:-/input}
WORK=${SHRINCS_HARNESS_WORK:-/work}
HARNESS_DIR=${SHRINCS_HARNESS_DIR:-/harness}
SRC=$WORK/src
export HOME=/tmp TMPDIR=/tmp LC_ALL=C.UTF-8

# 1. Job file: job_type + evidence dirs, re-validated (python3 -I: no site, no cwd on sys.path, no PYTHON* env).
META_FILE=$(mktemp) || exit 4
if ! python3 -I - "$INPUT/job.json" >"$META_FILE" <<'PY'
import json, re, sys
ALLOWED_TYPES = {"harness-untrusted", "crosstest", "lean-build", "lean-check", "rocq-build", "rocq-check"}
try:
    with open(sys.argv[1], "rb") as f:
        raw = f.read(65537)
    if len(raw) > 65536:
        sys.exit(4)
    job = json.loads(raw.decode("utf-8"))
    jtype = job.get("job_type", "harness-untrusted")
    dirs = job["evidence_dirs"]
    obj = job.get("object_id")
    ok = (
        isinstance(jtype, str)
        and jtype in ALLOWED_TYPES
        and isinstance(dirs, list)
        and len(dirs) <= 50
        and all(isinstance(d, str) and re.fullmatch(r"findings/FND-[0-9]{1,9}/evidence", d) for d in dirs)
        and (obj is None or (isinstance(obj, str) and re.fullmatch(r"[A-Z]+-[A-Za-z0-9-]{1,56}", obj) is not None))
    )
    if not ok or job.get("schema") != "shrincs-job-1":
        sys.exit(4)
    print(f"{jtype}\t{obj or ''}")
    for d in dirs:
        print(d)
except Exception:
    sys.exit(4)
PY
then
  echo "shrincs-harness: bad job file"
  rm -f -- "$META_FILE"
  exit 4
fi
# Load before any contributor code runs (untrusted code could rewrite files under /tmp).
mapfile -t META_LINES <"$META_FILE"
rm -f -- "$META_FILE"
META_HEAD="${META_LINES[0]:-harness-untrusted}"
IFS=$'\t' read -r JOB_TYPE JOB_OBJECT_ID <<<"$META_HEAD"
EVIDENCE_DIRS=("${META_LINES[@]:1}")
TARGET_OBJECT_ID="${JOB_OBJECT_ID:-${SHRINCS_OBJECT_ID:-}}"
if [ -n "$TARGET_OBJECT_ID" ]; then
  export SHRINCS_OBJECT_ID="$TARGET_OBJECT_ID"
fi

# 2. Unpack inside the container only, onto the bounded work volume.
if ! mkdir -p -- "$SRC"; then
  echo "shrincs-harness: cannot create $SRC"
  exit 3
fi
echo "shrincs-harness: unpacking input (job_type=$JOB_TYPE)"
if ! tar -xzf "$INPUT/input.tar.gz" -C "$SRC" --strip-components=1 --no-same-owner --no-same-permissions 2>&1; then
  echo "shrincs-harness: unpack failed"
  exit 3
fi
SRC_REAL=$(realpath -e -- "$SRC") || exit 3

# Resolve `p` and guarantee it is not a symlink and lives strictly inside `$SRC_REAL`.
resolve_under_src() {
  local p="$1"
  [ ! -L "$p" ] || return 1
  local rp
  rp=$(realpath -e -- "$p" 2>/dev/null) || return 1
  case "$rp" in
    "$SRC_REAL"/*)
      printf '%s' "$rp"
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

check_lakefiles() {
  local lean_dir="$1"
  local lf
  for lf in "$lean_dir/lakefile.lean" "$lean_dir/lakefile.toml"; do
    if [ -e "$lf" ] || [ -L "$lf" ]; then
      if ! resolve_under_src "$lf" >/dev/null; then
        echo "shrincs-harness: refused ($(basename "$lf") is a symlink or escapes the source tree)"
        return 1
      fi
    fi
  done
  return 0
}

run_witness() {
  local dir="$1"
  local wfile="$dir/witness.json"
  local w_meta
  w_meta=$(mktemp) || return 2
  if ! python3 -I - "$wfile" >"$w_meta" <<'PY'
import json, re, sys
ENTRY_RE = re.compile(r"^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*\Z")
try:
    with open(sys.argv[1], "rb") as f:
        raw = f.read(65537)
    if len(raw) > 65536:
        sys.exit(1)
    w = json.loads(raw.decode("utf-8"))
    if not isinstance(w, dict) or w.get("schema") != "shrincs-witness/1":
        sys.exit(1)
    kind = w.get("kind")
    entry = w.get("entry")
    exp = w.get("expected_exit")
    tsec = w.get("timeout_sec")
    pins = w.get("pins")
    if kind not in ("python", "rust", "cpp", "shell"):
        sys.exit(1)
    if not isinstance(entry, str) or not entry or len(entry) > 256 or not ENTRY_RE.fullmatch(entry):
        sys.exit(1)
    if any(seg in ("", ".", "..") for seg in entry.split("/")):
        sys.exit(1)
    if not isinstance(pins, list) or not all(isinstance(p, str) for p in pins):
        sys.exit(1)
    if isinstance(exp, bool) or not isinstance(exp, int) or not 0 <= exp <= 255:
        sys.exit(1)
    if isinstance(tsec, bool) or not isinstance(tsec, int) or not 1 <= tsec <= 600:
        sys.exit(1)
    sys.stdout.write(f"{kind}\0{entry}\0{exp}\0{tsec}\0")
except Exception:
    sys.exit(1)
PY
  then
    rm -f -- "$w_meta"
    return 2
  fi
  local w_kind="" w_entry="" w_expected="" w_timeout=""
  if ! {
    IFS= read -r -d '' w_kind &&
    IFS= read -r -d '' w_entry &&
    IFS= read -r -d '' w_expected &&
    IFS= read -r -d '' w_timeout
  } <"$w_meta"; then
    rm -f -- "$w_meta"
    return 2
  fi
  rm -f -- "$w_meta"
  local target_real
  target_real=$(realpath -e -- "$dir/$w_entry" 2>/dev/null) || return 2
  if [ ! -f "$target_real" ]; then
    return 2
  fi
  case "$target_real" in
    "$dir"/*) ;;
    *) return 2 ;;
  esac
  case "$target_real" in
    "$SRC_REAL"/*) ;;
    *) return 2 ;;
  esac
  local rc=0
  local run_with_timeout=(timeout -k 5 "$w_timeout")
  case "$w_kind" in
    python)
      (cd -- "$dir" && "${run_with_timeout[@]}" python3 -I "$target_real") </dev/null 2>&1
      rc=$?
      ;;
    shell)
      (cd -- "$dir" && "${run_with_timeout[@]}" sh "$target_real") </dev/null 2>&1
      rc=$?
      ;;
    rust)
      mkdir -p -- "$WORK/bin"
      local bin="$WORK/bin/witness_rs"
      if (cd -- "$dir" && "${run_with_timeout[@]}" rustc -O -o "$bin" "$target_real") </dev/null 2>&1; then
        (cd -- "$dir" && "${run_with_timeout[@]}" "$bin") </dev/null 2>&1
        rc=$?
      else
        rc=1
      fi
      ;;
    cpp)
      mkdir -p -- "$WORK/bin"
      local bin="$WORK/bin/witness_cpp"
      if (cd -- "$dir" && "${run_with_timeout[@]}" g++ -std=c++20 -O2 -o "$bin" "$target_real") </dev/null 2>&1; then
        (cd -- "$dir" && "${run_with_timeout[@]}" "$bin") </dev/null 2>&1
        rc=$?
      else
        rc=1
      fi
      ;;
    *)
      return 2
      ;;
  esac
  if [ "$rc" -eq "$w_expected" ]; then
    echo "shrincs-harness: witness kind=$w_kind entry=$w_entry exit=$rc expected=$w_expected (match)"
    return 0
  fi
  echo "shrincs-harness: witness kind=$w_kind entry=$w_entry exit=$rc expected=$w_expected (mismatch)"
  return 1
}

# 3. Dispatch by job_type.
case "$JOB_TYPE" in
  harness-untrusted)
    FAILED=0
    RAN=0
    for d in "${EVIDENCE_DIRS[@]}"; do
      [ -n "$d" ] || continue
      echo "===== shrincs-harness: begin $d ====="
      if [ ! -e "$SRC/$d" ] && [ ! -L "$SRC/$d" ]; then
        echo "===== shrincs-harness: end $d result=skip (no such dir) ====="
        continue
      fi
      real=$(realpath -e -- "$SRC/$d" 2>/dev/null) || real=""
      case "$real" in
        "$SRC_REAL"/*) ;;
        *)
          echo "===== shrincs-harness: end $d result=refused (path escapes the source tree) ====="
          FAILED=1
          continue
          ;;
      esac
      if [ ! -d "$real" ]; then
        echo "===== shrincs-harness: end $d result=refused (not a directory) ====="
        FAILED=1
        continue
      fi
      if [ -f "$real/witness.json" ] && [ ! -L "$real/witness.json" ]; then
        RAN=$((RAN + 1))
        run_witness "$real"
        rc=$?
        if [ "$rc" -eq 0 ]; then
          echo "===== shrincs-harness: end $d result=pass exit=0 ====="
        elif [ "$rc" -eq 2 ]; then
          echo "===== shrincs-harness: end $d result=refused (invalid witness.json) ====="
          FAILED=1
        else
          echo "===== shrincs-harness: end $d result=fail exit=$rc ====="
          FAILED=1
        fi
        continue
      fi
      if [ ! -e "$real/run.sh" ] && [ ! -L "$real/run.sh" ]; then
        echo "===== shrincs-harness: end $d result=skip (no run.sh) ====="
        continue
      fi
      script=$(realpath -e -- "$real/run.sh" 2>/dev/null) || script=""
      case "$script" in
        "$SRC_REAL"/*) ;;
        *)
          echo "===== shrincs-harness: end $d result=refused (run.sh escapes the source tree) ====="
          FAILED=1
          continue
          ;;
      esac
      RAN=$((RAN + 1))
      (cd -- "$real" && exec sh run.sh) </dev/null 2>&1
      rc=$?
      if [ "$rc" -eq 0 ]; then
        echo "===== shrincs-harness: end $d result=pass exit=0 ====="
      else
        echo "===== shrincs-harness: end $d result=fail exit=$rc ====="
        FAILED=1
      fi
    done

    echo "shrincs-harness: ran=$RAN failed=$FAILED"
    # A non-empty list where nothing ran is not a pass: the job proved nothing (status error, CONTRACT §6.6).
    if [ "$FAILED" = 0 ] && [ "$RAN" = 0 ] && [ "${#EVIDENCE_DIRS[@]}" -gt 0 ]; then
      echo "shrincs-harness: nothing ran (no evidence dir had a run.sh)"
      exit 5
    fi
    exit "$FAILED"
    ;;

  crosstest)
    # Bind crosstest to TVS vector sets only: adapters are not executed by this harness.
    case "$TARGET_OBJECT_ID" in
      ADP-*)
        echo "shrincs-harness: skipped (crosstest does not execute adapters; object=$TARGET_OBJECT_ID)"
        exit 6
        ;;
      TVS-*)
        if [[ ! "$TARGET_OBJECT_ID" =~ ^TVS-[0-9]+$ ]]; then
          echo "shrincs-harness: invalid crosstest target $TARGET_OBJECT_ID"
          exit 5
        fi
        ;;
      "")
        ;;
      *)
        echo "shrincs-harness: crosstest target $TARGET_OBJECT_ID is not a TVS vector set"
        exit 5
        ;;
    esac
    # Run the platform-baked verification script from the read-only /harness mount (never from the untrusted PR tree).
    RUNNER="$HARNESS_DIR/run_tvs.py"
    [ -f "$RUNNER" ] || { echo "shrincs-harness: missing read-only harness script $RUNNER"; exit 3; }
    VECTORS_ROOT="$SRC/crosstest/vectors"
    if [ -e "$VECTORS_ROOT" ] || [ -L "$VECTORS_ROOT" ]; then
      VECTORS_REAL=$(resolve_under_src "$VECTORS_ROOT") || {
        echo "shrincs-harness: refused (crosstest/vectors is a symlink or escapes the source tree)"
        exit 1
      }
      [ -d "$VECTORS_REAL" ] || { echo "shrincs-harness: refused (crosstest/vectors is not a directory)"; exit 1; }
    else
      echo "shrincs-harness: no TVS-* vector directories found"
      exit 5
    fi
    TARGETS=()
    for d in "$VECTORS_REAL"/TVS-*; do
      [ -e "$d" ] || [ -L "$d" ] || continue
      d_real=$(resolve_under_src "$d") || {
        echo "shrincs-harness: refused (crosstest target $d is a symlink or escapes the source tree)"
        exit 1
      }
      if [ -d "$d_real" ] && { [ -e "$d_real/vectors.jsonl" ] || [ -L "$d_real/vectors.jsonl" ]; }; then
        v_real=$(resolve_under_src "$d_real/vectors.jsonl") || {
          echo "shrincs-harness: refused ($d/vectors.jsonl is a symlink or escapes the source tree)"
          exit 1
        }
        [ -f "$v_real" ] && TARGETS+=("$d_real")
      fi
    done
    if [[ "$TARGET_OBJECT_ID" =~ ^TVS-[0-9]+$ ]]; then
      TARGET_DIR="$VECTORS_REAL/$TARGET_OBJECT_ID"
      if [ ! -e "$TARGET_DIR" ] && [ ! -L "$TARGET_DIR" ]; then
        echo "shrincs-harness: target $TARGET_OBJECT_ID has no vectors.jsonl"
        exit 5
      fi
      TARGET_REAL=$(resolve_under_src "$TARGET_DIR") || {
        echo "shrincs-harness: refused (target $TARGET_OBJECT_ID is a symlink or escapes the source tree)"
        exit 1
      }
      if [ ! -d "$TARGET_REAL" ] || { [ ! -e "$TARGET_REAL/vectors.jsonl" ] && [ ! -L "$TARGET_REAL/vectors.jsonl" ]; }; then
        echo "shrincs-harness: target $TARGET_OBJECT_ID has no vectors.jsonl"
        exit 5
      fi
      resolve_under_src "$TARGET_REAL/vectors.jsonl" >/dev/null || {
        echo "shrincs-harness: refused (target $TARGET_OBJECT_ID vectors.jsonl escapes the source tree)"
        exit 1
      }
      FOUND=0
      for d in "${TARGETS[@]}"; do
        if [ "$d" = "$TARGET_REAL" ]; then FOUND=1; fi
      done
      if [ "$FOUND" -ne 1 ]; then
        echo "shrincs-harness: target $TARGET_OBJECT_ID is not an executable vector directory"
        exit 5
      fi
      TARGETS=("$TARGET_REAL")
    fi
    if [ "${#TARGETS[@]}" -eq 0 ]; then
      echo "shrincs-harness: no TVS-* vector directories found"
      exit 5
    fi
    PIN_BIN="${SHRINCS_PIN_BIN_DIR:-/opt/shrincs/pins/bin}"
    HAS_BIN=0
    if [ -d "$PIN_BIN" ]; then
      for b in "$PIN_BIN"/*; do
        if [ -f "$b" ] && [ -x "$b" ]; then
          HAS_BIN=1
          break
        fi
      done
    fi
    if [ "$HAS_BIN" -eq 1 ]; then
      python3 -I "$RUNNER" --bin-dir "$PIN_BIN" "${TARGETS[@]}" 2>&1
      exit $?
    else
      # Validate vector schema for diagnostic logs, but NEVER report passed / exit 0 without executing pinned binaries.
      python3 -I "$RUNNER" --dry-run "${TARGETS[@]}" 2>&1 || exit 1
      echo "shrincs-harness: skipped (no executable pinned binaries in $PIN_BIN; dry-run schema check cannot attest execution)"
      exit 6
    fi
    ;;

  lean-build)
    # Run the platform-baked axiom checker from the read-only /harness mount (never from the untrusted PR tree)
    # and fail closed if it is missing.
    AXIOM_CHECK="$HARNESS_DIR/check-lean-axioms.py"
    [ -f "$AXIOM_CHECK" ] || { echo "shrincs-harness: missing read-only harness script $AXIOM_CHECK"; exit 3; }
    if [ ! -e "$SRC/proofs/lean" ] && [ ! -L "$SRC/proofs/lean" ]; then
      echo "shrincs-harness: missing proofs/lean"
      exit 3
    fi
    LEAN_DIR=$(resolve_under_src "$SRC/proofs/lean") || {
      echo "shrincs-harness: refused (proofs/lean is a symlink or escapes the source tree)"
      exit 1
    }
    [ -d "$LEAN_DIR" ] || { echo "shrincs-harness: refused (proofs/lean is not a directory)"; exit 1; }
    check_lakefiles "$LEAN_DIR" || exit 1
    if [ -e "$LEAN_DIR/.lake" ] || [ -L "$LEAN_DIR/.lake" ]; then
      echo "shrincs-harness: refused (untrusted PR must not contain pre-populated proofs/lean/.lake)"
      exit 1
    fi
    FAILED=0
    # Static scan over the FULL `$LEAN_DIR` tree before `lake build` so helper `.lean` files or symlinks
    # outside `review/` cannot smuggle axioms, `@[implemented_by]`, or `@[extern]`.
    python3 -I "$AXIOM_CHECK" --lean-dir "$LEAN_DIR" "$LEAN_DIR" 2>&1 || FAILED=1
    if command -v lake >/dev/null 2>&1; then
      (cd -- "$LEAN_DIR" && LAKE_NO_FETCH=1 lake build) </dev/null 2>&1 || FAILED=1
    else
      echo "shrincs-harness: lake toolchain not installed in container"
      FAILED=1
    fi
    # Dynamic `.olean` environment audit via `Lean.importModules` (`--run-lean`).
    LEAN_AUDIT_TARGET="$LEAN_DIR"
    if [ -d "$LEAN_DIR/review" ] && [ ! -L "$LEAN_DIR/review" ]; then
      LEAN_AUDIT_TARGET="$LEAN_DIR/review"
    fi
    python3 -I "$AXIOM_CHECK" --lean-dir "$LEAN_DIR" --run-lean "$LEAN_AUDIT_TARGET" 2>&1 || FAILED=1
    exit "$FAILED"
    ;;

  lean-check)
    # Isolated ChkVM verification: static scan + dynamic `--run-lean` without running `lake build`.
    AXIOM_CHECK="$HARNESS_DIR/check-lean-axioms.py"
    [ -f "$AXIOM_CHECK" ] || { echo "shrincs-harness: missing read-only harness script $AXIOM_CHECK"; exit 3; }
    if [ ! -e "$SRC/proofs/lean" ] && [ ! -L "$SRC/proofs/lean" ]; then
      echo "shrincs-harness: missing proofs/lean"
      exit 3
    fi
    LEAN_DIR=$(resolve_under_src "$SRC/proofs/lean") || {
      echo "shrincs-harness: refused (proofs/lean is a symlink or escapes the source tree)"
      exit 1
    }
    [ -d "$LEAN_DIR" ] || { echo "shrincs-harness: refused (proofs/lean is not a directory)"; exit 1; }
    check_lakefiles "$LEAN_DIR" || exit 1
    FAILED=0
    # Scan all non-.lake entries under `$LEAN_DIR` statically (including dotfiles; rejecting any symlinks).
    STATIC_TARGETS=()
    while IFS= read -r -d '' entry; do
      STATIC_TARGETS+=("$entry")
    done < <(find "$LEAN_DIR" -mindepth 1 -maxdepth 1 ! -name '.lake' -print0 | sort -z)
    if [ "${#STATIC_TARGETS[@]}" -gt 0 ]; then
      python3 -I "$AXIOM_CHECK" --lean-dir "$LEAN_DIR" "${STATIC_TARGETS[@]}" 2>&1 || FAILED=1
    fi
    LEAN_AUDIT_TARGET="$LEAN_DIR"
    if [ -d "$LEAN_DIR/review" ] && [ ! -L "$LEAN_DIR/review" ]; then
      LEAN_AUDIT_TARGET="$LEAN_DIR/review"
    fi
    python3 -I "$AXIOM_CHECK" --lean-dir "$LEAN_DIR" --run-lean "$LEAN_AUDIT_TARGET" 2>&1 || FAILED=1
    exit "$FAILED"
    ;;

  rocq-build)
    # Run the platform-baked Rocq axiom/kernel checker from the read-only /harness mount;
    # NEVER execute untrusted PR `flake.nix` (`nix build`).
    ROCQ_CHECK="$HARNESS_DIR/check-rocq-axioms.py"
    [ -f "$ROCQ_CHECK" ] || { echo "shrincs-harness: missing read-only harness script $ROCQ_CHECK"; exit 3; }
    if [ ! -e "$SRC/proofs/rocq" ] && [ ! -L "$SRC/proofs/rocq" ]; then
      echo "shrincs-harness: missing proofs/rocq"
      exit 3
    fi
    ROCQ_DIR=$(resolve_under_src "$SRC/proofs/rocq") || {
      echo "shrincs-harness: refused (proofs/rocq is a symlink or escapes the source tree)"
      exit 1
    }
    [ -d "$ROCQ_DIR" ] || { echo "shrincs-harness: refused (proofs/rocq is not a directory)"; exit 1; }
    FAILED=0
    # Static scan before compilation so build-time commands cannot tamper with files before inspection.
    # Never trust PR-supplied compiled Rocq binaries (.vo/.vos/.vok/.vio) (THREAT-MODEL T-18).
    PREBUILT_VO=$(find "$ROCQ_DIR" \( -name '*.vo' -o -name '*.vos' -o -name '*.vok' -o -name '*.vio' \) -print -quit)
    if [ -n "$PREBUILT_VO" ]; then
      echo "shrincs-harness: refused (pre-existing compiled Rocq artifact found in PR input: $PREBUILT_VO)"
      exit 1
    fi
    python3 -I "$ROCQ_CHECK" --rocq-dir "$ROCQ_DIR" "$ROCQ_DIR" 2>&1 || FAILED=1
    ROCQ_BIN=$(command -v rocq || true)
    COQC_BIN=$(command -v coqc || true)
    if [ -z "$ROCQ_BIN" ] && [ -z "$COQC_BIN" ]; then
      echo "shrincs-harness: neither rocq nor coqc toolchain installed in container"
      exit 1
    fi
    RAN=0
    while IFS= read -r -d '' vf; do
      if ! resolve_under_src "$vf" >/dev/null; then
        echo "shrincs-harness: refused ($vf is a symlink or escapes the source tree)"
        FAILED=1
        continue
      fi
      RAN=$((RAN + 1))
      if [ -n "$ROCQ_BIN" ]; then
        (cd -- "$ROCQ_DIR" && "$ROCQ_BIN" compile -Q "$ROCQ_DIR" "" "$vf") </dev/null 2>&1 || FAILED=1
      else
        (cd -- "$ROCQ_DIR" && "$COQC_BIN" -Q "$ROCQ_DIR" "" "$vf") </dev/null 2>&1 || FAILED=1
      fi
    done < <(find "$ROCQ_DIR" -name '*.v' -print0 | sort -z)
    if [ "$RAN" -eq 0 ]; then
      echo "shrincs-harness: no .v files found in proofs/rocq"
      exit 5
    fi
    # Dynamic kernel (`rocqchk`/`coqchk`) + `Print Assumptions` check.
    python3 -I "$ROCQ_CHECK" --rocq-dir "$ROCQ_DIR" --run-rocq "$ROCQ_DIR" 2>&1 || FAILED=1
    exit "$FAILED"
    ;;

  rocq-check)
    # Isolated ChkVM verification (T-18): reject PR-supplied .vo binaries, compile .v fresh from source in the
    # isolated container, then run static scan + `rocqchk`/`coqchk` + `Print Assumptions`.
    ROCQ_CHECK="$HARNESS_DIR/check-rocq-axioms.py"
    [ -f "$ROCQ_CHECK" ] || { echo "shrincs-harness: missing read-only harness script $ROCQ_CHECK"; exit 3; }
    if [ ! -e "$SRC/proofs/rocq" ] && [ ! -L "$SRC/proofs/rocq" ]; then
      echo "shrincs-harness: missing proofs/rocq"
      exit 3
    fi
    ROCQ_DIR=$(resolve_under_src "$SRC/proofs/rocq") || {
      echo "shrincs-harness: refused (proofs/rocq is a symlink or escapes the source tree)"
      exit 1
    }
    [ -d "$ROCQ_DIR" ] || { echo "shrincs-harness: refused (proofs/rocq is not a directory)"; exit 1; }
    PREBUILT_VO=$(find "$ROCQ_DIR" \( -name '*.vo' -o -name '*.vos' -o -name '*.vok' -o -name '*.vio' \) -print -quit)
    if [ -n "$PREBUILT_VO" ]; then
      echo "shrincs-harness: refused (pre-existing compiled Rocq artifact found in PR input: $PREBUILT_VO)"
      exit 1
    fi
    FAILED=0
    python3 -I "$ROCQ_CHECK" --rocq-dir "$ROCQ_DIR" "$ROCQ_DIR" 2>&1 || FAILED=1
    ROCQ_BIN=$(command -v rocq || true)
    COQC_BIN=$(command -v coqc || true)
    if [ -z "$ROCQ_BIN" ] && [ -z "$COQC_BIN" ]; then
      echo "shrincs-harness: neither rocq nor coqc toolchain installed in container"
      exit 1
    fi
    RAN=0
    while IFS= read -r -d '' vf; do
      if ! resolve_under_src "$vf" >/dev/null; then
        echo "shrincs-harness: refused ($vf is a symlink or escapes the source tree)"
        FAILED=1
        continue
      fi
      RAN=$((RAN + 1))
      if [ -n "$ROCQ_BIN" ]; then
        (cd -- "$ROCQ_DIR" && "$ROCQ_BIN" compile -Q "$ROCQ_DIR" "" "$vf") </dev/null 2>&1 || FAILED=1
      else
        (cd -- "$ROCQ_DIR" && "$COQC_BIN" -Q "$ROCQ_DIR" "" "$vf") </dev/null 2>&1 || FAILED=1
      fi
    done < <(find "$ROCQ_DIR" -name '*.v' -print0 | sort -z)
    if [ "$RAN" -eq 0 ]; then
      echo "shrincs-harness: no .v files found in proofs/rocq"
      exit 5
    fi
    python3 -I "$ROCQ_CHECK" --rocq-dir "$ROCQ_DIR" --run-rocq "$ROCQ_DIR" 2>&1 || FAILED=1
    exit "$FAILED"
    ;;

  *)
    echo "shrincs-harness: unsupported job_type $JOB_TYPE"
    exit 4
    ;;
esac
