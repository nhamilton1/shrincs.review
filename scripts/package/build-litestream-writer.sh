#!/bin/bash
# Build once on a trusted builder. Only the pinned Linux ARM64 binary enters the cache.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
repo=$PWD
source_repo=${1:?Pass a local Litestream clone containing the pinned v0.3.13 commit}
pin() { bun -e 'console.log(require("./infra/host/pins.json").litestream_writer[process.argv[1]])' "$1"; }
commit=$(pin source_commit)
version=$(pin version)
digest=$(pin sha256)
[[ $commit =~ ^[0-9a-f]{40}$ && $digest =~ ^[0-9a-f]{64}$ && $version =~ ^v[0-9a-z.-]+$ ]]
[[ $(go version) == "go version go1.23.6 "* && $(zig version) == 0.15.2 ]]
cache=$repo/dist/cache
mkdir -p "$cache"
work=$(mktemp -d "$cache/build-writer.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
git -C "$source_repo" archive "$commit" | tar -xf - -C "$work"
cd "$work"
# Isolate git apply from the enclosing release checkout.
git init --quiet
git apply --unidiff-zero "$repo/scripts/package/litestream-passive.patch"
go test -mod=readonly -run '^TestPassiveCheckpointWriter$' -count=1 .
CGO_ENABLED=1 GOOS=linux GOARCH=arm64 CGO_CFLAGS='-O2 -g -D_LARGEFILE64_SOURCE' \
  CC='zig cc -target aarch64-linux-musl' \
  go build -trimpath -buildvcs=false -tags osusergo,netgo,sqlite_omit_load_extension \
  -ldflags "-s -w -linkmode external -extldflags -static -X main.Version=$version" \
  -o writer ./cmd/litestream
echo "$digest  writer" | shasum -a 256 -c -
mv writer "$cache/litestream-writer-$digest"
echo "Verified $cache/litestream-writer-$digest"
