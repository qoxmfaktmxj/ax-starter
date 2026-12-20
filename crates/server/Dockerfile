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
COPY crates/worker crates/worker
ENV SQLX_OFFLINE=true
RUN --mount=type=secret,id=build_ca if [ -s /run/secrets/build_ca ]; then export CARGO_HTTP_CAINFO=/run/secrets/build_ca; fi && cargo build --locked --release -p ax-server -p ax-worker

FROM debian:bookworm-slim
WORKDIR /app
# ax-worker의 PDF 출력(Chromium 인쇄)과 출력물 검사(pdftotext)에 쓴다.
RUN --mount=type=secret,id=build_ca,mode=0444 \
    if [ -s /run/secrets/build_ca ]; then printf 'Acquire::https::CaInfo "/run/secrets/build_ca";\n' > /etc/apt/apt.conf.d/99-build-ca; fi && \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates chromium fonts-noto-cjk poppler-utils && \
    rm -rf /var/lib/apt/lists/* && rm -f /etc/apt/apt.conf.d/99-build-ca
COPY db/migrations db/migrations
COPY apps/web/public/fonts/PretendardVariable.woff2 /app/fonts/PretendardVariable.woff2
COPY --from=build /src/target/release/ax-server /usr/local/bin/ax-server
COPY --from=build /src/target/release/ax-worker /usr/local/bin/ax-worker
ENV AX_CHROMIUM=/usr/bin/chromium
ENV AX_REPORT_FONT=/app/fonts/PretendardVariable.woff2
# 파일 volume 소유자(uid 10001)와 같은 사용자로 실행한다. Chromium 프로필용 HOME을 둔다.
RUN groupadd -g 10001 ax && useradd -u 10001 -g ax -m ax
ENV HOME=/home/ax
USER 10001:10001
ENTRYPOINT ["ax-server"]
