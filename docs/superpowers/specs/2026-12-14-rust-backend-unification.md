# Rust 백엔드 단일화 설계

2026-12-14 작성. 상태: 2차 검증 대기. 1차 검증(critic, Codex 모두 부적합)의 지적은 아래 "1차 검증 반영"에 정리했다.

## 목표

Next Route Handler, TypeScript 업무 Service, Better Auth, Drizzle 실행 경로, Node Worker를 Rust 서버(`ax-server`) 하나와 Rust Worker(`ax-worker`) 하나로 바꾼다. 화면(React/Vite 포털, Tauri, PWA)과 HTTP 계약은 바꾸지 않는다. 전환이 끝나면 Next와 Node 백엔드 코드를 저장소에서 제거한다.

근거: ADR 0001 "하나의 Rust 서버와 별도 Rust Worker를 운영한다"(ARCHITECTURE.md 목표 경계), PLATFORM_ARCHITECTURE_V0_3 "API와 Worker는 같은 이미지에서 다른 명령으로 실행한다".

## 현재 규모 (2026-12-14 조사)

| 항목 | 값 |
| --- | --- |
| Next route.ts / 메서드 핸들러 | 115 / 167 (JSON 112, 파일 다운로드 3) |
| packages/server | TS 134개 파일, 34,629줄 |
| 테이블 / 마이그레이션 | 137 / 38 (`drizzle.__drizzle_migrations` 38행) |
| packages/contracts | 54개 파일, 화면이 53개 사용 |
| 통합 테스트 | 63개 파일. 모두 TS Service를 직접 호출 |
| e2e / 기기 테스트 | Playwright 78개 spec, Windows/PWA 검사. DB 직접 접근 없음 |
| 기존 Rust | `crates/server` 약 250줄, 입고 장부 GET 1개, 테스트 0개 |

## 결정

### D1. 크레이트 구성 (Cargo workspace, 루트 `Cargo.toml`)

| 크레이트 | 책임 |
| --- | --- |
| `ax-kernel` | 설정, `ApiProblem` 오류, DB pool(statement_timeout 5s, max 5), 트랜잭션, UTC 벽시계 시간, 금액(`rust_decimal`), 멱등 명령, 쓰기 커널(재인가 + advisory lock + 실패 감사), 감사 기록, 버전 충돌, 같은 출처/JSON 검사, 업무 시간대, 문서 번호, LIKE 이스케이프, 스프레드시트 셀 |
| `ax-auth` | Better Auth 호환 쿠키 서명, scrypt, 세션, Bearer, 레이트리밋, 비밀번호/OIDC/기기 코드 로그인, 요청 컨텍스트, 역할 정책(`policyForRole`), 필드 권한 |
| `ax-rules` | `packages/core`의 서버 계산(세금, 연차, 근무제, 사회보험, 퇴직, 공휴일, 조직개편, RFQ, 세금계산서) |
| 업무 크레이트 9개 | `ax-org`(조직, 사원, 인사기록, 발령, 채용, 평가), `ax-time`(근태, 휴가, 근무제, 공휴일), `ax-pay`(급여, 급여 기준, 퇴직/퇴직금, 복리후생), `ax-approval`(결재, 결재선, 교육, 내 신청), `ax-purchasing`, `ax-sales`, `ax-finance`(회계, 자산, 재고평가), `ax-ops`(생산, 로트, 부적합, 외주, 설비, 프로젝트), `ax-groupware`(메일, 채팅, 파일, 감사 조회, 홈/내 정보, 출력 작업) |
| `ax-server` (bin) | Axum 라우터 병합, utoipa OpenAPI, 채팅 WebSocket, `migrate` 하위 명령 |
| `ax-worker` (bin) | 출력 작업, 파일 삭제, 채팅 보관 정리, 조직개편 적용 |

- 업무 크레이트는 자기 테이블만 바꾼다. 다른 모듈의 변경은 그 크레이트의 공개 함수로 부른다(현재 TS 호출 관계 유지). 순환 호출(근태와 휴가, 회계와 ERP)은 같은 크레이트로 묶거나 회계 전기 커널을 `ax-finance`의 공개 함수로 둔다.
- 이미지 하나(`crates/server/Dockerfile`)에 두 바이너리를 넣고 Compose `command`로 나눈다. 런타임 사용자는 파일 volume 소유자 uid 10001에 맞춘다.

### D2. 인증: Better Auth와 바이트 단위 호환으로 Rust가 직접 처리

기존 사용자, 비밀번호 해시, 로그인 중인 세션을 그대로 쓴다.

