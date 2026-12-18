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
#   - lean-build:        runs read-only `/harness/check-lean-axioms.py` (static + `--run-lean`) + offline `lake build`
#   - rocq-build:        runs offline Nix/Rocq check against pinned `PIN-R4-libshrincs` in `proofs/rocq`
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
ALLOWED_TYPES = {"harness-untrusted", "crosstest", "lean-build", "rocq-build"}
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

run_witness() {
  local dir="$1"
  local wfile="$dir/witness.json"
  local parsed
  parsed=$(python3 -I - "$wfile" <<'PY'
import json, re, sys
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
    if not isinstance(entry, str) or not entry or len(entry) > 256 or entry.startswith("/") or "\\" in entry or "//" in entry:
        sys.exit(1)
    if any(seg in ("", ".", "..") for seg in entry.split("/")):
        sys.exit(1)
    if not isinstance(pins, list) or not all(isinstance(p, str) for p in pins):
        sys.exit(1)
    if isinstance(exp, bool) or not isinstance(exp, int) or not 0 <= exp <= 255:
        sys.exit(1)
    if isinstance(tsec, bool) or not isinstance(tsec, int) or not 1 <= tsec <= 600:
        sys.exit(1)
    print(f"{kind}\t{entry}\t{exp}\t{tsec}")
except Exception:
    sys.exit(1)
PY
  ) || return 2
  IFS=$'\t' read -r w_kind w_entry w_expected w_timeout <<<"$parsed"
  local target_real
  target_real=$(realpath -e -- "$dir/$w_entry" 2>/dev/null) || return 2
  case "$target_real" in
    "$dir"/*) ;;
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
    TARGETS=()
    for d in "$SRC"/crosstest/vectors/TVS-*; do
      [ -d "$d" ] && [ -f "$d/vectors.jsonl" ] && TARGETS+=("$d")
    done
    if [[ "$TARGET_OBJECT_ID" =~ ^TVS-[0-9]+$ ]]; then
      TARGET_DIR="$SRC/crosstest/vectors/$TARGET_OBJECT_ID"
      if [ ! -d "$TARGET_DIR" ] || [ ! -f "$TARGET_DIR/vectors.jsonl" ]; then
        echo "shrincs-harness: target $TARGET_OBJECT_ID has no vectors.jsonl"
        exit 5
      fi
      FOUND=0
      for d in "${TARGETS[@]}"; do
        if [ "$d" = "$TARGET_DIR" ]; then FOUND=1; fi
      done
      if [ "$FOUND" -ne 1 ]; then
        echo "shrincs-harness: target $TARGET_OBJECT_ID is not an executable vector directory"
        exit 5
      fi
      TARGETS=("$TARGET_DIR")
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
    LEAN_DIR="$SRC/proofs/lean"
    [ -d "$LEAN_DIR" ] || { echo "shrincs-harness: missing proofs/lean"; exit 3; }
    FAILED=0
    # Static scan before `lake build` so build-time code cannot tamper with source files before inspection.
    python3 -I "$AXIOM_CHECK" --lean-dir "$LEAN_DIR" "$LEAN_DIR/review" 2>&1 || FAILED=1
    if command -v lake >/dev/null 2>&1; then
      (cd -- "$LEAN_DIR" && LAKE_NO_FETCH=1 lake build) </dev/null 2>&1 || FAILED=1
    else
      echo "shrincs-harness: lake toolchain not installed in container"
      FAILED=1
    fi
    # Dynamic `#print axioms` check against compiled `.olean` outputs via `--run-lean`.
    python3 -I "$AXIOM_CHECK" --lean-dir "$LEAN_DIR" --run-lean "$LEAN_DIR/review" 2>&1 || FAILED=1
    exit "$FAILED"
    ;;

  rocq-build)
    ROCQ_DIR="$SRC/proofs/rocq"
    [ -d "$ROCQ_DIR" ] || { echo "shrincs-harness: missing proofs/rocq"; exit 3; }
    if [ -f "$ROCQ_DIR/flake.nix" ] && command -v nix >/dev/null 2>&1; then
      (cd -- "$ROCQ_DIR" && nix build --offline --no-link) </dev/null 2>&1
      exit $?
    fi
    COQC=$(command -v rocq || command -v coqc || true)
    if [ -z "$COQC" ]; then
      echo "shrincs-harness: neither nix nor rocq/coqc toolchain installed in container"
      exit 1
    fi
    FAILED=0
    RAN=0
    while IFS= read -r -d '' vf; do
      RAN=$((RAN + 1))
      (cd -- "$ROCQ_DIR" && "$COQC" "$vf") </dev/null 2>&1 || FAILED=1
    done < <(find "$ROCQ_DIR" -type f -name '*.v' -print0 | sort -z)
    if [ "$RAN" -eq 0 ]; then
      echo "shrincs-harness: no .v files found in proofs/rocq"
      exit 5
    fi
    exit "$FAILED"
    ;;

  *)
    echo "shrincs-harness: unsupported job_type $JOB_TYPE"
    exit 4
    ;;
esac
