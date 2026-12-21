#!/usr/bin/env bash
# Build the site from fixture content + fixture API snapshot into site/dist-e2e (used by playwright).
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${E2E_SKIP_BUILD:-}" == "1" && -f site/dist-e2e/index.html ]]; then
  exit 0
fi
export CONTENT_ROOT="$PWD/tests/fixtures/content"
export API_SNAPSHOT="$PWD/tests/fixtures/api-snapshot.json"
export SITE_OUT_DIR="dist-e2e"
(cd site && node node_modules/.bin/astro build --outDir dist-e2e >/dev/null)
bun -e 'import { writeSsrAssetsManifest } from "./scripts/site/build.ts"; writeSsrAssetsManifest("site/dist-e2e");'
