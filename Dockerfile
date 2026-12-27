# `source` builds the engine from its tag instead of taking its release.
ARG ENGINE_FROM=patched
ARG ENGINE_VERSION=v1.2.12
ARG ENGINE_PATCH_BASE_COMMIT=b0dbbcfd042c028ff6d059e88fd93d0676f1527c
ARG ENGINE_PATCH_BASE_TREE=1b1fc2d5b4478c81fb550bf1ca063a0fa70ae20b
ARG ENGINE_PATCH_OPTIMIZATION_COMMIT=40949698b3e97644a61c01196e697802b5303778
ARG ENGINE_PATCH_OPTIMIZATION_TREE=78d3e46b31b4e0cd3ec1df74163b233c65c35fda
ARG ENGINE_PATCH_INTERMEDIATE_TREE=129f23026eb8a9cc901b819acabfab1da6eb5fa4
ARG ENGINE_PATCH_FINAL_COMMIT=4066184a882be237ae96af9035fa30705ee9c32c
ARG ENGINE_PATCH_FINAL_TREE=bb082c7f026aa6f341145335c2a630e92ff9b761
ARG ENGINE_PATCH_1_SHA256=90b7aac286eb07a634d238918b77a77ee7f9b99a1ff7de5b02c77a4f932649e2
ARG ENGINE_PATCH_2_SHA256=66ca86166310f9be05adf1aa518304ba766b57147db83c4166034cb6b6cf9792
ARG ENGINE_PATCH_3_SHA256=c5f6c233e8aed97873699736147d4ebad0d6b7136ab8bee3e032441f481a787f
ARG ENGINE_BUILDER_IMAGE=docker.io/library/rust:1.99-slim-trixie
ARG ENGINE_BUILD_PROFILE=standard

FROM docker.io/library/node:24.18.1-slim AS base

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

FROM base AS builder
ARG ENGINE_FROM
ARG ENGINE_BUILD_PROFILE
RUN case "$ENGINE_BUILD_PROFILE:$ENGINE_FROM" in \
    standard:*) ;; \
    antigravity-n1:patched) ;; \
    *) echo "antigravity-n1 requires ENGINE_FROM=patched; invalid profile/source selection" && exit 1 ;; \
  esac

WORKDIR /build

# Build toolchain for native addons that lack prebuilt binaries on this platform,
# compiled with node-gyp (Python + a C/C++ toolchain). These tools live only in
# the builder/runtime stages; the final distroless image just copies the
# already-compiled .node binaries, so it stays clean.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

# Copy LICENSE file.
COPY LICENSE ./

# Copy the relevant package.json and package-lock.json files.
COPY package*.json ./
COPY packages/server/package*.json ./packages/server/
COPY packages/core/package*.json ./packages/core/
COPY packages/frontend/package*.json ./packages/frontend/
COPY packages/ui/package*.json ./packages/ui/
COPY packages/web/package*.json ./packages/web/
COPY pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY pnpm-lock.yaml ./pnpm-lock.yaml
COPY patches ./patches

# Install dependencies.
RUN pnpm install --frozen-lockfile

# Copy source files.
COPY tsconfig.*json ./

COPY packages/server ./packages/server
COPY packages/core ./packages/core
COPY packages/frontend ./packages/frontend
COPY packages/ui ./packages/ui
COPY packages/web ./packages/web
COPY scripts ./scripts
COPY resources ./resources