- 같은 테이블: `user`, `session`, `account`, `verification`, `device_code`, `app_users`
- 쿠키: 이름 `better-auth.session_token`(HTTPS면 `__Secure-` 접두사), HttpOnly, SameSite=Lax, Path=/, Max-Age 604800. 값은 `encodeURIComponent(token + "." + base64(HMAC-SHA256(secret, token)))`이고 서명은 패딩 포함 44자. DB에는 서명 없는 토큰만 저장.
- secret 우선순위: `BETTER_AUTH_SECRETS`, `BETTER_AUTH_SECRET`, `AUTH_SECRET`. local/test 밖에서 없으면 기동 실패.
- 비밀번호: scrypt N=16384, r=16, p=1, dkLen=64, 저장 `salt:key`(소문자 hex). salt 입력은 hex 문자열의 UTF-8 바이트. 비밀번호는 NFKC 정규화, 최대 128자.
- 세션: 7일, 1일 지나면 DB 만료 연장, 만료 행은 조회 시 삭제. `timestamp without time zone`은 UTC 벽시계로 다룬다.
- Bearer: 원문 토큰이고 `desktop_authorized=true`이며 만료 전인 세션만. Bearer가 쿠키보다 우선.
- 레이트리밋: 기본 100회/60초, `/device/code` 12, `/sign-in/social` 30, `/sign-in/username` 30. 응답 429와 `x-retry-after`.
- OIDC(`local-oidc`): callback `${APP_ORIGIN}/api/auth/callback/local-oidc`, state는 `verification` 행(`auth-state:<state>`, 10분)과 서명 쿠키 `state`(Max-Age 300) 동시 확인, PKCE verifier 128자, nonce/iss 검사, 이메일 `fixture-<sha256(sub) 앞 24자>@example.invalid`.
- 기기 코드: client `isu-workspace`, user_code 8자, device_code 40자, 5분, 간격 5초(DB는 밀리초 5000). `/device`, `/device/approve`, `/device/deny`는 `x-ax-desktop-review: 1` 필요, approve/deny는 Origin이 APP_ORIGIN과 정확히 같아야 함. 승인자 조건은 `getDesktopReviewer`와 같다(local-oidc 계정, 현재 세션 desktop_authorized=false). `/device/token` 성공 시 새 세션 desktop_authorized=true, `x-ax-device-cookie: 1`이고 같은 출처면 쿠키 발급 후 `{authorized:true}`.
- 유지할 엔드포인트: 화면과 테스트가 실제로 부르는 것만. `sign-in/username`, `sign-in/email`(활성, `emailAndPassword.enabled=true`), `sign-in/social`, `callback/local-oidc`, `sign-out`, `get-session`, `device/code`, `device`, `device/approve`, `device/deny`, `device/token`. `sign-up/email`은 지금처럼 차단 응답만 준다. 나머지 Better Auth 기본 엔드포인트는 만들지 않는다.
- 화면의 `better-auth/react` `authClient`(signIn.username, signIn.social, signOut)는 같은 엔드포인트를 부르는 fetch 함수로 바꾼다.
- 요청 컨텍스트: credential 계정은 `(local-password, username)`, OIDC 계정은 `(OIDC_ISSUER, sub)`로 `app_users`를 찾는다. 현재 TS 조회는 `ORDER BY` 없는 `LIMIT 1`이다. Phase 1에서 TS(`packages/server/auth/context.ts`)와 Rust 모두 `ORDER BY account.created_at, account.id`로 같은 결정 규칙을 쓴다. 두 provider를 가진 사용자 수를 먼저 조회해 기록한다. 그 외 동작 변경은 없다.

### D2-1. 세션 수명 (Better Auth 1.7.7 `api/routes/session.mjs` 기준)

- 일반 로그인: DB `expires_at` = 지금 + 7일, 쿠키 Max-Age 604800.
- `rememberMe=false`: DB 만료 1일, 쿠키 Max-Age 생략, 서명된 `better-auth.dont_remember` 쿠키 발급. 이 쿠키가 있거나 `disableRefresh`면 갱신하지 않는다.
- 갱신 조건: `expires_at - 7일 + 1일 <= 지금`. `get-session` 응답은 DB와 세션 쿠키를 함께 갱신한다. 업무 API의 세션 확인(TS `auth.api.getSession` 내부 호출)은 DB만 갱신하고 Set-Cookie를 보내지 않는다. Rust도 이 두 경로를 구분한다.
- 만료 세션은 조회 시 쿠키 삭제와 행 삭제.
- `session` INSERT는 `updated_at`을 명시한다(DB default 없음).
- Bearer: 미만료 `desktop_authorized=true` 행의 원문 토큰만. 잘못된 Bearer는 유효한 쿠키가 함께 있어도 401이며 `/api/auth` 엔드포인트에도 적용한다.
- 레이트리밋: 설치본의 `getIP`(설정이 없으면 기본 헤더 `x-forwarded-for`의 단일 값, 정하지 못하면 경로별 공용 버킷 `no-trusted-ip`)와 기본 특수 규칙, 메모리 저장을 그대로 따른다. `/device` GET은 300초에 5회.
- 기기 승인: 비밀번호 전용 계정 세션의 approve는 401(`활성 SSO 업무 계정이 필요합니다.`), 승인 권한 없는 SSO 세션은 403. `/device` 최초 조회자가 코드를 선점하고 다른 승인자는 거부. `/device/token`은 `authorization_pending`, `slow_down`, `access_denied`, `expired_token`과 동시 교환 1회 성공을 Better Auth와 같게 응답.
- OIDC: TS가 만든 진행 중 요청(`auth-state:<state>` verification JSON + 서명 `better-auth.state` 쿠키)을 Rust 콜백이 받아 처리할 수 있어야 한다. PKCE S256, nonce, discovery JWKS 서명/issuer/audience 검사, callbackURL 동일 출처 제한, 실패 시 errorURL 리디렉션.

