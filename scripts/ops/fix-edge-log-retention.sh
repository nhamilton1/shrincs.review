#!/usr/bin/env bash
# Billing-cost remediation: cap Lambda@Edge logs and remove the orphan broker-mirror log group.
#
# Lambda@Edge creates /aws/lambda/us-east-1.shrincs-review-edge-not-found in every regional edge
# cache region it serves, with no retention (infinite). The OpenTofu web-host module manages only
# us-east-1. This script fills in missing retention across all Lambda@Edge commercial regions and
# deletes the orphan /aws/lambda/shrincs-review-broker-mirror log group in us-east-1 when no Lambda
# of that name exists.
#
# Default mode is --dry-run (read-only). Mutations require --apply.
#
# Usage:
#   scripts/ops/fix-edge-log-retention.sh [--dry-run | --apply] \
#     [--profile NAME] [--account ID] [--retention-days N]
#
# Options:
#   --dry-run             Inspect only; print the commands that would run (default).
#   --apply               Apply put-retention-policy and delete-log-group changes.
#   --profile NAME        AWS CLI profile (defaults to $AWS_PROFILE / CLI default chain).
#   --account ID          Require caller AWS account ID to match ID before scanning/mutating.
#   --retention-days N    CloudWatch Logs retention in days (default: 30; must be a valid CW value).
#   -h, --help            Show this help.
set -euo pipefail

APPLY=0
PROFILE=""
EXPECTED_ACCOUNT=""
RETENTION_DAYS=30

EDGE_LOG_GROUP="/aws/lambda/us-east-1.shrincs-review-edge-not-found"
# All 13 commercial AWS Lambda@Edge regional edge cache log regions plus ca-central-1.
EDGE_REGIONS=(
  us-east-1
  us-east-2
  us-west-1
  us-west-2
  eu-west-1
  eu-west-2
  eu-central-1
  ap-south-1
  ap-northeast-1
  ap-northeast-2
  ap-southeast-1
  ap-southeast-2
  ca-central-1
  sa-east-1
)

ORPHAN_REGION="us-east-1"
ORPHAN_LOG_GROUP="/aws/lambda/shrincs-review-broker-mirror"
ORPHAN_FUNCTION="shrincs-review-broker-mirror"

usage() {
  cat <<'EOF'
Usage:
  scripts/ops/fix-edge-log-retention.sh [--dry-run | --apply] \
    [--profile NAME] [--account ID] [--retention-days N]

Options:
  --dry-run             Inspect only; print the commands that would run (default).
  --apply               Apply put-retention-policy and delete-log-group changes.
  --profile NAME        AWS CLI profile (defaults to $AWS_PROFILE / CLI default chain).
  --account ID          Require caller AWS account ID to match ID before scanning/mutating.
  --retention-days N    CloudWatch Logs retention in days (default: 30; valid CW retention value).
  -h, --help            Show this help.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply)
      APPLY=1
      shift
      ;;
    --dry-run)
      APPLY=0
      shift
      ;;
    --profile)
      [[ $# -ge 2 && -n "$2" ]] || { echo "ERROR: --profile requires a value" >&2; exit 2; }
      PROFILE="$2"
      shift 2
      ;;
    --profile=*)
      PROFILE="${1#--profile=}"
      [[ -n "$PROFILE" ]] || { echo "ERROR: --profile requires a value" >&2; exit 2; }
      shift
      ;;
    --account)
      [[ $# -ge 2 && -n "$2" ]] || { echo "ERROR: --account requires a value" >&2; exit 2; }
      EXPECTED_ACCOUNT="$2"
      shift 2
      ;;
    --account=*)
      EXPECTED_ACCOUNT="${1#--account=}"
      [[ -n "$EXPECTED_ACCOUNT" ]] || { echo "ERROR: --account requires a value" >&2; exit 2; }
      shift
      ;;
    --retention-days)
      [[ $# -ge 2 && -n "$2" ]] || { echo "ERROR: --retention-days requires a value" >&2; exit 2; }
      RETENTION_DAYS="$2"
      shift 2
      ;;
    --retention-days=*)
      RETENTION_DAYS="${1#--retention-days=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$RETENTION_DAYS" in
  1|3|5|7|14|30|60|90|120|150|180|365|400|545|731|1096|1827|2192|2557|2922|3288|3653) ;;
  *)
    echo "ERROR: --retention-days must be a valid CloudWatch Logs retention value (e.g. 7, 14, 30, 60, 90; got: $RETENTION_DAYS)" >&2
    exit 2
    ;;