# Generate metadata exactly once for the requested image channel, then build
# packages without the root build script overwriting it with stable defaults.
ARG AIOSTREAMS_BUILD_CHANNEL=stable
ARG AIOSTREAMS_BUILD_REF=
ARG AIOSTREAMS_BUILD_COMMIT=
RUN rm -rf packages/*/dist \
  && find . -name "*.tsbuildinfo" -delete \
  && node scripts/generateMetadata.cjs \
    "--channel=${AIOSTREAMS_BUILD_CHANNEL}" \
    "--ref=${AIOSTREAMS_BUILD_REF}" \
    "--commit=${AIOSTREAMS_BUILD_COMMIT}" \
  && pnpm run build:packages

# Remove development dependencies.
RUN rm -rf node_modules
RUN rm -rf packages/core/node_modules
RUN rm -rf packages/server/node_modules
RUN rm -rf packages/frontend/node_modules
RUN rm -rf packages/ui/node_modules
RUN rm -rf packages/web/node_modules

RUN pnpm install --prod --frozen-lockfile


FROM builder AS runtime
WORKDIR /runtime

# Copy the built files from the builder.
# The package.json files must be copied as well for NPM workspace symlinks between local packages to work.
COPY --from=builder /build/package*.json /build/LICENSE ./
COPY --from=builder /build/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder /build/pnpm-lock.yaml ./pnpm-lock.yaml
COPY --from=builder /build/patches ./patches

COPY --from=builder /build/packages/core/package.*json ./packages/core/
COPY --from=builder /build/packages/server/package.*json ./packages/server/

COPY --from=builder /build/packages/core/dist ./packages/core/dist
COPY --from=builder /build/packages/frontend/dist ./packages/frontend/dist
COPY --from=builder /build/packages/web/dist ./packages/web/dist
COPY --from=builder /build/packages/server/dist ./packages/server/dist
COPY --from=builder /build/packages/server/src/static ./packages/server/dist/static

COPY --from=builder /build/resources ./resources
COPY --from=builder /build/scripts ./scripts

COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/packages/core/node_modules ./packages/core/node_modules
COPY --from=builder /build/packages/server/node_modules ./packages/server/node_modules


# Static, so it runs in the distroless image; cross-compiled, not emulated.
FROM --platform=$BUILDPLATFORM docker.io/library/golang:1.26-alpine AS impersonate
ARG TARGETOS
ARG TARGETARCH
ARG IMPERSONATE_VERSION=v0.1.3
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
  go install -trimpath -ldflags="-s -w" github.com/AIOStreams/impersonate/cmd/impersonate@${IMPERSONATE_VERSION} \
  && cp "$(find /go/bin -name impersonate -type f | head -n 1)" /impersonate

# Linked to glibc, so the preloaded mimalloc applies.
FROM --platform=$BUILDPLATFORM docker.io/library/debian:13-slim AS engine-release
ARG TARGETARCH
ARG ENGINE_VERSION
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && base="https://github.com/AIOStreams/engine/releases/download/${ENGINE_VERSION}" \
  && asset="aiostreams-engine-linux-${TARGETARCH}.tar.gz" \
  && cd /tmp \
  && curl -fsSLO "$base/$asset" \
  && curl -fsSLO "$base/SHA256SUMS" \
  && grep " $asset\$" SHA256SUMS | sha256sum -c - \
  && mkdir -p /out/bin \
  && tar -xzf "$asset" -C /out/bin aiostreams-engine \
  && mkdir -p /out/share \
  && binary_sha="$(sha256sum /out/bin/aiostreams-engine | cut -d' ' -f1)" \
  && printf '{"engine_version":"%s","source":"official-release","binary_sha256":"%s"}\n' \
    "$ENGINE_VERSION" "$binary_sha" > /out/share/engine-build-info.json

# Against the runtime image's glibc; cross-compiled, not emulated.
FROM --platform=$BUILDPLATFORM docker.io/library/rust:1.99-slim-trixie AS engine-source
ARG TARGETARCH
ARG ENGINE_VERSION
ENV CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
  CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc \
  CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++ \
  CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc \
  CC_x86_64_unknown_linux_gnu=x86_64-linux-gnu-gcc \
  CXX_x86_64_unknown_linux_gnu=x86_64-linux-gnu-g++ \
  CARGO_BUILD_JOBS=2 \
  CARGO_PROFILE_RELEASE_DEBUG=0 \
  CARGO_PROFILE_RELEASE_STRIP=true
RUN case "$TARGETARCH" in \
    amd64) target=x86_64-unknown-linux-gnu; packages="gcc-x86-64-linux-gnu g++-x86-64-linux-gnu libc6-dev-amd64-cross" ;; \
    arm64) target=aarch64-unknown-linux-gnu; packages="gcc-aarch64-linux-gnu g++-aarch64-linux-gnu libc6-dev-arm64-cross" ;; \
    *) echo "unsupported architecture $TARGETARCH" && exit 1 ;; \
  esac \
  && apt-get update \
  && apt-get install -y --no-install-recommends git $packages \
  && rm -rf /var/lib/apt/lists/* \
  && rustup target add "$target" \
  && cargo install --locked --root /out --target "$target" \
    --git https://github.com/AIOStreams/engine --tag "${ENGINE_VERSION}" engine \
  && mkdir -p /out/share \
  && binary_sha="$(sha256sum /out/bin/aiostreams-engine | cut -d' ' -f1)" \
  && printf '{"engine_version":"%s","source":"official-git-tag","tag":"%s","target":"%s","rustc":"%s","binary_sha256":"%s"}\n' \
    "${ENGINE_VERSION#v}" "$ENGINE_VERSION" "$target" "$(rustc --version)" "$binary_sha" \
    > /out/share/engine-build-info.json

# Reconstruct the user's optimized engine tree from an exact upstream base. This
# keeps normal AIOStreams builds reproducible without publishing the engine branch.
FROM --platform=$BUILDPLATFORM ${ENGINE_BUILDER_IMAGE} AS engine-patched
ARG TARGETARCH
ARG ENGINE_VERSION
ARG ENGINE_BUILDER_IMAGE
ARG ENGINE_BUILD_PROFILE
ARG ENGINE_PATCH_BASE_COMMIT
ARG ENGINE_PATCH_BASE_TREE
ARG ENGINE_PATCH_OPTIMIZATION_COMMIT
ARG ENGINE_PATCH_OPTIMIZATION_TREE
ARG ENGINE_PATCH_INTERMEDIATE_TREE
ARG ENGINE_PATCH_FINAL_COMMIT
ARG ENGINE_PATCH_FINAL_TREE
ARG ENGINE_PATCH_1_SHA256
ARG ENGINE_PATCH_2_SHA256
ARG ENGINE_PATCH_3_SHA256
ENV CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
  CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc \
  CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++ \
  CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc \
  CC_x86_64_unknown_linux_gnu=x86_64-linux-gnu-gcc \
  CXX_x86_64_unknown_linux_gnu=x86_64-linux-gnu-g++ \
  CARGO_BUILD_JOBS=2
WORKDIR /src
RUN case "$ENGINE_BUILD_PROFILE:$TARGETARCH" in \
    standard:*) ;; \
    antigravity-n1:arm64) \
      test "$ENGINE_BUILDER_IMAGE" = \
        "docker.io/library/rust:1.98.1-slim-trixie@sha256:441452f8033b93f69dce3a3ff5c821c411f0a580723e6343932fc34a1b03ba5d" \
        && test "$(uname -m)" = aarch64 \
        && test "$(rustc --version)" = "rustc 1.98.1 (48a229cea 2026-09-01)" \
        && cargo --version | grep -q '^cargo 1.98.1 ' ;; \
    *) echo "unsupported engine profile/target: $ENGINE_BUILD_PROFILE/$TARGETARCH" && exit 1 ;; \
  esac
RUN case "$TARGETARCH" in \
    amd64) target=x86_64-unknown-linux-gnu; packages="gcc-x86-64-linux-gnu g++-x86-64-linux-gnu libc6-dev-amd64-cross" ;; \
    arm64) target=aarch64-unknown-linux-gnu; packages="gcc-aarch64-linux-gnu g++-aarch64-linux-gnu libc6-dev-arm64-cross" ;; \
    *) echo "unsupported architecture $TARGETARCH" && exit 1 ;; \
  esac \
  && test "$ENGINE_VERSION" = "v1.2.12" \
  && apt-get update \
  && apt-get install -y --no-install-recommends git $packages \
  && rm -rf /var/lib/apt/lists/* \
  && rustup target add "$target" \
  && git clone --depth 1 --branch "$ENGINE_VERSION" \
    https://github.com/AIOStreams/engine /src/engine \
  && test "$(git -C /src/engine rev-parse HEAD)" = "$ENGINE_PATCH_BASE_COMMIT" \
  && test "$(git -C /src/engine rev-parse 'HEAD^{tree}')" = "$ENGINE_PATCH_BASE_TREE"
WORKDIR /src/engine
COPY engine-patches/0001-v1.2.12-optimizations.patch /tmp/0001-engine.patch
COPY engine-patches/0002-benchmark-complete-seek.patch /tmp/0002-benchmark.patch
COPY engine-patches/0003-hedge-budget-and-live-reads.patch /tmp/0003-hardening.patch
RUN case "$TARGETARCH" in \
    amd64) target=x86_64-unknown-linux-gnu ;; \
    arm64) target=aarch64-unknown-linux-gnu ;; \
    *) echo "unsupported architecture $TARGETARCH" && exit 1 ;; \
  esac \
  && case "$ENGINE_BUILD_PROFILE:$TARGETARCH" in \
    standard:*) build_profile=standard; target_cpu=generic; rustflags=""; \
      profile_lto=true; profile_codegen_units=1; \
      export CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_PROFILE_RELEASE_STRIP=true ;; \
    antigravity-n1:arm64) \
      build_profile=antigravity-n1 \
        && target_cpu=neoverse-n1 \
        && test "$target" = aarch64-unknown-linux-gnu \
        && test ! -e /src/engine/.cargo/config.toml \
        && rustflags="-C target-cpu=neoverse-n1" \
        && profile_lto=true \
        && profile_codegen_units=1 \
        && export RUSTFLAGS="$rustflags" \
        && unset CARGO_ENCODED_RUSTFLAGS \
        && export CARGO_PROFILE_RELEASE_LTO=true CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
          CARGO_PROFILE_RELEASE_DEBUG=1 CARGO_PROFILE_RELEASE_STRIP=false ;; \
    *) echo "unsupported engine profile/target: $ENGINE_BUILD_PROFILE/$TARGETARCH" && exit 1 ;; \
  esac \
  && echo "$ENGINE_PATCH_1_SHA256  /tmp/0001-engine.patch" | sha256sum -c - \
  && echo "$ENGINE_PATCH_2_SHA256  /tmp/0002-benchmark.patch" | sha256sum -c - \
  && echo "$ENGINE_PATCH_3_SHA256  /tmp/0003-hardening.patch" | sha256sum -c - \
  && git -C /src/engine apply --check /tmp/0001-engine.patch \
  && git -C /src/engine apply /tmp/0001-engine.patch \
  && git -C /src/engine add -A \
  && test "$(git -C /src/engine write-tree)" = "$ENGINE_PATCH_OPTIMIZATION_TREE" \
  && git -C /src/engine apply --check /tmp/0002-benchmark.patch \
  && git -C /src/engine apply /tmp/0002-benchmark.patch \
  && git -C /src/engine add -A \
  && test "$(git -C /src/engine write-tree)" = "$ENGINE_PATCH_INTERMEDIATE_TREE" \
  && git -C /src/engine apply --check /tmp/0003-hardening.patch \
  && git -C /src/engine apply /tmp/0003-hardening.patch \
  && git -C /src/engine add -A \
  && test "$(git -C /src/engine write-tree)" = "$ENGINE_PATCH_FINAL_TREE" \
  && git -C /src/engine diff --quiet \
  && test "$(sha256sum /src/engine/Cargo.lock | cut -d' ' -f1)" = \
    "f383db13810eb2143b3938351ba0fd8e76d3f3b5a4aa017bdf548cc4a522c2b5" \
  && cargo build --locked --release --target "$target" \
    --package engine --bin aiostreams-engine \
  && mkdir -p /out/bin /out/share \
  && install -m 0755 "target/$target/release/aiostreams-engine" \
    /out/bin/aiostreams-engine \
  && binary_sha="$(sha256sum /out/bin/aiostreams-engine | cut -d' ' -f1)" \
  && printf '{"engine_version":"1.2.12","source":"AIOStreams optimized engine patches","base_commit":"%s","base_tree":"%s","optimization_commit":"%s","optimization_tree":"%s","hardening_commit":"%s","final_tree":"%s","patch_sha256":["%s","%s","%s"],"cargo_lock_sha256":"f383db13810eb2143b3938351ba0fd8e76d3f3b5a4aa017bdf548cc4a522c2b5","target":"%s","target_cpu":"%s","build_profile":"%s","rustflags":"%s","builder_image":"%s","release_lto":"%s","release_codegen_units":"%s","release_debug":"%s","release_strip":"%s","rustc":"%s","cargo":"%s","binary_sha256":"%s"}\n' \
    "$ENGINE_PATCH_BASE_COMMIT" "$ENGINE_PATCH_BASE_TREE" \
    "$ENGINE_PATCH_OPTIMIZATION_COMMIT" "$ENGINE_PATCH_OPTIMIZATION_TREE" \
    "$ENGINE_PATCH_FINAL_COMMIT" "$ENGINE_PATCH_FINAL_TREE" \
    "$ENGINE_PATCH_1_SHA256" "$ENGINE_PATCH_2_SHA256" "$ENGINE_PATCH_3_SHA256" \
    "$target" "$target_cpu" "$build_profile" "$rustflags" "$ENGINE_BUILDER_IMAGE" \
    "$profile_lto" "$profile_codegen_units" \
    "${CARGO_PROFILE_RELEASE_DEBUG:-0}" "${CARGO_PROFILE_RELEASE_STRIP:-false}" \
    "$(rustc --version)" "$(cargo --version)" "$binary_sha" > /out/share/engine-build-info.json

FROM engine-${ENGINE_FROM} AS engine

FROM docker.io/library/debian:12-slim AS mimalloc
RUN apt-get update \
  && apt-get install -y --no-install-recommends libmimalloc2.0 \
  && rm -rf /var/lib/apt/lists/* \
  && cp /usr/lib/*/libmimalloc.so.2 /usr/local/lib/libmimalloc.so.2

