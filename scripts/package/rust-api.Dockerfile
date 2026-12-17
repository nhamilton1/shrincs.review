# The build of bin/shrincs-api (scripts/package/rust-api.ts). Everything that shapes the result has a version here: the compiler by
# the digest of its image, the C cross compiler and its libraries by package version, the crates by Cargo.lock. glibc is 2.36, older
# than the one of the host (Ubuntu 24.04: 2.39). The context holds only the files that cargo reads, at their paths in the repository:
# rust-api/ and the few files outside it that the program embeds (rustSourceFiles in host.ts).
FROM rust:1.95-bookworm@sha256:6258907abe69656e41cd992e0b705cdcfabcbbe3db374f92ed2d47121282d4a1 AS build
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
    gcc-aarch64-linux-gnu=4:12.2.0-3 g++-aarch64-linux-gnu=4:12.2.0-3 gcc-12-aarch64-linux-gnu=12.2.0-14cross1 g++-12-aarch64-linux-gnu=12.2.0-14cross1 \
    binutils-aarch64-linux-gnu=2.40-2 libc6-dev-arm64-cross=2.36-8cross1 libstdc++-12-dev-arm64-cross=12.2.0-14cross1 linux-libc-dev-arm64-cross=6.1.4-1cross1 > /dev/null \
  && rustup target add aarch64-unknown-linux-gnu
# mimalloc writes the time of its build into the program; the C compiler takes it from here.
ENV SOURCE_DATE_EPOCH=0
ENV CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
    CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++ AR_aarch64_unknown_linux_gnu=aarch64-linux-gnu-ar
WORKDIR /build
COPY . .
WORKDIR /build/rust-api
ARG TARGET SOURCE
# The mark lets the packager see which sources the program was made of. Function names stay in it, for backtraces.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    SHRINCS_API_SOURCE_MARK="shrincs-api:source=$SOURCE;" cargo build --release --locked --bin shrincs-api --target "$TARGET" --config 'profile.release.strip="debuginfo"' \
  && cp "target/$TARGET/release/shrincs-api" /shrincs-api

FROM scratch
COPY --from=build /shrincs-api /