### D3. 계약: HTTP 응답이 기준, Zod 계약은 화면용으로 유지

- JSON 필드 이름, 상태 코드, 오류 본문 `{code, message, correlationId}`, 한국어 메시지 문자열을 TS와 같게 한다.
- `packages/contracts`는 화면 타입으로 남긴다. HTTP 테스트가 Rust 응답을 Zod 스키마로 파싱해 계약을 검사한다.
- utoipa로 OpenAPI를 내보내고 `pnpm api:check`를 `pnpm check`에 넣는다.

### D4. 검증: HTTP 우선 동등성

1. 통합 테스트를 HTTP 테스트(`tests/api`)로 옮긴다. DB 준비와 결과 확인은 지금처럼 SQL로 하고, Service 호출만 로그인된 HTTP 호출로 바꾼다.
2. 옮긴 테스트가 Next 백엔드에서 먼저 통과해야 한다(기준선).
3. 같은 테스트를 Rust 백엔드에서 통과시킨다. Caddy 경로만 바꾸므로 테스트 코드는 같다.
4. e2e와 Windows/PWA 검사는 그대로 쓴다.
5. 서버 계산 규칙은 TS 단위 테스트의 입력/기대값을 Rust `#[test]`로 옮긴다. 화면과 서버가 함께 쓰는 규칙(역할 정책, 시간대, 근무일)은 TS가 만든 벡터 JSON을 Rust가 읽어 같은지 검사한다.

### D5. 전환 방식: Caddy 경로 단위

- 모듈이 통과할 때마다 Caddyfile의 해당 `/api/...` 경로를 `ax-server`로 돌린다. 문제가 생기면 그 경로만 되돌린다.
- 전환 기간에 TS와 Rust가 같은 테이블에 쓴다. 한 경로는 한쪽만 처리한다. 쓰기 커널의 advisory lock 키와 출력 작업 lock 키(`sha256("export:"+id)` 앞 8바이트)는 양쪽이 같게 계산한다.
- Rust가 `/api/auth`를 넘겨받아도 Next는 같은 테이블과 같은 secret으로 세션을 읽으므로 남은 Next 경로가 계속 동작한다.

### D6. Worker

- pg-boss를 쓰지 않는다. `export_jobs`를 `FOR UPDATE SKIP LOCKED`로 가져간다. 전환 전 처리 중 작업이 없을 때 바꾼다.
- 주기 작업(파일 삭제, 채팅 보관 정리 60초, 조직개편 적용 60초)은 advisory lock으로 한 인스턴스만 실행한다.
- xlsx는 `rust_xlsxwriter`(최대 2000행, `spreadsheetText` 규칙), PDF는 `chromiumoxide`로 같은 HTML 템플릿을 Chromium에서 인쇄(최대 100행, 10쪽 이하, Pretendard 내장). 이미지에 chromium과 poppler-utils를 넣는다.
- 메일은 HTTP 요청 안에서 처리한다: `lettre`(SMTP), `async-imap` + `mail-parser`(IMAP).

### D7. 채팅 WebSocket

`ax-server`가 `/api/chat/live`를 직접 받는다. `sqlx::PgListener`로 `ax_chat_events`를 듣고, Origin 정확 일치, 업그레이드 시 세션 확인, 20초 heartbeat와 이벤트마다 권한 재확인, 종료 코드 4401/4403/1008/1011/1012/1013을 그대로 둔다. Next rewrite는 제거한다.

### D8. 마이그레이션

SQL과 저널은 `db/migrations`(저장소 루트)로 옮겨 이미지에 넣는다. `ax-server migrate`가 Drizzle 저널과 호환되게 실행한다: `drizzle.__drizzle_migrations`의 `max(created_at)`보다 나중인 `meta/_journal.json` 항목을 한 트랜잭션으로 적용한다. 기존 DB는 아무 작업 없이 이어진다. 새 마이그레이션은 SQL 파일과 저널 항목을 `ax-server migrate new <이름>`으로 만든다. Flyway 전환은 이 작업 범위가 아니다.

### D9. 화면 정리

- 서버 컴포넌트 로더 3개(`loadWorkspaceHome`, `loadMyProfile`, `loadReviewer`)를 API 호출로 바꾸고, 반환 타입은 `packages/contracts`로 옮긴다.
- `next/image`, `next/navigation`, `next/headers`, `layout.tsx`, `page.tsx` 같은 Next 전용 파일을 포털 기준으로 정리한다. 업무 화면 경로 `apps/web/app/<경로>`는 그대로 둔다.
- `packages/core`는 화면이 쓰는 모듈(time-zone, authz, day-work, brand, work-regimes, social-insurance, severance-tax, national-holidays, attendance)만 남긴다.