# zlib is linked statically: the runtime image has no libz.
FROM docker.io/library/debian:12-slim AS ffprobe
ARG FFMPEG_VERSION=8.1.3
ARG FFMPEG_SHA256=7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl xz-utils gcc libc6-dev make zlib1g-dev \
  && rm -rf /var/lib/apt/lists/* \
  && rm /usr/lib/*/libz.so
WORKDIR /src
RUN curl -fsSL -o ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" \
  && echo "${FFMPEG_SHA256}  ffmpeg.tar.xz" | sha256sum -c - \
  && tar -xJf ffmpeg.tar.xz --strip-components=1 \
  && ./configure \
    --disable-everything --disable-autodetect --disable-doc --disable-debug \
    --disable-programs --enable-ffprobe \
    --disable-avdevice --disable-avfilter --disable-swscale --disable-swresample \
    --disable-x86asm --enable-zlib \
    --enable-protocol=file,http,tcp \
    --enable-demuxer=asf,avi,flv,matroska,mov,mpegps,mpegts,ogg \
    --enable-parser=aac,aac_latm,ac3,av1,dca,dvbsub,dvdsub,flac,h264,hevc,mlp,mpeg4video,mpegaudio,mpegvideo,opus,vc1,vorbis,vp8,vp9 \
    --enable-decoder=aac,aac_latm,ac3,alac,dca,eac3,flac,mlp,mp2,mp3,opus,truehd,vorbis,pcm_bluray,pcm_dvd,pcm_s16le,pcm_s24le,h264,hevc,mpeg2video,mpeg4,vc1,vp8,vp9,ass,ssa,subrip,srt,webvtt,movtext,pgssub,dvdsub,dvbsub \
  && make -j"$(nproc)" ffprobe \
  && strip ffprobe

