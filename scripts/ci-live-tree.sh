#!/usr/bin/env bash
# The working tree already has the build inputs. Restore just the excluded record
# directories while Actions sets up the runtimes. A pipe carries the exit status
# across steps: none of the consumers may run on a partial tree.
set -euo pipefail
pipe="$RUNNER_TEMP/live-checkout"
log="$RUNNER_TEMP/live-checkout.log"
checkout() {
  if [[ "$PACK_HIT" != true ]]; then
    # A cold partial clone would otherwise request 200,000 blobs by ID.
    git fetch --refetch --no-filter --no-tags --depth=1 origin "$GITHUB_SHA"
  elif [[ $(git config --get remote.origin.partialclonefilter 2>/dev/null || true) == tree:0 ]]; then
    # Prefetch HEAD's trees in one round-trip so read-tree never triggers per-tree promisor fetches.
    git fetch --refetch --no-tags --quiet --depth=1 --filter=blob:none origin "$(git rev-parse HEAD)"
  fi
  # Keep record writes off the volume being used for dependency installation.
  # A linked checkout also keeps the live tests' git grep on the complete tree.
  root=$PWD
  if [[ -d /dev/shm && $(df -B1 --output=avail /dev/shm | tail -1) -gt 3221225472 ]]; then
    root=$(mktemp -d /dev/shm/records.XXXXXXXX)
    git worktree add --detach --no-checkout "$root" HEAD
    git -C "$root" -c core.sparseCheckout=false -c checkout.workers=0 read-tree --reset -u HEAD
  else
    git -c checkout.workers=0 sparse-checkout disable
  fi
  echo "$root" > "$RUNNER_TEMP/live-root"
}
case "$1" in
  start)
    mkfifo "$pipe"
    (
      trap 'echo "$?" > "$pipe"' EXIT
      checkout
    ) > "$log" 2>&1 < /dev/null &
    ;;
  finish)
    result=$(timeout 180 cat "$pipe") || { cat "$log"; exit 1; }
    cat "$log"
    [[ "$result" == 0 ]]
    if [[ "${2:-}" == unit ]]; then
      root=$(cat "$RUNNER_TEMP/live-root")
      if [[ "$root" != "$PWD" ]]; then
        for dir in . checker site infra/lambdas; do
          if [[ -d "$dir/node_modules" ]]; then ln -s "$PWD/$dir/node_modules" "$root/$dir/node_modules"; fi
        done
      fi
      echo "LIVE_ROOT=$root" >> "$GITHUB_ENV"
    fi
    ;;
  *) exit 2 ;;
esac
