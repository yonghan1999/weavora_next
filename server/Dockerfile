FROM rust:1.100-alpine AS build
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY public/index.html ./public/index.html
RUN --mount=type=secret,id=ca-bundle,target=/etc/ssl/certs/ca-certificates.crt cargo build --release --locked

FROM scratch
COPY --from=build /build/target/release/weavora-signald /weavora-signald
USER 65532:65532
ENTRYPOINT ["/weavora-signald"]
