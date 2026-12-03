FROM rust:1.100-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/server crates/server
RUN --mount=type=secret,id=build_ca if [ -s /run/secrets/build_ca ]; then export CARGO_HTTP_CAINFO=/run/secrets/build_ca; fi && cargo build --locked --release -p ax-server

FROM debian:bookworm-slim
COPY --from=build /src/target/release/ax-server /usr/local/bin/ax-server
USER 65532:65532
ENTRYPOINT ["ax-server"]