### D10. 제거 (사용자 확인 후)

`apps/web/app/api`, `packages/server`, `apps/worker`, `next.config.ts`, Next/Better Auth/Drizzle/pg-boss/exceljs/nodemailer/imapflow 의존성, TS 통합 테스트를 지운다. 파일 삭제는 CLAUDE.md 위험 작업이므로 실행 전에 사용자에게 확인한다.

### D11. Rust 개발 표준 (닦인 길을 따른다)

Next와 Zod가 정해 주던 규칙을 Rust 생태계의 표준 도구와 공개 지침으로 대신한다. 직접 만든 프레임워크, 매크로, 암호 코드는 두지 않는다.

| 영역 | TS 쪽 | Rust 표준 |
| --- | --- | --- |
| 웹 프레임워크 | Next Route Handler | Axum 0.8 + tower-http 미들웨어: `TraceLayer`, `TimeoutLayer`(30초, 504 `TIMEOUT`), JSON 본문 한도 2 MiB(Axum 기본 `DefaultBodyLimit`). 업로드 경로는 예외로 공통 타임아웃과 2 MiB를 쓰지 않고 TS 계약을 그대로 쓴다: 파일 5 MiB, multipart 전체 5 MiB + 32 KiB, 초과 413 `FILE_TOO_LARGE`, 30초 초과 503 `RETRY`, `SetRequestIdLayer`/`PropagateRequestIdLayer`(`x-request-id`), `CatchPanicLayer` |
| 입력 검증 | Zod | serde(`deny_unknown_fields`는 Zod `strict`인 스키마에만) + `garde` 선언형 검증. 실패는 TS와 같은 422 `details`/`issues` 형태로 변환. TS W 래퍼(인증 뒤 parse, 깨진 JSON은 null로 Zod 판정, discriminatedUnion)처럼 garde로 표현할 수 없는 계약은 `ax_kernel::validate`의 Zod 메시지 빌더와 `ax_kernel::http`의 본문 읽기 함수 한 벌로 처리하고 모듈마다 다시 만들지 않는다(Task 3.1 리뷰) |
| DB | Drizzle | SQLx `query!`/`query_as!` 컴파일 시 검사, 오프라인 `.sqlx` 커밋(`cargo sqlx prepare --workspace --check`) |
| 오류/로그 | 직접 구현 | 라이브러리 크레이트 `thiserror`, 바이너리 `anyhow`, 로그 `tracing` JSON(비밀값, 개인정보 필드 기록 금지) |
| API 명세 | Zod 계약 | utoipa + utoipa-axum(라우트와 명세를 한 곳에서) |
| 암호/인증 | Better Auth | RustCrypto(`scrypt`, `hmac`, `sha2`), `subtle` 상수 시간 비교, `openidconnect`. 세션 저장 형식만 Better Auth 호환으로 직접 맞추고 암호 기본 요소는 직접 구현하지 않는다 |
| 형식/린트 | Prettier, ESLint | `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`(`clippy::pedantic` 중 `unwrap_used`, `expect_used`는 테스트 밖 금지) |
| 안전 | TS strict | 모든 크레이트 `#![forbid(unsafe_code)]` |
| 공급망 | pnpm audit, minimumReleaseAge | `cargo deny check`(advisories, licenses, bans, sources: crates.io만), `Cargo.lock` 커밋, 새 크레이트는 공개 후 1일 이상 |
| 설계 지침 | 프로젝트 규칙 | Rust API Guidelines, ANSSI Secure Rust Guidelines, Axum 공식 예제의 상태/추출기 패턴 |

이 검사들은 `pnpm check:rust`로 묶고 `pnpm check`에 넣는다.

### D12. 출력 과부하 방지

출력(PDF, xlsx)은 Chromium 렌더링이 무겁고 재시도가 있어, 요청이 몰리거나 렌더러/저장소가 고장 나면 부하가 커질 수 있다. 다음으로 상한을 둔다.

| 방안 | 값 | 현재 TS 대비 |
| --- | --- | --- |
| 동시 처리 | Worker 1개, 한 번에 1건 | 같음 |
| 재시도 상한과 지연 | 최대 4회, 지수 지연과 무작위 분산 | 같음 |
| 재시도 대상 제한 | DB 연결, Chromium 비정상 종료, 120초 초과, 저장소 일시 오류만 재시도. 나머지는 즉시 종료 `FAILED` | 변경(TS는 403 외 모든 오류 재시도) |
| 작업당 시간 | 렌더링 120초 초과 시 중단, 1회 실패 | 추가 |
| 연속 실패 시 일시 중지 | 연속 5건 실패 후 60초 동안 새 작업 선점 중지 | 추가 |
| 사용자별 접수 제한 | 진행/대기 출력 3건 이상이면 `POST /api/exports` 429 `EXPORT_LIMIT` | 추가 |

