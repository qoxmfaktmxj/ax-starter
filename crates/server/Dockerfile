FROM rust:1.100-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY .sqlx .sqlx
COPY crates/approval crates/approval
COPY crates/auth crates/auth
COPY crates/finance crates/finance
COPY crates/groupware crates/groupware
COPY crates/kernel crates/kernel
COPY crates/ops crates/ops
COPY crates/org crates/org
COPY crates/pay crates/pay
COPY crates/purchasing crates/purchasing
COPY crates/rules crates/rules
COPY crates/sales crates/sales
COPY crates/server crates/server
COPY crates/time crates/time
ENV SQLX_OFFLINE=true
RUN --mount=type=secret,id=build_ca if [ -s /run/secrets/build_ca ]; then export CARGO_HTTP_CAINFO=/run/secrets/build_ca; fi && cargo build --locked --release -p ax-server

FROM debian:bookworm-slim
WORKDIR /app
COPY db/migrations db/migrations
COPY --from=build /src/target/release/ax-server /usr/local/bin/ax-server
# 파일 volume 소유자(uid 10001)와 같은 사용자로 실행한다.
USER 10001:10001
ENTRYPOINT ["ax-server"]