FROM gcr.io/distroless/nodejs24-debian13 AS production

LABEL org.opencontainers.image.title="AIOStreams"
LABEL org.opencontainers.image.source="https://github.com/Cxsmo-ai/AIOStreams"
LABEL org.opencontainers.image.description="AIOStreams consolidates multiple Stremio addons and debrid services - including its own suite of built-in addons - into a single, highly customisable super-addon."
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"

WORKDIR /app

COPY --from=busybox:1.37.0-uclibc /bin/wget /bin/wget
COPY --from=busybox:1.37.0-uclibc /bin/sh /bin/sh
COPY --from=mimalloc /usr/local/lib/libmimalloc.so.2 /usr/local/lib/libmimalloc.so.2
ENV LD_PRELOAD=/usr/local/lib/libmimalloc.so.2
COPY --from=ffprobe /src/ffprobe /usr/local/bin/ffprobe
COPY --from=impersonate /impersonate /usr/local/bin/impersonate
COPY --from=engine /out/bin/aiostreams-engine /usr/local/bin/aiostreams-engine
COPY --from=engine /out/share/engine-build-info.json /usr/local/share/aiostreams-engine/build-info.json
ENV NODE_OPTIONS="--max-semi-space-size=8 --expose-gc"
COPY --from=runtime /runtime /app

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["/nodejs/bin/node", "/app/scripts/healthcheck.js"]
EXPOSE ${PORT:-3000}

CMD ["/app/packages/server/dist/server.js"]