값은 시작값이며 운영 측정 후 조정한다. 이 4가지 추가/변경은 목표 절의 "동작 변경 없음" 원칙의 예외로 둔다(사용자 요청, 2026-12-14).

## 1차 검증 반영

| 지적 | 반영 |
| --- | --- |
| HTTP 기준선 경로/DB 오류 (Codex 1) | 테스트는 Compose test 네트워크 안에서 `http://portal:8080`, Origin `http://portal:8080`, HTTP 서버 DB `ax_e2e`로 실행. health는 `/api/health/live`, `/api/health/ready`, 권한명 `emp.read` |
| Caddy 매칭과 실제 upstream 확인 (Codex 2) | 모듈마다 정확 경로와 `/*`를 함께 등록. Caddy가 각 handle에서 `X-AX-Upstream: rust` 또는 `next` 응답 헤더를 붙이고 HTTP 테스트가 `tests/api/upstreams.json`의 기대값과 대조. `/api/internal/*` 404와 경로 복귀도 검사 |
| Rust DB 권한 (Codex 2) | Phase 0에서 `receipt-api`를 `api` 서비스(`ax-server`)로 바꾸고 web과 같은 앱 DB 계정을 쓴다. 제한 역할 `ax_receipt_reader`는 Phase 8.1에서 제거 |
| 세션 수명, Bearer, 기기, OIDC 세부 (critic 5, 7, Codex 3, 4, 5) | D2-1 |
| 잠금 키 범위 (critic 8, Codex 6) | 잠금 12곳 중 10곳은 SQL `hashtextextended('<고정 문자열>', 0)`라 Rust가 같은 SQL을 쓴다. JS 계산 키 2곳(사원 일괄 편집 SHA-256 앞 8바이트 signed BE, 출력 세션 잠금)만 벡터로 검증. `scripts/lock-inventory.mjs`가 TS와 Rust의 잠금 호출 목록을 비교 |
| 멱등 키 (Codex 6) | `command::run(tx, actor, operation, request_id, payload)`, 키 `(actorId, operation, requestId)`, `SHA256(JSON.stringify(payload))`(serde_json `preserve_order`, 정수형 키 순서 벡터 포함), 저장된 `authzVersion`, 롤백 후 실패 감사. TS가 처리한 요청을 Rust로 재전송해 같은 결과와 업무 변경 1회 확인 |
| 마이그레이션 위치와 pg-boss 초기화 (critic 4, Codex 7) | Task 0.3에서 SQL 38개와 저널을 `db/migrations`로 옮긴다. `--> statement-breakpoint` 분리, SQL 원문 SHA-256, 중간 실패 전체 롤백 검증. 전환 기간에는 `scripts/boss-init.ts`(scripts/migrate.ts에서 분리)를 Rust migrate 뒤에 실행하고 Phase 9에서 제거 |
| Worker 전환 (Codex 8) | Phase 9 절차: 출력 요청 경로 전환으로 pg-boss 발송 중지, Node Worker 종료, `export_jobs`의 PENDING/FAILED(재시도 3회 미만)/오래된 RUNNING을 Rust가 인수. 재시작, 중복 처리, 권한 회수 시험 |
| 계약 비교 (Codex 9) | HTTP 하네스가 요청/응답을 기록하고 `pnpm api:diff <모듈>`이 Next 실행과 Rust 실행을 비교(변동값 정규화, DB/감사 행 수 포함). 서비스 함수를 직접 부르는 테스트(파일 스캔 반영, 출력 재실행)는 Rust 통합 테스트로 옮긴다 |
| 크레이트 순환 (Codex 10) | `Actor`, `Permission`, `DataScope` 타입은 `ax-kernel`에 두고 `ax-auth`가 채운다. 커널은 `ax-auth`를 모른다 |
| 화면 Next 제거 (critic 6) | `apps/web/app/page.tsx`, `my-profile/page.tsx`, `desktop-link/page.tsx`의 서버 로더를 포털의 API 호출 화면으로 옮기고, Next 전용 파일(`layout.tsx`, `page.tsx`, `next.config.ts`, `next-env.d.ts`)을 지운다. `apps/web/app/<경로>`의 화면 컴포넌트 폴더는 남긴다 |
| 단위 테스트 11개, seed, 기동 스크립트 (critic 2, Codex 10) | 서버를 import하는 단위 테스트 11개는 담당 Phase에서 Rust 테스트로 옮기고 Phase 10에서 삭제. seed와 업무 fixture는 Task 1.6에서 `ax-server seed`로 옮긴다. `Dockerfile`, `scripts/workspace.mjs`, `scripts/test-clients.ps1`은 Phase 10에서 Next 빌드와 `test-web`을 뺀다. DB를 직접 쓰는 e2e 5개와 `payroll-live`의 ExcelJS를 위해 `pg`, `exceljs`는 테스트 의존성으로 남긴다 |
| 모듈 Task 상세 부족 (critic 1) | `docs/superpowers/plans/2026-12-14-rust-backend-unification-modules.md`에 라우트 묶음별 Task(경로, 원본 파일, 공개 함수, 잠금/멱등, 테스트)를 둔다 |
| 최종 통과 조건 (Codex 10) | 빈 DB에서 migrate/seed/기동, 기존 DB에서 적용 0건, `pnpm test`, `cargo test --workspace`, HTTP/e2e, Windows/PWA 전체 통과 |

