# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
FROM rust:1.100.1-trixie@sha256:d8efef4176c256ac3b3a94cb964ce570e37906df5a818b4e8a0993a886b5932f AS builder
ARG TARGETARCH

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    cmake \
    build-essential \
    golang \
    libclang-dev \
    && rm -rf /var/lib/apt/lists/*

# Use the project compiler even when official image publication lags Rust releases.
COPY rust-toolchain.toml ./
RUN rustup show active-toolchain

COPY Cargo.toml Cargo.lock ./
COPY src ./src
# Compile the real source once. A cached dummy main must never become the
# shipped executable; target caches remain isolated between architectures.
RUN --mount=type=cache,id=ja3proxy-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=ja3proxy-target-trixie-${TARGETARCH},target=/app/target,sharing=locked \
    cargo build --release --locked \
    && cp /app/target/release/ja3proxy /ja3proxy

# Generate the authoritative wire contract with the same native toolchain as
# the service. Export with --target contracts --output type=local,dest=contracts.
FROM builder AS contract-generator
ARG TARGETARCH
RUN --mount=type=cache,id=ja3proxy-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=ja3proxy-target-trixie-${TARGETARCH},target=/app/target,sharing=locked \
    cargo run --release --locked --features schema-export --bin ja3proxy -- --export-contracts /contracts

FROM scratch AS contracts
COPY --from=contract-generator /contracts /

# Maintainers can run the native Rust gates without installing the TLS build
# toolchain on the host. This stage is not part of the production image.
FROM builder AS rust-check
ARG TARGETARCH
COPY contracts ./contracts
RUN --mount=type=cache,id=ja3proxy-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=ja3proxy-target-trixie-${TARGETARCH},target=/app/target,sharing=locked \
    cargo fmt --check \
    && cargo clippy --locked --all-targets --all-features -- -D warnings \
    && cargo test --locked --all-features \
    && cargo run --release --locked --features schema-export --bin ja3proxy -- --export-contracts contracts --check

FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -s /bin/false ja3proxy

# Runtime code is root-owned; the service user can execute but not replace it.
COPY --from=builder --chmod=0555 /ja3proxy /usr/local/bin/ja3proxy
USER ja3proxy

EXPOSE 8080
ENV PORT=8080 \
    LOG_LEVEL=info \
    MAX_CONCURRENT=100 \
    MAX_CONCURRENT_PER_PARTITION=4 \
    MAX_QUEUED=256 \
    MAX_QUEUED_PER_PARTITION=16 \
    MAX_REQUEST_BODY_SIZE=10485760 \
    MAX_RESPONSE_BODY_SIZE=52428800 \
    MAX_TIMEOUT_MS=120000 \
    ENVELOPE_TIMEOUT_MS=5000 \
    ALLOW_PRIVATE_IPS=false

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD curl -f http://localhost:${PORT}/health || exit 1

CMD ["ja3proxy"]