esac

if [[ -n "$EXPECTED_ACCOUNT" && ! "$EXPECTED_ACCOUNT" =~ ^[0-9]{12}$ ]]; then
  echo "ERROR: --account must be a 12-digit AWS account ID (got: $EXPECTED_ACCOUNT)" >&2
  exit 2
fi

AWS=(aws)
AWS_DISPLAY="aws"
if [[ -n "$PROFILE" ]]; then
  AWS+=(--profile "$PROFILE")
  AWS_DISPLAY="aws --profile $PROFILE"
fi

if ! command -v aws >/dev/null 2>&1; then
  echo "ERROR: aws CLI not found in PATH" >&2
  exit 127
fi

ERR_FILE="$(mktemp "${TMPDIR:-/tmp}/fix-edge-log-retention.XXXXXX")"
trap 'rm -f "$ERR_FILE"' EXIT

if ! CALLER_ACCOUNT="$("${AWS[@]}" sts get-caller-identity --query Account --output text 2>"$ERR_FILE")"; then
  echo "ERROR: cannot verify AWS caller identity: $(tr '\n' ' ' <"$ERR_FILE")" >&2
  exit 1
fi
if [[ -n "$EXPECTED_ACCOUNT" && "$CALLER_ACCOUNT" != "$EXPECTED_ACCOUNT" ]]; then
  echo "ERROR: caller account $CALLER_ACCOUNT does not match expected --account $EXPECTED_ACCOUNT; aborting" >&2
  exit 2
fi

if [[ "$APPLY" -eq 1 ]]; then
  MODE="APPLY"
else
  MODE="DRY-RUN"
fi

missing_count=0
set_count=0
already_ok=0
region_errors=0
orphan_actions=0
orphan_errors=0

echo "== fix-edge-log-retention: mode=$MODE account=$CALLER_ACCOUNT profile=${PROFILE:-<default>} retention=${RETENTION_DAYS}d =="

echo
echo "== Lambda@Edge logs: $EDGE_LOG_GROUP (${#EDGE_REGIONS[@]} regions) =="
for region in "${EDGE_REGIONS[@]}"; do
  if ! count="$("${AWS[@]}" --region "$region" logs describe-log-groups \
      --log-group-name-prefix "$EDGE_LOG_GROUP" \
      --query "length(logGroups[?logGroupName=='$EDGE_LOG_GROUP'])" \
      --output text 2>"$ERR_FILE")"; then
    echo "[warn] $region: cannot describe log groups: $(tr '\n' ' ' <"$ERR_FILE")" >&2
    region_errors=$((region_errors + 1))
    continue
  fi

  if [[ "$count" == "0" ]]; then
    echo "[absent] $region: $EDGE_LOG_GROUP does not exist; nothing to do"
    continue
  fi

  if ! retention="$("${AWS[@]}" --region "$region" logs describe-log-groups \
      --log-group-name-prefix "$EDGE_LOG_GROUP" \
      --query "logGroups[?logGroupName=='$EDGE_LOG_GROUP'].retentionInDays | [0]" \
      --output text 2>"$ERR_FILE")"; then
    echo "[warn] $region: cannot read retention: $(tr '\n' ' ' <"$ERR_FILE")" >&2
    region_errors=$((region_errors + 1))
    continue
  fi

  if [[ "$retention" == "None" || -z "$retention" ]]; then
    missing_count=$((missing_count + 1))
    if [[ "$APPLY" -eq 1 ]]; then
      if "${AWS[@]}" --region "$region" logs put-retention-policy \
          --log-group-name "$EDGE_LOG_GROUP" \
          --retention-in-days "$RETENTION_DAYS"; then
        echo "[set] $region: $EDGE_LOG_GROUP retention -> ${RETENTION_DAYS} days"
        set_count=$((set_count + 1))
      else
        echo "[error] $region: failed to set retention on $EDGE_LOG_GROUP" >&2
        region_errors=$((region_errors + 1))
      fi
    else
      echo "[missing] $region: $EDGE_LOG_GROUP retention is unset (infinite)"
      echo "  [dry-run] would run: $AWS_DISPLAY --region $region logs put-retention-policy --log-group-name $EDGE_LOG_GROUP --retention-in-days $RETENTION_DAYS"
    fi
  else
    already_ok=$((already_ok + 1))
    echo "[ok] $region: $EDGE_LOG_GROUP retention=${retention} days"
  fi