## 2차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| Caddy 정렬과 헤더 값 | Task 0.1에서 `route` 블록(내부 404, `@rust`, next 순서)과 `header_down X-AX-Upstream` 값 `rust` 또는 `next`를 고정하고 `caddy adapt` 결과로 순서 검사 |
| 포트 타입 소유권, Actor 표기, `poNumber` 선행 | 모듈 Task 파일 0.2/0.7절, Task 6.3 |
| Phase 8 경로 전환 의존 | 8.6은 정확 경로만, `/api/manufacturing/*` 와일드카드는 8.5와 8.6 완료 후 |
| operation별 해시 입력 | 각 operation의 `hash_input`이 TS 실제 입력과 같은 바이트, TS 호출 지점에서 채집한 벡터로 검증, TS/Rust 동시 요청 시험 |
| 인증 인계 시험 | Caddy를 거치지 않는 `api.via(side)`로 양방향 갱신, `disableRefresh`, OIDC, 기기 흐름 경계 시험. `session::resolve`가 쿠키를 반환. 이메일 로그인은 활성(`auth.ts:94`)이므로 기준선에 포함 |
| Worker 인수 | 출력 API 3개 명시, Node Worker 중지 후 pg-boss와 `export_jobs` 대사, `attempts`/`next_run_at`/`lease_until` 영속화, 렌더링 전 `artifact_id` 확정, 복귀 시 미완료 건만 재등록 |
| 테스트 주체와 오류 상태 | `api.createUser`가 실제 조회 규칙대로 `user/account/app_users` 생성. 생산 계획/부적합 도메인 오류 400 등 실제 상태로 수정, 실패 응답과 422 메시지도 비교 |
| 기동과 삭제 후 검사 | `migrate`(Rust)와 `boss-init`(Node) 별도 서비스, local/test 공통. Task 0.1에서 검사 실행기 빌드 대상과 Devices env 변경. 삭제 전 `tests/api/route-baseline.json` 보존 |
| critic 권고 | `crates/purchasing` 생성 시점, `header_down` 예시, 포털 라우트 표 검사, `authorized_write` 소유권 전달, 해시 벡터 사례 추가 |
| 사용자 요청: 표준 준수 | D11 Rust 개발 표준 |

## 3차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| Caddy 바깥 404, `/openapi.json`, WS 101 | 기존 `handle /api/*` 안에 `route`, `/openapi.json`은 별도 handle, 내부 404와 직접 호출은 헤더 검사 제외, WS는 upstream 로그로 확인하고 Next rewrite는 Task 3.6 복귀 시험까지 유지 |
| 공통 시그니처 | `ax_kernel::db::Tx`, `command::run`의 `changed_fields`, `Actor.employee_id`와 `correlation_id`, 크레이트 라우터는 `FromRef` 제네릭 상태, `AppState`는 `ax-server`만 |
| 해시와 재전송 | `hash_input(req, HashCtx)`로 본문 밖 값 명시, 동시 동일 요청은 양쪽 같은 성공과 업무 변경/성공 감사 각 1건, 다른 본문 409 |
| 인증 선행 조건 | fixture `providerId="credential"`, `accountId=user.id`. `RefreshMode::GetSession { disable_refresh }`. `/api/me` 시험은 Task 1.5로. D2 유지 경로에 `sign-in/email` |
| Worker 재시도 예산 | `FAILED` 재시도 행도 선점 대상, pg-boss `retry_count`/`start_after` 환산(실측 fixture로 고정), `lease_token`으로 늦은 완료 차단, 복귀 시 남은 횟수와 시각 복원, 종료 상태 `SUCCEEDED`/`DENIED`/`FAILED` |
| 산출물 예약 | TS처럼 `file_objects` PENDING 행과 `artifact_id`를 한 트랜잭션에 저장, 재처리 시 존재/크기/SHA-256/권한 확인 |
| 기동과 삭제 후 | `workspace.mjs`, `build-ca.yaml`, `private-https.yaml`(CA, secret, Origin, issuer)도 `api`로. 삭제 전 마지막 인계 시험(Task 10.3a), 신규 SQL은 기존 DB에 1건 후 0건 |
| D11 업로드 예외 | 업로드는 공통 계층 대신 TS 한도와 503 `RETRY`, 경계 시험 3종 |

