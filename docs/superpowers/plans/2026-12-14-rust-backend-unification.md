# Rust 백엔드 단일화 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Next/TS 백엔드와 Node Worker를 `ax-server`, `ax-worker` 두 Rust 바이너리로 바꾸고 Next를 제거한다.

**Architecture:** Cargo workspace의 모듈러 모놀리스. Caddy 경로 단위로 모듈을 하나씩 Rust로 넘기고, 같은 HTTP 테스트를 Next에서 먼저 통과시킨 뒤 Rust에서 통과시키며 두 실행의 응답을 비교한다. 인증은 Better Auth 1.7.7과 바이트 단위로 호환한다.

**Tech Stack:** Rust 1.100.1, Axum 0.8, Tokio 1, SQLx 0.8(postgres), utoipa 5 + utoipa-axum, serde_json(preserve_order), rust_decimal, time, scrypt, hmac, sha2, base64, unicode-normalization, openidconnect, reqwest, lettre, async-imap, mail-parser, rust_xlsxwriter, chromiumoxide, tracing. 테스트: cargo test(sqlx 테스트 DB), Vitest(HTTP), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-14-rust-backend-unification.md`
**Module tasks (Phase 3~8):** `docs/superpowers/plans/2026-12-14-rust-backend-unification-modules.md`

## Global Constraints

- 문서, 메시지, 커밋에 U+00B7, U+2013, U+2014를 쓰지 않는다.
- 테스트 데이터만 쓴다. `ax-platform-pilot_local-db`, `ax-platform-pilot_local-files` volume과 프로젝트 이름을 보존한다. `docker system prune` 금지. 일회성 검사는 고유 `-p`와 `down --volumes --remove-orphans`로 정리한다.
- npm 패키지는 `minimumReleaseAge: 1440`. Rust 의존성은 `Cargo.lock`에 고정.
- HTTP 계약(경로, 메서드, 상태, JSON 필드와 순서 무관 내용, `{code, message, correlationId}`와 422의 `details`/`issues`, 쿠키, 헤더, 한국어 메시지)은 TS와 같다.
- 기존 DB는 마이그레이션 재실행 없이 이어진다.
- 단계가 끝날 때마다 `pnpm check`, `cargo test --workspace`, 해당 HTTP/e2e 테스트를 통과하고 커밋한다. 단계 사이 상태도 Caddy 경로 단위로 정상 동작한다.
- 파일/디렉터리 삭제(Task 10.4)는 사용자 확인 후 실행한다.
- Windows에서 cargo는 `. ./output/migration-261203/tool-env.ps1` 후 실행한다.
- 잠금: TS가 SQL `hashtextextended('<문자열>', 0)`로 잡는 잠금은 Rust도 같은 SQL과 같은 문자열을 쓴다.
- Rust 개발 표준은 spec D11을 따른다. 모든 Task의 완료 조건에 `pnpm check:rust`(fmt, clippy `-D warnings`, `cargo deny check`, `cargo sqlx prepare --check`) PASS가 포함된다. 표에 없는 프레임워크나 직접 만든 암호 코드를 들이지 않는다.

## Review Focus

1. 기존 브라우저 세션 쿠키와 기존 비밀번호가 Rust 전환 직후에도 통과 (Task 1.1, 1.2, 1.5).
2. `timestamp without time zone` 왕복이 9시간 어긋나지 않음 (Task 0.1).
3. 같은 요청 ID 재전송은 같은 결과, 다른 본문은 409 `IDEMPOTENCY_KEY_REUSED`, TS가 처리한 요청을 Rust가 재전송받아도 업무 변경 1회 (Task 2.1).
4. 급여 필드는 권한이 없으면 키 자체가 없음 (Task 1.4, 모듈 테스트, `api:diff`).
5. 전환 기간 TS/Rust 동시 쓰기: 잠금 목록 일치와 JS 계산 키 벡터 (Task 2.2).

---

## 모듈 이관 절차 (Phase 3~8 공통)

- [ ] **A. HTTP 테스트:** `tests/integration/<원본>.test.ts`를 `tests/api/<모듈>.test.ts`로 옮긴다. DB 준비/확인 SQL은 `ax_e2e`에 대해 유지하고 Service 호출을 `api.as(<계정>)` HTTP 호출로 바꾼다. 응답은 `packages/contracts` 스키마로 `parse`한다. 서비스 함수를 직접 불러야만 하는 테스트는 `crates/<크레이트>/tests/`의 Rust 통합 테스트로 옮긴다.
- [ ] **B. Next 기준선:** `pnpm test:api tests/api/<모듈>.test.ts` PASS. 하네스가 기록한 `output/api-record/next/<모듈>.jsonl` 생성.
- [ ] **C. Rust 구현:** 모듈 Task 파일의 Files/Interfaces대로 구현. 쓰기는 `ax_kernel::write::authorized_write`, 멱등은 `ax_kernel::command::run`.
- [ ] **D. Caddy 전환:** `deploy/caddy/Caddyfile`의 `@rust` matcher에 정확 경로와 `/*`를 추가하고 `tests/api/upstreams.json`의 해당 경로 기대값을 `rust`로 바꾼다.
- [ ] **E. Rust 검증:** 같은 `pnpm test:api tests/api/<모듈>.test.ts` PASS(upstream 헤더 검사 포함), `pnpm api:diff <모듈>` 차이 0, 관련 e2e PASS, `cargo test -p <크레이트>` PASS. 해당 경로를 `next`로 되돌려 테스트가 여전히 PASS하는지(복귀 가능) 한 번 확인 후 다시 `rust`.
- [ ] **F. 커밋:** `feat(rust): <모듈> API를 ax-server로 이관`

---

## Phase 0. 기반

### Task 0.1: Cargo workspace, ax-kernel, api 서비스

**Files:**
- Modify: `Cargo.toml`, `crates/server/{Cargo.toml,Dockerfile}`, `crates/server/src/{main.rs,receipts.rs}`, `compose.override.yaml`, `deploy/compose/portal-test.yaml`, `deploy/caddy/Caddyfile`
- Create: `crates/kernel/Cargo.toml`, `crates/kernel/src/{lib.rs,config.rs,error.rs,db.rs,time.rs,money.rs,http.rs,rules.rs,actor.rs,layers.rs}`, `rustfmt.toml`, `deny.toml`, `.sqlx/`
- Modify: 루트 `Cargo.toml`에 `[workspace.lints]`(`unsafe_code = "forbid"`, clippy `unwrap_used`/`expect_used` = deny, 테스트 제외), `package.json`(script `check:rust`, `check`에 포함)
- Test: `crates/kernel/tests/{error.rs,time.rs,http.rs,rules.rs}`

**Interfaces:**
- Produces:
  - `ax_kernel::Config::from_env() -> anyhow::Result<Config>` (APP_PROFILE, APP_ORIGIN, DATABASE_URL, BIND_ADDRESS, OIDC_*, BETTER_AUTH_SECRET(S)/AUTH_SECRET). `Config::is_fixture() -> bool`(local, test). fixture가 아니면 APP_ORIGIN, secret, OIDC_CLIENT_SECRET 필수.
  - `ax_kernel::ApiProblem { status: StatusCode, code: String, message: String, correlation_id: Uuid, details: Option<Value> }`와 `invalid(msg)`(422 `VALIDATION`), `conflict(msg, code)`(409), `not_found(msg)`(404 `NOT_FOUND`), `forbidden(msg)`(403 `FORBIDDEN`), `unauthorized()`(401). 본문은 TS `packages/server/http.ts` `errorResponse`와 같은 키.
  - `ax_kernel::db::connect(&Config) -> PgPool` (max 5, `statement_timeout=5000`), `pub type ax_kernel::db::Tx = sqlx::Transaction<'static, sqlx::Postgres>`.
  - `ax_kernel::time::DbTime`: `timestamp without time zone`을 UTC로 읽고 쓰는 유일한 타입. `business_date(OffsetDateTime) -> Date`(Asia/Seoul), `BUSINESS_UTC_OFFSET`.
  - `ax_kernel::actor::{Actor, Permission, DataScope}`: `Actor { actor_id: Uuid, user_id: String, session_id: String, role_code: String, data_scope: DataScope, org_id: Option<Uuid>, employee_id: Option<Uuid>, permissions: BTreeSet<Permission>, authz_version: i32, correlation_id: Uuid }`(`employee_id`는 SELF 범위 판정용 `packages/server/employees/service.ts:42`, `correlation_id`는 요청마다 하나이며 감사와 오류 응답에 같은 값을 쓴다).
  - 상태 조립: 각 크레이트 라우터는 `pub fn router<S>() -> OpenApiRouter<S> where S: Clone + Send + Sync + 'static, PgPool: FromRef<S>, Arc<Config>: FromRef<S>`(필요한 포트도 `FromRef<S>`)로 제네릭 상태를 받는다. `AppState`와 `FromRef` 구현은 `ax-server`만 가진다. 업무 크레이트는 `ax-server`를 모른다.
  - `ax_kernel::http::{assert_same_origin(&HeaderMap, &Config), JsonBody<T>}` (Origin 정확 일치, application/json).
  - `ax_kernel::rules::{document_number(DocumentKind, i64) -> String, like_contains(&str) -> String, spreadsheet_text(Option<&str>) -> String}`.
  - `ax_kernel::layers::standard(router) -> Router`: spec D11의 tower-http 계층(추적, 30초 타임아웃 시 504 `TIMEOUT`, JSON 본문 2 MiB, 요청 ID, 패닉 시 500 `ApiProblem`). 업로드 라우트는 `ax_kernel::layers::upload(router, file_max, body_max)`로 따로 감싼다. 이 계층은 TS와 같은 한도(파일 5 MiB, multipart 전체 5 MiB + 32 KiB)를 쓰고, 초과 시 413 `FILE_TOO_LARGE` "파일은 5 MiB 이하여야 합니다", 30초 초과 시 503 `RETRY` "업로드 시간이 초과됐습니다"를 낸다(`packages/server/http.ts:18-60`, `apps/web/app/api/employees/[id]/files/route.ts:26-34`). 업로드 라우트에는 공통 타임아웃과 2 MiB 한도를 적용하지 않는다.
  - `ax_kernel::validate::Valid<T: garde::Validate>` 추출기: 실패를 TS와 같은 422 `details`/`issues`로 변환.
- Compose: `receipt-api` 서비스를 `api`(이미지 같음, `ax-server serve`, 포트 8081, web과 같은 DATABASE_URL과 인증 env)로 바꾸고 이름이 나오는 곳을 모두 바꾼다: `compose.yaml`, `deploy/compose/portal-test.yaml`(depends_on 포함), `deploy/compose/build-ca.yaml`(build secret), `deploy/compose/device-test.yaml`(Devices용 APP_ORIGIN, OIDC_ISSUER), `deploy/compose/private-https.yaml`(APP_ORIGIN, OIDC_ISSUER, BETTER_AUTH_SECRET, `site_ca` secret과 `AX_EXTRA_CA_FILE=/run/secrets/site_ca`), `scripts/workspace.mjs:43`, `scripts/test-clients.ps1:16`. `api`에는 web과 같은 파일 볼륨(local은 `local-files:/data/files`, test는 `test-files:/data/files`)과 `FILE_ROOT`를 연결한다. `/api/health/ready`(저장소 마커 `.ax-storage-marker` 확인)와 첨부 경로가 이 볼륨을 쓴다. Rust HTTP 클라이언트(reqwest, rustls)는 `AX_EXTRA_CA_FILE`이 있으면 그 CA를 신뢰 목록에 더한다(`Config`에 포함).
- Caddy: 기존 `:8080` 사이트 구조(포털, 정적 파일, 최종 `handle { respond 404 }`)는 그대로 둔다. `handle /api/internal/*`(404)도 그대로 둔다. `handle /api/purchase-receipts`는 지운다. `handle /openapi.json`은 `api:8081`로 바꾼다. 기존 `handle /api/*` 안을 아래처럼 바꾼다. handle 안에서 `route`를 쓰는 이유는, 고정 버전 2.10.2가 이름 붙은 matcher도 path 길이로 재정렬하기 때문이다.

```caddyfile
handle /openapi.json {
	reverse_proxy api:8081 {
		header_down X-AX-Upstream rust
	}
}
handle /api/* {
	route {
		@rust path /api/purchase-receipts /api/purchase-receipts/*
		reverse_proxy @rust api:8081 {
			header_down Cache-Control "private, no-store"
			header_down X-AX-Upstream rust
		}
		reverse_proxy web:3000 {
			header_down Cache-Control "private, no-store"
			header_down X-AX-Upstream next
		}
	}
}
```

  모듈 이관은 `@rust path` 목록에 정확 경로와 `/*`만 추가한다. 매 변경 후 `scripts/caddy-order.mjs`를 실행한다. 이 스크립트는 `caddy adapt` JSON에서 `/api/internal/*` 404 handle이 `/api/*` handle보다 앞에 있는지, `/api/*` 안의 순서가 rust 다음 next인지 검사한다.
- `expectUpstream` 규칙:
  - Caddy 404(`/api/internal/*`, 매칭 없음)는 `X-AX-Upstream` 헤더가 없어야 한다.
  - `api.via` 직접 호출에는 upstream 검사를 하지 않는다.
  - WebSocket(101)에는 Caddy 2.10.2가 `header_down`을 적용하지 않는다. 그래서 `/api/chat/live`는 upstream 서비스의 접속 로그(`ax-server` tracing의 `ws_upgrade`, Node 채팅 게이트웨이 로그)로 확인한다. Next의 `/api/chat/live` rewrite는 Task 3.6의 복귀 시험이 끝날 때까지 유지한다.

- [ ] **Step 1: 실패하는 테스트**
  - `error.rs`: `invalid("x")`의 응답 422, 본문 키 `code`, `message`, `correlationId`.
  - `time.rs`(sqlx 테스트 DB): `'2026-12-14 15:00:00'` 저장 후 읽은 값의 `business_date`가 `2026-12-15`.
  - `http.rs`: Origin `http://portal:8080/`(끝 슬래시)는 403, `http://portal:8080`은 통과.
  - `layers.rs`: 3 MiB JSON 본문은 413, 업로드 라우트의 정확히 5 MiB 파일은 통과, 5 MiB + 1바이트 파일은 413 `FILE_TOO_LARGE`, 31초 지연 업로드는 503 `RETRY`(504 아님), 일반 라우트의 31초 처리는 504 `TIMEOUT`, 패닉 핸들러는 500과 `{code, message, correlationId}`, 응답에 `x-request-id`.
  - `rules.rs`(TS `tests/unit/shared-helpers.test.ts`와 같은 값): `document_number(PurchaseOrder, 12) == "PO-00000012"`, `document_number(PurchaseReturn, 7) == "PR-00000007"`, `document_number(Journal, 123456789) == "JV-123456789"`, 접두어 중복 없음. `like_contains("E0%1_\\") == "%E0\\%1\\_\\\\%"`, `like_contains("홍길동") == "%홍길동%"`. `spreadsheet_text`는 `=1+1`, `+82`, `-3`, `@SUM(A1)`, `\tx`, `\rx` 앞에 작은따옴표, `홍길동`과 빈 문자열은 그대로, None은 빈 문자열. `business_date(2026-12-31T15:00:00Z) == 2027-01-01`, `14:59:59Z`는 `2026-12-31`.
- [ ] **Step 2:** `cargo test -p ax-kernel` FAIL 확인.
- [ ] **Step 3:** 구현. `receipts.rs`의 `ApiProblem`을 커널 것으로 바꾼다.
- [ ] **Step 4:** `cargo test --workspace`와 `pnpm check:rust` PASS. 격리 Compose에서 `node tests/integration/receipt-parity.mjs` PASS, `/api/purchase-receipts` 응답 헤더 `X-AX-Upstream: rust`, `/api/employees`는 `next`, `/api/internal/receipt-access` 404. `scripts/caddy-order.mjs` PASS. `scripts/test-clients.ps1 -Stage Web`과 `-Stage Devices` PASS.
- [ ] **Step 5:** 커밋 `feat(rust): workspace, ax-kernel, api 서비스`

### Task 0.2: HTTP 테스트 하네스와 응답 비교

**Files:**
- Create: `tests/api/{harness.ts,health.test.ts,upstreams.json}`, `vitest.api.config.ts`, `scripts/api-diff.mjs`
- Modify: `package.json`(scripts `test:api`, `api:diff`), `compose.yaml`(test 서비스에 `API_BASE_URL=http://portal:8080`, `API_DB=ax_e2e`), `scripts/test-clients.ps1`(Web 단계에서 `test:api` 실행)

**Interfaces:**
- Produces:
  - `api.as(username: string, opts?: { rememberMe?: boolean }): Promise<Client>`: `/api/auth/sign-in/username`, Origin `http://portal:8080`, 쿠키 보관.
  - `api.createUser({ username, role, orgId, dataScope, employeeId? }): Promise<Client>`: 테스트 전용 `user`, `account`(seed와 같이 `providerId = "credential"`, `accountId = user.id`, `password::hash`와 같은 scrypt 해시, `scripts/seed.ts:332-339`), `app_users`(issuer `local-password`, subject = username, `packages/server/auth/context.ts:65`)를 실제 조회 규칙대로 연결해 만들고 HTTP로 로그인한다. 기존 Service 테스트의 `project-test` issuer fixture를 대체한다.
  - `api.via(side: "next" | "rust")`: Caddy를 거치지 않고 `http://web:3000` 또는 `http://api:8081`로 직접 보낸다(Host와 Origin은 `portal:8080`). 인증 인계 시험 전용.
  - `Client.request(method, path, body?, headers?) -> { status, body, headers }`. 모든 요청/응답을 `output/api-record/<AX_RECORD_SIDE>/<파일명>.jsonl`에 기록.
  - `expectUpstream(res, path)`: `upstreams.json`의 경로별 기대값과 `X-AX-Upstream` 대조.
  - `db`: `ax_e2e`에 연결한 `pg.Pool`.
  - `scripts/api-diff.mjs <모듈>`: next/rust 기록을 같은 순서로 비교. `correlationId`, UUID, 시각, 쿠키 값, 매번 새로 발급되는 인증 값(`device_code`, `user_code`, 인증 URL의 `state`, `nonce`, `code_challenge`, 로그인 응답 본문의 `token`, 기기 교환 응답 본문의 `access_token`)만 정규화한다. 세션 토큰(`token`, `access_token`)은 그 실행의 DB `session.token`과 같은지 확인한 뒤 바꾼다(`better-auth/dist/api/routes/sign-in.mjs:365`, `plugins/device-authorization/routes.mjs:471`). 인증 값은 먼저 형식(길이, 문자 집합)과 같은 흐름 안에서의 일치(발급한 `user_code`가 `/device` 조회에, `state`가 콜백에 그대로 쓰임)를 검사하고 나서 자리표시자로 바꾼다. 상태, 헤더(Set-Cookie 속성, Content-Type, Content-Disposition), 본문 키 집합과 값이 다르면 실패. 실패 응답(400, 403, 404, 409, 422)도 비교하며 `message`, 422의 `details`와 `issues`의 메시지 문자열까지 같아야 한다.
  - 모든 요청에 대해 메서드, 상태, upstream을 함께 단언한다(`expectUpstream`).

- [ ] **Step 1:** `health.test.ts`: `/api/health/live` 200, `/api/health/ready` 200, `api.as("hr-admin")` 후 `/api/me`의 `permissions`에 `emp.read`, `/api/internal/receipt-access` 404.
- [ ] **Step 2:** `scripts/test-clients.ps1 -Stage Web`에서 `test:api` PASS(Next 기준선).
- [ ] **Step 3:** 사전 측정: Caddy access log(JSON, `request.size`/`duration`)를 켠 격리 Compose에서 기존 `pnpm test:integration`과 `pnpm e2e` 전체를 한 번 돌려 경로별 최대 요청 크기와 최장 응답 시간을 `output/perf-baseline.json`에 기록한다. 2 MiB의 50% 또는 30초의 50%를 넘는 경로가 있으면 spec D11 한도를 그 경로에 맞춰 조정하고 PROGRESS에 기록한다.
- [ ] **Step 4:** 커밋 `test: HTTP 동등성 하네스와 응답 비교`

### Task 0.3: 마이그레이션 실행기

**Files:**
- Move: `packages/server/db/migrations/*` -> `db/migrations/*` (drizzle.config.ts와 TS 참조 경로 갱신)
- Create: `crates/server/src/migrate.rs`, `crates/server/tests/migrate.rs`, `scripts/boss-init.ts`
- Modify: `crates/server/src/main.rs`(`migrate`, `migrate new <name>`), `scripts/migrate.ts`(pg-boss 부분을 boss-init.ts로 분리), `compose.yaml`, `.gitattributes`(`*.sql text eol=lf`), `crates/server/Dockerfile`(db/migrations 복사)
- Compose: `migrate` 서비스는 api 이미지로 `ax-server migrate`. 새 `boss-init` 서비스는 기존 tools 이미지(Node)로 `node --import tsx scripts/boss-init.ts`, `depends_on: migrate: condition: service_completed_successfully`. `web`, `worker`, `seed`는 `boss-init` 완료에 의존. test 프로필의 `test-migrate`/`test-boss-init`도 같은 구조로 만든다. Phase 9에서 `boss-init` 서비스를 제거한다.

**Interfaces:**
- Produces: `migrate::run(&PgPool, &Path) -> anyhow::Result<usize>`: `drizzle` 스키마와 `__drizzle_migrations`가 없으면 생성. `_journal.json`의 `when`이 `max(created_at)`보다 큰 항목을 순서대로, `--> statement-breakpoint`로 나눠 한 트랜잭션에서 실행하고 `(hash = sha256(SQL 원문), created_at = when)`을 넣는다.

- [ ] **Step 1:** 테스트: 빈 DB에 38개 적용 후 테이블 137개와 저널 38행, 재실행 0개, 새 SQL 1개 추가 시 1개, 두 번째 statement에서 실패하는 SQL은 전체 롤백(저널 행 증가 없음). TS drizzle이 만든 hash와 Rust hash가 38개 모두 같다.
- [ ] **Step 2:** 구현, `cargo test -p ax-server --test migrate` PASS.
- [ ] **Step 3:** 격리 Compose(빈 DB)에서 migrate 후 Node Worker 기동, `test:api`와 e2e `exports` PASS. 기존 DB 사본에 적용 0건.
- [ ] **Step 4:** 커밋 `feat(rust): Drizzle 저널 호환 마이그레이션 실행기`

## Phase 1. 인증

### Task 1.1: 쿠키 서명과 비밀번호 해시

**Files:** Create `crates/auth/Cargo.toml`, `crates/auth/src/{lib.rs,cookie.rs,password.rs}`, `crates/auth/tests/vectors.rs`, `scripts/auth-vectors.mjs`, `crates/auth/tests/fixtures/auth-vectors.json`

**Interfaces:**
- Produces: `cookie::sign(value: &str, secret: &str) -> String`, `cookie::verify(raw: &str, secrets: &[String]) -> Option<String>`, `cookie::session_name(secure: bool) -> &'static str`, `cookie::Attrs { max_age: Option<i64>, http_only, same_site_lax, path, secure }`. `password::hash(&str) -> String`, `password::verify(pw: &str, stored: &str) -> bool`.

- [ ] **Step 1:** `auth-vectors.mjs`가 격리 Next 인스턴스에 실제 로그인해 `Set-Cookie`(일반, rememberMe=false의 `dont_remember`, OIDC `state`)를 채집하고, better-auth `hashPassword`로 해시 5개(한글, NFKC 대상, 128자 포함)를 만든다.
- [ ] **Step 2:** `vectors.rs`: Rust `sign`이 채집 쿠키와 같은 값, `verify` 통과, 변조 시 None, TS 해시를 `verify` 통과. `auth-vectors.mjs --check`가 Rust 해시를 TS `verifyPassword`로 통과.
- [ ] **Step 3:** 구현, `cargo test -p ax-auth` PASS, 커밋.

### Task 1.2: 세션, Bearer, 레이트리밋

**Files:** Create `crates/auth/src/{session.rs,bearer.rs,rate_limit.rs,ip.rs}`, `crates/auth/tests/session.rs`, `scripts/ratelimit-vectors.mjs`

**Interfaces:**
- Produces:
  - `session::resolve(pool, headers, cfg, mode: RefreshMode) -> Result<Resolved, ApiProblem>`, `enum RefreshMode { GetSession { disable_refresh: bool }, Internal }`(`disable_refresh`는 `get-session?disableRefresh=true`에서 온다), `Resolved { session: Option<SessionRow>, set_cookies: Vec<SetCookie> }`. `RefreshMode::GetSession`은 갱신 쿠키와 만료 시 삭제 쿠키를 `set_cookies`에 담고, `RefreshMode::Internal`은 DB만 갱신(`set_cookies`는 비움). 잘못된 Bearer는 `Err(401)`. 호출 측 핸들러가 `set_cookies`를 응답에 붙인다.
  - `session::create(tx, user_id, remember: bool, desktop_authorized: bool, ip, ua) -> (SessionRow, Vec<SetCookie>)`(`updated_at` 명시).
  - `rate_limit::check(key: &RateKey, path) -> Result<(), RetryAfter>`, `ip::client_ip(headers) -> Option<IpAddr>`: Better Auth 1.7.7 `getIP`와 같은 규칙(설정이 없으면 기본 헤더 `x-forwarded-for`의 값이 정확히 하나일 때만 그 IP, 아니면 None이고 경로별 공용 버킷 `no-trusted-ip`. 소켓 주소는 쓰지 않는다. Caddy가 클라이언트 XFF를 덮어쓰므로 위조로 우회할 수 없다).

- [ ] **Step 1:** 테스트:
  - 만료 세션은 None, 행 삭제, 삭제 쿠키.
  - `expires_at - 7일 + 1일 <= now`인 세션: GetSession은 DB 연장 + Set-Cookie, Internal은 DB만.
  - `dont_remember` 쿠키가 있으면 갱신 없음.
  - rememberMe=false 생성: DB 만료 1일, 쿠키 Max-Age 없음.
  - Bearer + desktop_authorized=false는 401, 잘못된 Bearer + 유효 쿠키도 401.
  - `ratelimit-vectors.mjs`가 Better Auth 기본 특수 규칙과 프로젝트 규칙 표를 JSON으로 출력하고, Rust 규칙이 같다(`/sign-in/username` 30, `/device/code` 12, `/sign-in/social` 30, `/device` GET 5/300초, 기본 100/60초). 31번째 요청은 429와 `x-retry-after`.
- [ ] **Step 2:** 구현, PASS, 커밋.

### Task 1.3: 인증 엔드포인트

**Files:** Create `crates/auth/src/routes/{mod.rs,username.rs,email.rs,social.rs,callback.rs,sign_out.rs,get_session.rs,device.rs,oidc.rs}`, `tests/api/auth.test.ts`, `tests/api/auth-handoff.test.ts`

**Interfaces:**
- Produces: `ax_auth::router<S>() -> OpenApiRouter<S>`(Task 0.1 상태 조립 규칙): `POST /api/auth/sign-in/username`, `POST /api/auth/sign-in/email`(활성: `emailAndPassword.enabled=true`, `packages/server/auth/auth.ts:94`), `POST /api/auth/sign-up/email`(`disableSignUp`이라 거부), `POST /api/auth/sign-in/social`, `GET /api/auth/callback/local-oidc`, `POST /api/auth/sign-out`, `GET /api/auth/get-session`, `POST /api/auth/device/code`, `GET /api/auth/device`, `POST /api/auth/device/approve`, `POST /api/auth/device/deny`, `POST /api/auth/device/token`, `GET /api/auth/error`(Better Auth 기본 오류 화면, OIDC 실패 시 기본 이동 대상). 그 밖의 `/api/auth/*`는 404.

- [ ] **Step 1:** `auth.test.ts`(Next 기준선 먼저):
  - username 성공 시 쿠키 HttpOnly, SameSite=Lax, Path=/, Max-Age=604800. rememberMe=false는 Max-Age 없음과 `dont_remember`. 틀린 비밀번호 401. seed 계정 이메일과 비밀번호로 `sign-in/email` 성공(응답 본문, 쿠키), 틀린 비밀번호 실패 응답. `sign-up/email`은 거부(`password-auth.test.ts:65-80`).
  - 기기: code 발급, review 헤더 없는 `/device` 거부, 최초 조회자 선점과 다른 승인자 거부, OIDC 세션 approve, 비밀번호 세션 approve 401 `활성 SSO 업무 계정이 필요합니다.`, `authorization_pending`, `slow_down`, 거절 후 `access_denied`, 만료 후 `expired_token`, 동시 `/device/token` 2회 중 1회만 성공, 기본 응답(Bearer 토큰)과 `x-ax-device-cookie: 1` 같은 출처 응답 `{authorized:true}`+쿠키.
  - OIDC: `sign-in/social`이 IdP URL 반환, fixture IdP 왕복 후 세션, callbackURL 외부 출처 거부, IdP 오류 시 errorURL 리디렉션.
- [ ] **Step 2:** `auth.test.ts`를 Caddy 경유로 Next 기준선 PASS, `api.via("rust")`로 Rust PASS. `api:diff auth` 차이 0.
- [ ] **Step 3:** `auth-handoff.test.ts`(Caddy를 거치지 않고 `api.via`로 양쪽에 직접 보냄, 아래 모두 next 발급 후 rust 처리와 rust 발급 후 next 처리 양방향):
  - 갱신 시점 세션(`expires_at`을 지금 + 6일 - 1분으로 UPDATE): `get-session`이 DB `expires_at`을 지금 + 7일로 바꾸고 Set-Cookie Max-Age 604800. `?disableRefresh=true`면 DB 불변, Set-Cookie 없음.
  - 이 Task에서는 `/api/auth/*` 엔드포인트만 검사한다. `/api/me`와 업무 API가 필요한 시험(비활성 계정 403, 업무 API 호출 시 DB만 갱신되고 Set-Cookie가 없음)은 Task 1.5 Step 2에서 양방향으로 실행한다.
  - rememberMe=false 세션: 양쪽 모두 갱신하지 않음.
  - OIDC: 한쪽 `sign-in/social`, 다른 쪽 `callback/local-oidc` 완료.
  - 기기: 한쪽 `device/code` 발급, 다른 쪽 `/device` 선점, 다시 반대쪽 approve, 다른 쪽 `device/token` 교환. 거절과 만료도 경계를 넘어 같은 응답.
- [ ] **Step 4:** Caddy `@rust`에 `/api/auth /api/auth/*`를 추가하고 Caddy 경유 `auth.test.ts` PASS. 경로를 next로 되돌려 PASS 확인 후 다시 rust. 커밋.

### Task 1.4: 요청 컨텍스트와 역할 정책

**Files:** Create `crates/auth/src/{context.rs,policy.rs}`, `scripts/policy-vectors.mjs`, `crates/auth/tests/{policy.rs,context.rs}`. Modify `packages/server/auth/context.ts`(account 조회 `ORDER BY account.created_at, account.id`), `crates/server/src/receipts.rs`(내부 위임 제거, AUTHORITY_ORIGIN 제거)

**Interfaces:**
- Produces: `context::resolve(pool, headers, cfg) -> Result<Actor, ApiProblem>`(세션 없음 401, `active=0` 403, dataScope 밖 403). `policy::for_role(&str) -> Policy`, `policy::project_employee(&Actor, Value) -> Value`(권한 없는 필드 키 제거, salary 조회 감사 필요 여부 반환).

- [ ] **Step 1:** 두 provider를 가진 사용자 수를 local DB에서 조회해 PROGRESS에 기록.
- [ ] **Step 2:** `policy-vectors.mjs`가 TS `policyForRole` 결과(역할 10개)와 `projectEmployee` 입력/출력 벡터를 JSON으로 출력. Rust가 같다. `attendance.self` 파생 6개 + `chat.use` 포함.
- [ ] **Step 3:** `context.rs`: 같은 세션에 대해 TS와 Rust가 같은 `actorId`(두 provider 사용자 포함).
- [ ] **Step 4:** 입고 장부를 `context::resolve`로 바꾸고 `receipt-parity.mjs` PASS, 커밋.

### Task 1.5: 공통 조회와 화면 인증 호출

**Files:** Create `crates/groupware/src/me/*`(`/api/me`, `/api/runtime-config`, `/api/health/live`, `/api/health/ready`, `/api/desktop-reviewer`), `apps/web/app/auth-client.ts`, `tests/api/me.test.ts`. Modify `authClient`를 쓰는 화면 파일.

**Interfaces:**
- Produces: `auth-client.ts`의 `signInUsername(username, password, rememberMe?)`, `signInSocial(callbackURL)`, `signOut()`.

- [ ] **Step 1:** 모듈 이관 절차 A~F. 추가로 e2e 로그인/기기 연결 spec, Devices 단계 WebView2 SSO 검사 PASS. Next에서 로그인한 브라우저 세션이 전환 후에도 유지되는 e2e 1건.
- [ ] **Step 2:** `auth-handoff.test.ts`에 추가(양방향 `api.via`): `inactive-user`의 `/api/me` 403, 갱신 시점 세션으로 `/api/me` 호출 시 DB `expires_at` 연장과 Set-Cookie 없음.

### Task 1.6: seed와 업무 fixture

**Files:** Create `crates/server/src/seed/{mod.rs,accounts.rs,business.rs}`. Modify `compose.yaml`(seed 서비스 `ax-server seed`, `seed:business`는 `ax-server seed --business`)

**Interfaces:**
- Produces: `seed::run(pool, cfg, business: bool)`: `scripts/seed.ts`, `scripts/business-fixtures.ts`와 같은 행(비밀번호는 `password::hash`, fixture 프로필에서만).

- [ ] **Step 1:** 빈 DB에서 TS seed와 Rust seed 결과의 테이블별 행 수와 계정/역할/조직 값 비교 스크립트 `scripts/seed-diff.mjs` 차이 0. 기존 DB에서 `--business`는 기존 계정/비밀번호 불변.
- [ ] **Step 2:** 커밋.

## Phase 2. 쓰기 커널

### Task 2.1: 멱등 명령, 감사, 버전

**Files:** Create `crates/kernel/src/{command.rs,audit.rs,version.rs}`, `crates/kernel/tests/command.rs`, `scripts/command-vectors.mjs`, `tests/api/command-handoff.test.ts`

**Interfaces:**
- Produces: `command::run(tx: &mut Tx, actor: &Actor, operation: &str, request_id: Uuid, payload: &Value, changed_fields: &[&str], f: impl AsyncFnOnce(&mut Tx) -> Result<Value, ApiProblem>) -> Result<Value, ApiProblem>`(`actor`는 `authorized_write`가 재조회해 넘긴 현재 Actor) (`changed_fields`는 성공 감사 행에 기록, TS 기본값 `["status", "steps"]`는 호출 측이 명시, `packages/server/approvals/service.ts:112-120`): 키 `(actor_id, operation, request_id)`, `payload_hash = sha256(JSON.stringify(Zod 파싱 결과))`. Rust는 요청 DTO의 필드 선언 순서를 해당 Zod 스키마 shape 순서와 같게 두고 그 순서로 직렬화한다(모듈별 해시 입력 차이는 모듈 Task 파일 0.2절 표를 따른다), 결과와 `authz_version` 저장, 같은 키+같은 hash는 저장 결과, 다른 hash는 409 `IDEMPOTENCY_KEY_REUSED`. `audit::write(tx, AuditEvent)`, `audit::write_failure(pool, AuditEvent)`(롤백 후 별도 트랜잭션), `version::check(current: i32, expected: i32) -> Result<(), ApiProblem>`(409 `VERSION_CONFLICT`).

  - 해시 입력은 operation마다 TS가 실제로 해시하는 값과 같아야 한다(예: 발주는 `sourceLineId`로 정렬한 `lines`와 `{id, supplierId, lines}`, 출력은 `{format, query, selectedIds}`). 각 operation은 `fn hash_input(req: &Req, extra: &<Op>HashCtx) -> Value`를 둔다. `<Op>HashCtx`에는 TS가 본문 밖에서 해시에 넣는 값을 명시한다(경로 `id`, 재조회한 `employeeId`, 서버가 계산한 급여 값 등). 해시 입력에 본문 밖 값이 없는 operation만 `HashCtx`를 생략한다. Zod 필드 순서 규칙은 파싱 결과를 그대로 해시하는 operation에만 적용한다. operation별 입력 구성은 모듈 Task 파일 0.2절 표를 따른다.
- [ ] **Step 1:** `command-vectors.mjs`: TS의 각 `command_results` 호출 지점(모듈 파일 0.2절 표)을 감싸 실제 직렬화 문자열과 SHA-256을 채집한다. 입력 사례: 필드 생략, null, 품목 순서 반전, `.default()`가 적용된 optional, `.transform()` 결과, 중첩 객체 안 배열, 한글. Rust `hash_input` 직렬화 바이트와 해시가 같다.
- [ ] **Step 2:** 테스트: 재전송, 다른 본문 409, 버전 충돌 409, 실패 감사가 롤백 뒤에도 남음.
- [ ] **Step 3:** `command-handoff.test.ts`(첫 쓰기 모듈 Task 3.1 이후 실행, 이후 쓰기 모듈마다 사례 추가): `api.via`로 TS가 처리한 요청 ID를 Rust에 재전송하면 같은 응답과 업무 행 변경 1회. 같은 요청 ID와 본문을 TS와 Rust에 동시에 보낸다(Promise.all 20회 반복). 두 쓰기 경로 모두 actor 잠금(`hashtextextended(actorId, 0)`)으로 직렬화되므로, 합격 조건은 모듈 Task 파일 0.6절 (6)의 operation별 기준을 따른다. 응답과 업무 행 변경, 감사 행 수는 Next 단독 실행에서 기록한 건수와 같아야 한다(예: 구매 반품 차변전표는 감사 2종 각 1건). 다른 본문의 재사용 오류도 operation별 TS 값이다. 파일럿 `projects.*`는 공통 `command()`를 쓰므로 두 응답이 같은 성공 상태와 본문이고, 업무 행 변경과 성공 감사는 각 1건이다. 같은 요청 ID에 다른 본문을 보내면 409 `IDEMPOTENCY_KEY_REUSED`다.
- [ ] **Step 4:** 구현, PASS, 커밋.

### Task 2.2: 재인가 쓰기 커널과 잠금

**Files:** Create `crates/kernel/src/{write.rs,lock.rs}`, `scripts/lock-inventory.mjs`, `scripts/lock-vectors.mjs`, `crates/kernel/tests/write.rs`

**Interfaces:**
- Produces:
  - `write::authorized_write(pool, actor: &Actor, operation: &str, required: &[Permission], f: impl AsyncFnOnce(Tx, Actor) -> (Tx, Result<T, ApiProblem>)) -> Result<T, ApiProblem>`(트랜잭션과 재조회한 Actor를 소유권으로 넘기고 돌려받아 수명 문제를 피한다): TS `approvalActor` + `approvalWrite`와 같다(`pg_advisory_xact_lock(hashtextextended(actorId, 0))`, `app_users` FOR SHARE 재조회, active/authz_version/현재 역할 정책 대조, 실패 감사).
  - `lock::xact_text(tx, key: &str)`(SQL `hashtextextended(key, 0)`), `lock::sha256_key(input: &str) -> i64`(SHA-256 앞 8바이트 signed big-endian).
- [ ] **Step 1:** `lock-inventory.mjs`: TS의 `pg_advisory*` 호출 12곳과 키 문자열을 목록으로 출력하고, Rust 소스의 `lock::` 호출 목록과 비교(모듈 이관 시마다 실행, 누락 실패).
- [ ] **Step 2:** `lock-vectors.mjs`: 사원 일괄 편집 키와 출력 키의 TS 벡터. Rust `sha256_key`가 같다.
- [ ] **Step 3:** 권한 버전이 바뀐 actor는 403, PASS, 커밋.

## Phase 3~8. 업무 모듈

`docs/superpowers/plans/2026-12-14-rust-backend-unification-modules.md`의 Task를 의존 표 순서대로 실행한다. 각 Task는 위 "모듈 이관 절차"를 따른다. 각 Phase 끝에 `scripts/test-clients.ps1 -Stage Web`을 실행한다.

## Phase 9. Worker와 출력

### Task 9.1: ax-worker

**Files:** Create `crates/worker/{Cargo.toml,src/main.rs,src/exports.rs,src/periodic.rs,src/render/xlsx.rs,src/render/pdf.rs}`, `crates/worker/tests/exports.rs`, `crates/groupware/src/exports/*`(출력 API), `db/migrations/<다음 번호>_export_job_lease.sql`, `scripts/export-reconcile.mjs`. Modify `crates/server/Dockerfile`(chromium, poppler-utils, Pretendard, 런타임 uid 10001), `compose.yaml`(worker: `ax-worker`, `boss-init` 제거)

**Routes(출력 API 3개):** `POST /api/exports`, `GET /api/exports/{id}`, `GET /api/exports/{id}/content`. Caddy `@rust`에 `/api/exports /api/exports/*`.

**Interfaces:**
- 마이그레이션: `export_jobs`에 `attempts integer not null default 0`, `next_run_at timestamptz`, `lease_until timestamptz`, `lease_token uuid`, `artifact_reserved_id uuid`(외래 키 없음), `artifact_object_key varchar(100)`, `owner varchar(10) not null default export_owner()`(`node` 또는 `rust`, 그 행을 처리할 Worker)를 추가한다. 소유자는 API가 아니라 DB가 정한다: 한 행짜리 표 `export_switch(owner varchar(10) not null)`(초기값 `node`)와 이 값을 읽는 `export_owner()` 함수(`VOLATILE`, INSERT 시점의 커밋된 값을 읽음)를 만든다. Next와 Rust 출력 API 모두 `owner`를 지정하지 않고 INSERT한다. 그래서 어느 API가 언제 INSERT하든, 그 시점의 전환 상태가 소유자가 된다. TS 코드는 바꾸지 않는다. Rust claim은 `owner = 'rust'`인 행만 잡는다. 같은 SQL에서 기존 종료 행을 종료 상태로 고정한다: `SUCCEEDED`, `DENIED`는 `attempts = 4`. `FAILED`는 살아 있는 pg-boss 작업이 없을 때만 `attempts = 4`다. 조건은 `NOT EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = 'employee-export' AND j.state IN ('created','retry','active') AND j.data->>'exportJobId' = e.id::text)`이다(`export_jobs e`, `id`는 uuid라 text로 바꿔 비교). 재시도 대기 중인 `FAILED`는 0으로 두고, 인수 대사가 `node_attempts`를 더한다. 빈 DB에서는 `pgboss` 스키마가 아직 없으므로(`boss-init`이 migrate 뒤에 실행됨) `DO` 블록에서 `to_regclass('pgboss.job')`이 NULL이면 pg-boss 조건을 건너뛴다. 38개가 적용된 기존 DB에서는 이 SQL이 처음 1건 적용되고, 재실행하면 0건이다.
- 재시도 규칙: 기존 pg-boss 설정(`retryLimit 3`, `retryDelay 5`, `retryBackoff true`, `scripts/migrate.ts:14-17`)을 따른다. 시도는 최대 4회(최초 1회 + 재시도 3회)다. k번째 시도가 실패하면 다음 지연은 pg-boss 12.33 계산식(`node_modules/pg-boss/dist/plans.js:2184-2190`)과 같은 `5초 * 2^(k-1) * (1 + random)`이다.
- 업무 상태: TS와 같다. 실패하면 `FAILED`이고 재시도 대기 중에도 `FAILED`로 보인다. 권한 거부는 `DENIED`, 성공은 `SUCCEEDED`, 진행 중은 `RUNNING`이다(`packages/server/exports/processor.ts:142,159,397,425`).
- Produces: `exports::claim_and_run(pool) -> Result<bool>`. `owner = 'rust'`, `attempts < 4`이고 다음 둘 중 하나인 1건을 `FOR UPDATE SKIP LOCKED`로 잡는다.
  - `status in ('PENDING','FAILED') and (next_run_at is null or next_run_at <= now())`
  - `status = 'RUNNING' and lease_until < now()`
  - `attempts = 4`인데 `RUNNING`이고 임대가 만료된 행은 실행하지 않고 `FAILED`(`GENERATION_FAILED`)로 바꾼다.
  - 잡은 뒤 `attempts + 1`, `lease_until = now() + 5분`, 새 `lease_token`을 기록한다. 산출물 ID는 `coalesce(artifact_id, artifact_reserved_id)`를 쓴다. TS가 이미 정한 `artifact_id`가 있으면 그 ID를 그대로 이어받는다(`processor.ts:247`). 이때 객체 키도 그 ID의 `file_objects.object_key`와 한 쌍으로 이어받는다(인수 대사가 `artifact_object_key`를 그 값으로 덮어쓰고 `artifact_reserved_id`를 비운다). 둘 다 없을 때만 새 UUID를 `artifact_reserved_id`에 기록한다. 아래에서 '산출물 ID'는 이 값이다. 객체 키도 처음 선점할 때 한 번 정해 `artifact_object_key`에 고정한다. 값은 `file_objects`(`id = 산출물 ID`)의 `object_key`가 있으면 그것, 없으면 그 시각의 `newObjectKey(산출물 ID)`다. 객체 키에는 UTC 연월이 들어가므로(`storage/fs.ts:142`), 고정하지 않으면 월 경계에서 재시도할 때 다른 경로가 나온다. 이후 시도는 이 값만 쓴다. 아래에서 '객체 키'는 이 값이다. 렌더링 중 60초마다 `lease_token`이 같을 때만 `lease_until`을 연장한다. 연장이 실패하면 작업을 중단한다.
- 산출물 처리 순서(TS `processor.ts:250-400`, `storage/fs.ts:95-105` 기준):
  1. 기존 파일 확인. 이 단계는 `export_jobs` 행을 `where id = $1 and lease_token = $2 FOR UPDATE`로 잡은 짧은 트랜잭션 안에서 한다. 임대 소유 확인이 실패하면 아무것도 하지 않고 끝낸다.
     - 행이 있고 크기와 SHA-256이 기록돼 있으며 파일도 있으면, 저장된 값으로 검증한다(TS `processor.ts:258-273`). 같으면 렌더링 없이 4단계로 가고, 다르면 실패로 처리한다.
     - 파일은 있는데 크기와 SHA-256이 기록된 `file_objects` 행이 없으면, `link` 뒤 커밋 전에 중단된 이 작업의 고아 파일이다. 같은 트랜잭션 안에서 지운다. 이 행 잠금과 임대 확인이 있으므로, 다른 Worker가 게시한 정상 파일을 지우는 일은 없다.
  2. 임시 파일로 렌더링하고 크기와 SHA-256을 계산한다(작업당 120초 제한, spec D12).
  3. 게시 트랜잭션 하나에서 다음을 모두 한다. 이 트랜잭션은 `export_jobs` 행을 `FOR UPDATE`로 잡고 있으므로, 그동안 다른 Worker의 `SKIP LOCKED` 선점은 이 행을 건너뛴다. 따라서 게시가 끝날 때까지 인수가 일어나지 않는다.
     - `where id = $1 and lease_token = $2 FOR UPDATE`로 임대 소유를 확인한다. 실패하면 롤백하고 임시 파일을 지운다.
     - `file_objects`를 넣거나(없을 때) TS처럼 PENDING 행의 `size`, `sha256`을 갱신한다(`processor.ts:325-345`). `export_jobs.artifact_id`를 산출물 ID로 설정한다.
     - 저장소 마커를 확인하고 임시 파일을 `link`로 객체 키에 게시한다. `link`는 대상이 있으면 실패하므로 덮어쓰지 않는다.
     - 커밋한다.
  4. 현재 권한을 다시 확인하고, `lease_token` 조건으로 `file_objects.state`를 바꾸고 `SUCCEEDED`를 기록한다.
- 과부하 방지(spec D12):
  - Worker는 한 번에 1건만 처리한다(TS `localConcurrency: 1`과 같다, `packages/server/jobs/queue.ts:55`).
  - 재시도 대상 오류만 재시도한다: DB 연결 오류, Chromium 비정상 종료, 렌더링 120초 초과, 저장소 일시 오류. 그 밖의 오류(데이터 불일치, 산출물 크기/해시 불일치, 예상 밖 산출물 상태)는 남은 시도와 관계없이 `attempts = 4`, `FAILED`로 끝낸다.
  - 연속 5건이 재시도 대상 오류로 실패하면 Worker는 60초 동안 새 작업을 선점하지 않는다. 이 동안 임대와 시도 횟수는 그대로이고, 다음 성공 1건이 연속 실패 수를 0으로 되돌린다.
  - `POST /api/exports`: 같은 actor의 `PENDING`, `RUNNING`, 재시도 대기 `FAILED`(`attempts < 4`) 행이 3건 이상이면 429 `EXPORT_LIMIT` "진행 중인 출력이 많습니다. 잠시 뒤 다시 시도하세요."로 거절한다. 같은 요청 ID 재전송은 이 검사보다 먼저 저장된 결과를 돌려준다. 이 검사는 actor 잠금 안에서 센다.
- `periodic::tick(pool)`: `pg_try_advisory_lock` 리더 1개만 실행한다. 파일 삭제, 채팅 보관(1000건이면 5초 후, 아니면 60초), 조직개편 적용 60초(`apps/worker/index.ts:20-38`와 같은 주기).

- [ ] **Step 1:** 파일 volume 접근 테스트: uid 10001 컨테이너가 기존 파일(0600) 읽기/쓰기 PASS.
- [ ] **Step 2:** `tests/integration/exports.test.ts`의 HTTP 가능한 부분은 `tests/api/exports.test.ts`로, 출력 재실행은 `crates/worker/tests/exports.rs`로 옮긴다. Next + Node Worker 기준선 PASS(pdftotext/pdftoppm 검사 유지).
- [ ] **Step 3:** `scripts/export-reconcile.mjs`와 시험을 만든다. pg-boss 행은 `data->>'exportJobId'`로 `export_jobs`에 연결한다(`packages/server/jobs/queue.ts:26-29`). pg-boss는 다시 선점할 때만 `retry_count`를 올린다(`plans.js:1776`). 그래서 첫 시도와 첫 재시도 대기 중에는 0이다.
  - 인수(`--takeover`): `owner = 'node'`인 행만 대상이고, 한 트랜잭션에서 처리한 뒤 `owner = 'rust'`로 바꾼다. 트랜잭션은 먼저 `LOCK TABLE export_jobs IN SHARE ROW EXCLUSIVE MODE`를 잡고 `export_switch.owner = 'rust'`로 바꾼다. 이 트랜잭션이 커밋된 뒤의 INSERT는 어느 API에서 오든 `owner = 'rust'`가 된다. 이전 API가 기존 요청 ID 조회 뒤 INSERT 전에 머물러 있던 요청(`exports/service.ts:32`)도 여기에 든다. 이 잠금은 INSERT의 `ROW EXCLUSIVE`와 충돌하므로, 경로 전환 전에 이전 API가 받은 출력 요청(요청 트랜잭션에서 INSERT와 감사를 함께 커밋, `exports/service.ts:56`)이 모두 커밋되거나 롤백된 뒤에 대상을 읽는다. 잠금을 잡은 동안 새 API의 INSERT는 잠시 기다린다. 다시 실행하면 이미 `rust`인 행은 대상이 아니므로 결과가 같다(멱등). `export_jobs.attempts`는 누적 시도 수의 기준이고 복귀는 이 값을 바꾸지 않는다.
    - 대사 대상 큐 행: `name = 'employee-export'`, `data->>'exportJobId' = e.id::text`이고 이 스크립트가 남긴 표시(`output->>'reconciledBy' = 'export-reconcile'`)가 없는 행이다. 같은 작업의 행은 모두 대상이다. TS는 `boss.send`와 `dispatched_at` 갱신을 따로 하고 `standard` 큐는 `singletonKey`만으로 중복을 막지 않으므로(`queue.ts:25-33`, `plans.js:805`) 행이 여럿일 수 있다. 표시는 이전 인수에서 이미 더한 행을 다음 인수(복귀 뒤)에서 다시 더하지 않게 한다.
    - 행별 시도 수: `started_on IS NULL`이면 0, 아니면 `retry_count + 1`이다(pg-boss는 다시 선점할 때만 `retry_count`를 올린다, `plans.js:1774-1776`). 상태와 관계없이 같은 식이다.
    - 1) 업무 상태가 `SUCCEEDED` 또는 `DENIED`이면 상태와 시도 수를 그대로 둔다. TS가 성공을 커밋한 뒤 pg-boss가 완료를 기록하기 전에 중단되면 큐 행이 `active`로 남을 수 있다(`processor.ts:397`, `manager.js:569`).
    - 2) 그 밖의 행은 `attempts = least(4, attempts + 대상 큐 행들의 시도 수 합)`이다. 대상 큐 행 중 `failed`가 하나라도 있으면 `attempts = 4`다.
    - 3) `attempts = 4`이면 `status = 'FAILED'`, `error_code`가 비어 있으면 `GENERATION_FAILED`로 끝낸다. Node Worker는 이미 멈췄으므로 `active` 큐 행의 시도도 중단된 시도다.
    - 4) `attempts < 4`이고 살아 있는 대상 큐 행(`created`, `retry`, `active`)이 있으면 `lease_until = NULL`, `lease_token = NULL`이다. 업무 상태는 `RUNNING`일 때만 `PENDING`으로 바꾼다. `FAILED`(재시도 대기)와 `PENDING`은 그대로 둔다. 그래서 GET 응답이 TS와 같다(`processor.ts:425`, `exports/service.ts:121`). claim은 `FAILED`도 잡는다. `next_run_at`은 `active`가 있으면 지금, 없으면 살아 있는 행들의 `start_after` 중 가장 이른 값이다(무작위 지연 보존). 업무 행이 `RUNNING`으로 남은 경우는 TS가 `RUNNING`을 커밋한 뒤 중단된 경우다(`processor.ts:142`, `plans.js:2076`).
    - 5) `attempts < 4`이고 살아 있는 대상 큐 행이 없으면:
      - `status = 'PENDING'`이고 `dispatched_at IS NULL`이면 그대로 둔다. Node가 아직 등록하지 않은 작업이고 Rust가 처리한다.
      - 그 밖의 행(`RUNNING`, `FAILED`, 발송된 `PENDING`)은 종료로 본다: `attempts = 4`, `status = 'FAILED'`, `error_code`가 비어 있으면 `GENERATION_FAILED`. 여기에는 다음이 포함된다.
        - 마지막 시도 중 강제 종료된 경우
        - `dispatched_at` 갱신이 실패한 채 실행된 경우
        - pg-boss가 보존 기간(기본 7일, `plans.js:86, 2568`)이 지난 큐 이력을 지운 경우
        - Node 발송 루프는 `PENDING`이면서 `dispatched_at IS NULL`인 행만 보내므로(`queue.ts:21`), 현재 TS에서도 이 행들은 다시 실행되지 않는다. 실행 횟수는 바뀌지 않고, 멈춘 상태가 `FAILED`로 보이게 된다.
    - 6) 산출물 쌍: `artifact_id`가 있으면 `artifact_object_key = (그 file_objects.object_key)`, `artifact_reserved_id = NULL`이다.
    - 7) 대상 큐 행 중 `completed`, `failed`가 아닌 행은 `state = 'cancelled'`로 바꾸고, 모든 대상 큐 행의 `output`에 `reconciledBy: "export-reconcile"`을 더한다.
    - 8) `owner = 'rust'`. 결과 표는 `output/export-reconcile.json`에 남긴다.
  - 복귀(`--rollback`): `owner = 'rust'`인 행만 대상이다. 먼저 한 트랜잭션에서 인수와 같은 테이블 잠금을 잡고 `export_switch.owner = 'node'`로 바꾼 뒤 커밋한다. 이후의 INSERT는 어느 API에서 오든 `owner = 'node'`이고 `dispatched_at IS NULL`인 `PENDING`이므로 Node 발송 루프가 보낸다. 그다음 `owner = 'rust'` 행을 처리한다. 행마다 한 트랜잭션에서 아래를 처리하고 `owner = 'node'`로 바꾼다. 큐 등록은 pg-boss `send`의 `db` 옵션(`manager.js:1144`)으로 같은 트랜잭션에서 한다. 그래서 중간에 중단돼도 등록과 소유 변경이 함께 반영되거나 함께 취소되고, 다시 실행해도 같은 작업이 두 번 등록되지 않는다.
    - 종료 행(`SUCCEEDED`, `DENIED`, `attempts = 4`인 `FAILED`): `owner`만 바꾼다.
    - `attempts = 4`인 `RUNNING`: `FAILED`(`GENERATION_FAILED`)로 끝낸다. 4번째 시도가 끝나지 않은 행이고, claim의 임대 만료 규칙과 같다.
    - `attempts = 0`, `status = 'PENDING'`, `dispatched_at IS NULL`: 등록하지 않는다. Node 발송 루프(`queue.ts:21`)가 등록한다.
    - 나머지(`attempts < 4`인 `PENDING`, `RUNNING`, `FAILED`. Rust가 한 번이라도 시도한 행 포함):
      - `RUNNING`은 `PENDING`으로 바꾸고 `lease_until`, `lease_token`을 비운다. `dispatched_at`이 비어 있으면 지금 시각으로 채운다.
      - `artifact_object_key`에 파일이 있는데 크기와 SHA-256이 기록된 `file_objects` 행이 없으면 고아 파일로 보고 지운다(파일이 없으면 넘어가므로 다시 실행해도 안전하다). Node 처리기는 메타데이터가 없으면 객체 키를 새로 계산하므로(`processor.ts:253`), 지우지 않으면 파일이 두 개 남는다.
      - `artifact_id`가 비어 있으면 `artifact_reserved_id`, `artifact_object_key`도 비운다. Node가 새 ID와 키를 정하고, 다음 인수 때 그 `artifact_id`와 `object_key`를 한 쌍으로 이어받는다.
      - Node 처리기는 `SUCCEEDED`/`DENIED`가 아닌 행을 처리한다(`processor.ts:222`).
      - 등록 값은 아래와 같다. `retryLimit = 3 - attempts`는 항상 0 이상이다(pg-boss는 음수를 거부한다, `attorney.js:565`).
    - `boss.send("employee-export", {exportJobId, actorId}, {singletonKey: id, retryLimit: 3 - attempts, retryDelay: 5 * 2^attempts, retryBackoff: true, startAfter: next_run_at, db: tx})`(`tx`는 소유 변경과 같은 트랜잭션)
    - `retryDelay: 5 * 2^attempts`는 새 작업의 `retry_count`가 0부터 다시 세어도 기존 작업과 같은 지연이 나오게 한다.
  - 멱등 시험: Rust Worker를 켜기 전 `--takeover`를 두 번 실행해도 `attempts`, `status`, `next_run_at`, `owner`가 같다(`dispatched_at`이 있는 첫 실패 후 `retry` 작업은 두 번째 실행 뒤에도 `attempts = 1`, `FAILED`(TS 조회 응답과 같음), `next_run_at = start_after`). `--rollback`도 두 번 실행해도 큐 행이 작업당 하나다. 등록 직후 중단(트랜잭션 롤백)한 뒤 다시 실행해도 하나다.
  - `dispatched_at IS NULL`인 `RUNNING`이고 큐 이력이 없는 행: `attempts = 4`, `FAILED`
  - 업무 상태 `RUNNING`이고 `retry` 행 둘이 각 2회를 소비한 경우: `attempts = 4`, `FAILED`(PENDING으로 남지 않음)
  - 진행 중 요청 시험(시험 훅으로 기존 요청 ID 조회 직후, INSERT 전에 요청을 멈춤): Next POST를 멈춘 채 경로 전환과 `--takeover`를 끝낸 뒤 재개하면 새 행은 `owner = 'rust'`이고 Rust Worker가 `SUCCEEDED`로 끝낸다. INSERT를 실행한 뒤 커밋 전에 멈춘 상태에서 인수가 시작되면(`BEGIN`만으로는 INSERT 잠금이 걸리지 않는다) 인수는 테이블 잠금에서 기다렸다가 그 행을 처리한다. 복귀도 같은 두 경우를 Rust API로 확인하고, 행은 `owner = 'node'`로 Node Worker가 끝낸다.
  - 재시도 대기(`FAILED`, 큐 `retry`) 작업은 인수 전후 `GET /api/exports/{id}`의 `status`가 `FAILED`로 같다.
  - 중복 큐 행 시험: 같은 작업에 `retry`(1회 실패) 행과 `created` 행이 함께 있으면 `attempts = 1`.
  - 발송된 작업의 큐 이력이 없는 시험: 업무 상태 `RUNNING`, `PENDING`, `FAILED` 모두 `attempts = 4`, `FAILED`, 재실행 없음.
  - 왕복 시험: 인수, 복귀, Node 선점 전 재인수 순서에서 누적 시도 수가 보존되어 총 실행이 4회를 넘지 않아야 한다.
  - 환산 규칙은 실제 pg-boss 12.33에 실패 0, 1, 2, 3회를 일으켜 읽은 `state`, `retry_count`, `start_after` 값으로 fixture 시험을 만들어 고정한다.
- [ ] **Step 4:** 전환 절차(순서 고정):
  1. Node `worker` 서비스를 멈춘다. 5초 주기 발송(`dispatchPendingExports`)과 pg-boss 소비자가 함께 멈춘다.
  2. 출력 API 3개를 Rust로 전환한다. 소유자는 아직 `node`이고, 다음 단계에서 바뀐다.
  3. `export-reconcile.mjs --takeover`를 실행한다.
  4. Rust Worker를 기동하고, 대사 표의 미완료 건이 모두 `SUCCEEDED`, `DENIED` 또는 4회 실패한 `FAILED`가 되는지 확인한다. 기존 종료 행은 다시 실행되지 않아야 한다.
  - 복귀 순서: 출력 경로 next, Rust Worker 중지, `--rollback`, Node Worker 기동. 소유자는 `--rollback`의 첫 트랜잭션에서 `node`로 바뀐다. 경로 전환 순서와 진행 중 요청에 관계없이 INSERT 시점의 전환 상태가 소유자를 정한다.
- [ ] **Step 5:** 시험(`crates/worker/tests/exports.rs`):
  - 렌더링 중 종료 후 임대 만료로 인수: 산출물 1개
  - 동시 Worker 2개: 1개만 처리
  - 게시 직전 중단과 게시 직후 중단: 재처리 시 같은 `artifact_reserved_id`, 파일 1개, 크기/SHA-256 불일치는 실패
  - 임대가 만료된 이전 Worker: 메타데이터 저장, 게시, 완료 모두 반영되지 않음
  - 게시 트랜잭션 중 임대 만료: 다른 Worker가 그 행을 선점하지 못함
  - `link` 후 커밋 전 중단: 다음 시도가 고아 파일을 지우고 파일 1개로 완료
  - 게시 직후 완료 전 중단: 다음 시도가 저장된 해시로 기존 파일을 검증하고 렌더링 없이 완료
  - 재시도 대상이 아닌 오류: 1회 만에 종료 `FAILED`
  - 연속 5건 실패 뒤 60초 동안 선점 없음, 이후 재개
  - 같은 actor의 4번째 출력 요청은 429 `EXPORT_LIMIT`, 같은 요청 ID 재전송은 저장된 결과
  - 복귀: Rust에서 1회 실패한 `FAILED`(attempts 1) 행이 Node에서 다시 처리됨, `RUNNING` 행은 PENDING으로 초기화된 뒤 처리됨, `attempts = 4`인 `RUNNING` 행은 등록 없이 `FAILED`
  - Rust에서 2회 실패, 복귀, Node 선점 전 재인수 후 남은 시도는 2회
  - Rust에서 2회 실패, 복귀, Node에서 2회 실패(pg-boss `failed`) 후 재인수: `attempts = 4`, 다시 실행되지 않음
  - TS가 `SUCCEEDED`를 커밋했고 큐 행이 `active`로 남은 경우: 인수 후에도 `SUCCEEDED` 유지, 재실행 없음
  - Rust 2회 실패, 복귀, Node 2회 실패 후 pg-boss 행이 보존 기간으로 삭제된 뒤 재인수: `attempts = 4`, 재실행 없음
  - TS가 `RUNNING`을 커밋한 뒤 중단되고 큐 행이 `retry`인 상태에서 인수: `next_run_at` 이후 Rust가 선점해 완료
  - Rust가 ID/키 A를 예약하고 게시 전 실패, 복귀 후 Node가 ID/키 B로 파일과 `artifact_id`를 기록하고 중단, 재인수: Rust는 B의 ID와 키로 완료, 다운로드 파일과 저장 해시 일치, 파일 1개
  - 월 경계: 1월 31일에 `link` 뒤 커밋 전 중단, 2월 1일 재시도 시 고정된 객체 키의 고아 파일을 지우고 파일 1개로 완료
  - 마이그레이션 SQL이 기존 DB(pgboss 스키마 있음)와 빈 DB(없음) 모두에서 오류 없이 적용됨
  - 다른 Worker가 게시와 완료를 커밋한 뒤 재개한 이전 Worker: 임대 확인 실패로 고아 판정과 삭제를 하지 않고 정상 파일 유지
  - TS가 `artifact_id`와 PENDING `file_objects`를 남긴 재시도 행: Rust가 같은 산출물 ID와 객체 키로 완료, 산출물 1건(`tests/integration/exports.test.ts:73` 조건과 같음)
  - 완료 전 권한 회수: `DENIED`
  - 4회 실패 후 종료 `FAILED`, 4번째 시도의 임대 만료는 5번째 실행 없이 `FAILED`
  - 재시도 지연 범위가 5~10초, 10~20초, 20~40초
  - 마이그레이션 전부터 있던 `SUCCEEDED`/`DENIED` 행과 재시도가 끝난 `FAILED` 행은 실행되지 않음, 살아 있는 pg-boss 재시도가 있는 `FAILED` 행은 인수되어 남은 시도만큼 실행됨
  - 대사 스크립트: pg-boss 상태별 fixture로 인수와 복귀를 왕복한 뒤 남은 시도 수와 다음 지연이 보존되고, 같은 작업이 두 번 등록되지 않음
- [ ] **Step 6:** 커밋.

## Phase 10. 전환 완료와 제거

### Task 10.1: 경로 전수 확인

- [ ] `scripts/route-baseline.mjs`가 `apps/web/app/api`의 경로/메서드를 펼친 기준표 `tests/api/route-baseline.json`을 만들어 커밋한다(인증 catch-all은 Task 1.3 목록으로 펼치고, `/api/internal/*`과 `/api/chat/live` WS는 별도 분류). 이후 Next 소스가 삭제돼도 이 표가 기준이다.
- [ ] `scripts/route-coverage.mjs`: 기준표의 경로/메서드가 `ax-server` OpenAPI와 WS 목록에 모두 있는지 검사. 누락 0.
- [ ] Caddyfile에서 `/api/*` 전체를 `api:8081`로, `web:3000` 제거, `upstreams.json` 전부 `rust`. `pnpm api:check`(기준표와 OpenAPI 비교, Zod 계약과 OpenAPI 스키마 비교)를 `pnpm check`에 추가.

### Task 10.2: 화면의 Next 제거

**Files:** Modify `apps/web-portal/main.tsx`, `apps/web/app/home/*`, `apps/web/app/my-profile/*`, `apps/web/app/desktop-link/*`, `apps/web/app/login/LoginScene.tsx`, `packages/contracts`(로더 반환 타입 `WorkspaceHome`, `MyProfile`, `Reviewer`)

- [ ] 로더 3개를 `/api/home`, `/api/my-profile/view`(포털 `apps/web-portal/Profile.tsx:9`가 이미 쓰는 경로), `/api/desktop-reviewer` 호출로 바꾸고 타입을 `packages/contracts`로 옮긴다. `next/image`는 `<img>`로, `next/navigation`/`next/headers` 사용 제거.
- [ ] `apps/web-portal`의 라우트 표에 `apps/web/app`의 화면 경로를 모두 명시한다(`scripts/portal-routes.mjs`가 기존 `page.tsx` 경로 목록과 비교, 누락 0).
- [ ] `pnpm build`(포털), `tsc --noEmit` PASS, e2e 전체 PASS, 포털의 모든 화면 경로가 로그인 후 200.

### Task 10.2a: Next 종료 전 마지막 인계 시험

- [ ] Task 10.3에서 Next 빌드와 `web` 서비스를 빼기 전에 `auth-handoff.test.ts`, `command-handoff.test.ts`(`api.via("next")` 사용)를 마지막으로 실행해 PASS를 기록한다. Task 10.4에서 이 두 파일은 `api.via("next")` 사례를 지우고, Rust 단독 회귀(`api.via("rust")`와 Caddy 경유)만 남긴다.

### Task 10.3: 스크립트와 이미지

**Files:** Modify `Dockerfile`(Next 빌드 단계 제거, tools 단계는 테스트용 Node 유지), `scripts/workspace.mjs`, `scripts/test-clients.ps1`(test-web/test-worker 대신 api/worker), `compose.yaml`(web, worker(Node), migrate(Node) 제거), `scripts/check-boundaries.ts`(Next/Drizzle 규칙 정리, 화면 import 규칙 유지), `package.json`

- [ ] 마이그레이션 `db/migrations/<번호>_export_owner_rust.sql`: `UPDATE export_switch SET owner = 'rust'`. Node Worker가 없는 최종 설치에서 빈 DB도 Rust Worker가 출력을 처리하게 한다. 기존 설치는 Task 9.1의 `--takeover`로 이미 `rust`이므로 바뀌지 않는다. 이 단계부터 `--rollback`은 쓰지 않는다(Node Worker가 없음).
- [ ] 빈 DB에서 `pnpm start`: migrate, seed, api, worker, portal 기동, 3190 로그인 PASS. 이어서 첫 출력 `POST /api/exports`가 `SUCCEEDED`에 도달하고 행의 `owner = 'rust'`인지 확인한다.

### Task 10.4: 삭제 (사용자 확인 후)

- [ ] 삭제 목록을 사용자에게 보여 주고 확인을 받는다: `apps/web/app/api`, Next 전용 파일(`next/*`를 import하는 파일과 Next 진입점: `apps/web/app/page.tsx`, `apps/web/app/layout.tsx`, `apps/web/next.config.ts`, `apps/web/next-env.d.ts`, Task 10.2에서 바꾼 뒤에도 남은 `next/*` import 파일. 목록은 `scripts/next-only-files.mjs`가 만든다),  `packages/server`, `apps/worker`, `scripts/{seed.ts,business-fixtures.ts,migrate.ts,boss-init.ts}`, `tests/integration`(TS Service 테스트와 `receipt-parity.mjs`), `tests/unit`의 서버 import 11개(finance-statements, leave, overnight-shift, payout-report, payroll-profiles, payroll-salary-basis, payroll-tax, payroll-withholding, payroll, report, shared-helpers), 의존성 next, better-auth, drizzle-orm, drizzle-kit, pg-boss, nodemailer, imapflow, mailparser, playwright(서버용). 테스트용 `pg`, `exceljs`, `@playwright/test`는 유지.
- [ ] 업무 화면의 `apps/web/app/<경로>/page.tsx`(포털 `apps/web-portal/main.tsx`가 lazy import하는 파일)는 지우지 않는다. 화면 폴더의 이름이나 위치 정리는 이 계획의 범위 밖이다.
- [ ] 삭제 후 `pnpm install`, `pnpm check`(`api:check`가 보존한 `tests/api/route-baseline.json`과 OpenAPI 비교), `pnpm test`, `cargo test --workspace` PASS.

### Task 10.5: 전체 회귀와 배포

- [ ] `scripts/test-clients.ps1 -Stage All`(tool-env.ps1 적용) 통과: HTTP 테스트, Chromium e2e, Windows, PWA.
- [ ] 빈 DB에서 migrate/seed/기동 PASS, 기존 로컬 DB(volume 보존)로 3190 재배포 시 migrate 0건, 기존 세션 유지, 주요 경로 200.
- [ ] README, ARCHITECTURE.md, TECH_STACK.md, ADR 0003(Rust 단일 백엔드), docs/PROGRESS.md 갱신. 커밋, 푸시.

## Phase 11. 최종 문서

- [ ] diagram-design 스킬로 Rust 단일 백엔드 구조도와 신입 개발자용 기술 안내 문서를 다시 만든다(`output/tech-guide`).