done

echo
echo "== Orphan broker-mirror log group: $ORPHAN_LOG_GROUP ($ORPHAN_REGION) =="
if ! orphan_count="$("${AWS[@]}" --region "$ORPHAN_REGION" logs describe-log-groups \
    --log-group-name-prefix "$ORPHAN_LOG_GROUP" \
    --query "length(logGroups[?logGroupName=='$ORPHAN_LOG_GROUP'])" \
    --output text 2>"$ERR_FILE")"; then
  echo "[warn] $ORPHAN_REGION: cannot describe log groups: $(tr '\n' ' ' <"$ERR_FILE")" >&2
  orphan_errors=$((orphan_errors + 1))
elif [[ "$orphan_count" == "0" ]]; then
  echo "[absent] $ORPHAN_LOG_GROUP does not exist; nothing to do"
else
  fn_state="unknown"
  fn_error=""
  if fn_name="$("${AWS[@]}" --region "$ORPHAN_REGION" lambda get-function \
      --function-name "$ORPHAN_FUNCTION" \
      --query 'Configuration.FunctionName' \
      --output text 2>&1)"; then
    fn_state="present"
  else
    case "$fn_name" in
      *ResourceNotFoundException*) fn_state="absent" ;;
      *) fn_state="unknown"; fn_error="$fn_name" ;;
    esac
  fi

  case "$fn_state" in
    present)
      echo "[skip] Lambda function $ORPHAN_FUNCTION exists in $ORPHAN_REGION; refusing to delete its log group"
      ;;
    unknown)
      echo "[error] cannot verify whether Lambda function $ORPHAN_FUNCTION exists; refusing to delete the log group: $fn_error" >&2
      orphan_errors=$((orphan_errors + 1))
      ;;
    absent)
      orphan_actions=$((orphan_actions + 1))
      echo "[orphan] $ORPHAN_LOG_GROUP exists and no Lambda function named $ORPHAN_FUNCTION exists in $ORPHAN_REGION"
      if [[ "$APPLY" -eq 1 ]]; then
        if "${AWS[@]}" --region "$ORPHAN_REGION" logs delete-log-group \
            --log-group-name "$ORPHAN_LOG_GROUP"; then
          echo "[deleted] $ORPHAN_REGION: $ORPHAN_LOG_GROUP"
        else
          echo "[error] $ORPHAN_REGION: failed to delete $ORPHAN_LOG_GROUP" >&2
          orphan_errors=$((orphan_errors + 1))
        fi
      else
        echo "  [dry-run] would run: $AWS_DISPLAY --region $ORPHAN_REGION logs delete-log-group --log-group-name $ORPHAN_LOG_GROUP"
      fi
      ;;
  esac
fi

echo
if [[ "$APPLY" -eq 1 ]]; then
  echo "Summary (apply): edge missing=$missing_count set=$set_count already_ok=$already_ok region_errors=$region_errors; orphan_present_actions=$orphan_actions orphan_errors=$orphan_errors"
else
  echo "Summary (dry-run): edge missing=$missing_count already_ok=$already_ok region_errors=$region_errors; orphan_would_delete=$orphan_actions orphan_errors=$orphan_errors"
  echo "No changes made. Re-run with --apply to mutate CloudWatch Logs."
fi

if [[ "$region_errors" -gt 0 || "$orphan_errors" -gt 0 ]]; then
  exit 1
fi