## 4차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| 출력 재시도 횟수와 종료 상태 | 마이그레이션에서 기존 종료 행 `attempts = 4`, pg-boss는 재선점 때만 `retry_count`를 올리므로 `retry`/`active`는 `retry_count + 1`, 4번째 시도 임대 만료는 `FAILED`, 복귀 시 `retryLimit 3 - attempts`와 `retryDelay 5 * 2^attempts`로 남은 횟수와 지연 보존, `dispatched_at IS NULL` 건은 Node 발송 루프만 등록 |
| 출력 파일 게시 순서 | 렌더링 후 크기/SHA-256 계산, 임대 소유 확인 트랜잭션에서 `file_objects`와 참조 저장, `link`로 덮어쓰기 없는 게시, 임대 연장 실패 시 중단 |
| 채팅 전환과 복귀 | 모듈 0.5를 마스터 구조로 정정, WS는 접속 로그로 확인, 복귀 시험 후 Next rewrite 제거 |
| 멱등 시험 기준선 | operation별 TS 실제 동작(Next끼리 동시 요청 기록)을 기준으로 단언, `IDEMPOTENCY_KEY_REUSED`는 공통 `command()`에만 |
| 인증 응답 비교 | `device_code`, `user_code`, `state`, `nonce`, `code_challenge`는 형식과 흐름 내 일치 검사 후 정규화 |
| api 파일 볼륨 | Task 0.1에서 `api`에 파일 볼륨과 `FILE_ROOT` 연결 |
| Next 종료 순서와 화면 보존 | 마지막 인계 시험을 Task 10.2a로 앞당김, 포털이 import하는 업무 `page.tsx`는 보존, 내 정보 로더는 `/api/my-profile/view` |

## 5차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| 출력 복귀 누락 | 복귀 시 Rust가 시도한 `FAILED` 행 포함, 종료 아닌 행 전부 재등록. 미발송 `PENDING`(attempts 0)만 Node 발송 루프에 맡김. `RUNNING`은 PENDING으로, 임대 값 초기화(critic 권고 포함) |
| 파일 게시 경쟁과 복구 | 기존 파일을 저장된 해시로 먼저 검증. 메타데이터 저장과 `link` 게시를 `FOR UPDATE` 트랜잭션 하나에서 해 게시 중 인수 차단. 커밋 전 중단의 고아 파일 정리 |
| WebSocket 복귀 증거 | Node 게이트웨이에 `chat_ws_ready` 로그 추가(Task 3.6 A2) |
| 멱등 감사 건수 | operation별 Next 단독 실행 건수를 기준, 구매 반품 차변전표는 감사 2종 각 1건 |
| 인증 비교 | 응답 본문 `token`, `access_token`을 실행 세션과 대조 후 정규화 |
| 사용자 요청 | D12 출력 과부하 방지 |

## 6차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| 4번째 시도 중 복귀 | 복귀 시 `attempts = 4`인 `RUNNING`은 `FAILED`로 종결, 재등록 대상은 `attempts < 4`만 |
| 재인수 시 시도 수 소실 | `export_jobs.attempts`를 누적 기준으로 두고 복귀는 바꾸지 않음, 재인수는 Node 시도 수만 더함 |
| 고아 파일 오삭제 | 기존 파일 확인과 고아 삭제를 임대 토큰 확인 행 잠금 안에서 수행 |
| 기존 TS 산출물 ID | 산출물 ID는 `coalesce(artifact_id, artifact_reserved_id)`, 객체 키는 기존 `file_objects.object_key` 우선 |
| 마스터와 모듈 합격 조건 불일치 | 마스터 Task 2.1이 모듈 0.6의 operation별 기준을 따름 |

## 7차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| Node에서 최종 실패한 작업의 재실행 | 재인수 시 pg-boss `failed`는 `attempts = 4` 명시 기록, 같은 작업의 큐 행이 여럿이면 최신 행으로 판정 |
| 완료된 출력을 `RUNNING`으로 되돌림 | 업무 상태 `SUCCEEDED`/`DENIED`를 큐 상태보다 먼저 보고 보존 |
| 마이그레이션 형 비교 | `j.data->>'exportJobId' = e.id::text` |
| 월 경계 객체 키 | 첫 선점 때 `artifact_object_key`에 고정 |

## 8차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| 큐 이력 삭제 후 재시도 예산 부활 | 큐 행이 없거나 종료된 `FAILED`는 `attempts = 4`(마이그레이션과 같은 원칙) |
| `RUNNING` 업무 행과 `retry` 큐 행 | 인수 시 `PENDING`으로 바꾸고 임대 값을 비워 `next_run_at` 이후 선점 |
| 산출물 ID와 객체 키 불일치 | 인수는 `artifact_id`와 그 `object_key`를 한 쌍으로, 복귀는 미게시 예약 값을 비워 Node가 새로 정하게 함 |

## 9차 검증 반영 (critic 적합, Codex 부적합)

인수 대사를 결정적 규칙으로 다시 썼다. 큐 행별 시도 수는 상태와 관계없이 `started_on IS NULL ? 0 : retry_count + 1`이다. 같은 작업의 모든 대사 대상 행을 더한다. 스크립트가 처리한 행에는 `reconciledBy` 표시를 남겨, 다시 실행해도 결과가 같다. 발송된 작업에 살아 있는 큐 행이 없으면 종료(`FAILED`)로 본다. 현재 TS에서도 그런 행은 다시 실행되지 않는다.

| 지적 | 반영 |
| --- | --- |
| 마지막 시도 강제 종료 후 이력 삭제 | 발송됐고 살아 있는 큐 행이 없으면 상태와 관계없이 `FAILED`, `attempts = 4` |
| `--takeover` 재실행 | `reconciledBy` 표시로 처리한 큐 행 제외, 멱등 시험 |
| 같은 작업의 큐 행 여러 개 | 최신 행 대신 모든 대상 행의 시도 수 합 |

## 10차 검증 반영 (critic 적합, Codex 부적합)

`export_jobs.owner`(`node`, `rust`)를 두고 인수/복귀를 소유 이전으로 정의했다. 인수는 `owner = 'node'`만, 복귀는 `owner = 'rust'`만 처리하고 처리한 행의 소유를 바꾼다. 그래서 두 스크립트 모두 다시 실행해도 결과가 같다. 복귀의 큐 등록은 pg-boss `send`의 `db` 옵션으로 소유 변경과 같은 트랜잭션에서 한다. 전환 순서는 경로를 먼저 바꾸고 스크립트를 실행하도록 정했다.

| 지적 | 반영 |
| --- | --- |
| 인수 재실행으로 재시도 소실 | `owner`로 재실행 대상 제외(9차 수정에서 생긴 결함) |
| `dispatched_at` 누락 `RUNNING` | 살아 있는 큐 행이 없으면 `PENDING`이면서 미발송인 행 외에는 모두 종료 |
| 합계 4인 `PENDING` | `attempts = 4`이면 상태와 관계없이 `FAILED` |
| 복귀 재실행 중복 등록 | 소유 변경과 큐 등록을 한 트랜잭션에서, `owner = 'rust'`만 대상 |

## 11차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| 전환 직전 요청 누락 | 인수/복귀 시작 시 `LOCK TABLE export_jobs IN SHARE ROW EXCLUSIVE MODE`로 진행 중 INSERT 완료를 기다린 뒤 대상 조회 |
| 재시도 대기 상태 응답 변경 | 인수 시 `RUNNING`만 `PENDING`으로 바꾸고 `FAILED`는 유지 |

## 12차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| 기존 요청 ID 조회 뒤 INSERT 전에 머문 요청 누락 | 소유자를 API가 아니라 DB가 정함: `export_switch` 한 행과 `owner` 기본값 `export_owner()`. 인수/복귀가 잠금 아래에서 전환 값을 바꾸므로 이후 INSERT는 새 소유자로 들어감. INSERT 전 정지 시험 추가 |

## 13차 검증 반영 (critic 적합, Codex 부적합)

| 지적 | 반영 |
| --- | --- |
| 빈 DB에서 Rust 단독 기동 시 첫 출력이 `node` 소유로 남음 | Task 10.3에 `export_switch.owner = 'rust'` 마이그레이션 추가, 빈 DB 첫 출력 `SUCCEEDED` 확인 |
| (비차단) 잠금 시험 조건 | "INSERT 실행 후 커밋 전"으로 명시 |

## 범위 밖

Flyway, 테넌트 키 도입, outbox, 다중 인스턴스 운영, 실제 IdP, 코드 서명. 동작을 바꾸는 개선은 하지 않는다. 예외는 D2의 account 조회 정렬 고정, D12의 출력 과부하 방지 4가지, D11의 JSON 본문 2 MiB 한도, 30초 요청 타임아웃(TS는 둘 다 없음. `api:diff` 기록의 최대 요청 크기와 최장 응답 시간으로 여유를 확인한다)뿐이다.

## 위험과 대응

| 위험 | 대응 |
| --- | --- |
| 쿠키 서명/scrypt 바이트 차이로 기존 로그인 불가 | TS로 만든 쿠키와 해시 벡터를 Rust 테스트가 검증. 전환 후 기존 세션으로 e2e |
| `timestamp without time zone` 오프셋 오류 | 모든 시간 컬럼을 `PrimitiveDateTime` UTC 벽시계로 읽고 쓰는 공용 타입 하나만 허용 |
| 전환 중 TS/Rust 동시 쓰기 경합 | 같은 advisory lock 키 계산, 경로 단위로 한쪽만 처리 |
| 오류 문구/필드 누락 같은 계약 차이 | Zod 파싱 + 기대값 비교 HTTP 테스트, e2e |
| PDF 결과 차이 | 같은 HTML 템플릿, pdftotext/pdftoppm 검사 유지 |
| 범위가 커서 중간에 멈춤 | 단계마다 커밋과 전체 회귀. 중간 상태도 Caddy 경로 단위로 정상 동작 |
