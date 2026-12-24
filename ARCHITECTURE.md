# AX Starter 플랫폼 아키텍처

## 클라이언트와 실행 경로

| 계층 | 현재 구현 |
| --- | --- |
| 브라우저 | Caddy가 Vite 번들과 공통 React/CSS 업무 화면 39개 경로를 제공한다. |
| Windows | Tauri x64가 같은 출처의 포털을 연다. 시스템 브라우저 SSO, Windows 알림, 기존 창 복원과 사용자 단위 설치를 지원한다. |
| 모바일 PWA | 같은 URL의 반응형 포털, Web App Manifest, 설치 아이콘, 오프라인 안내와 재접속. 모바일 우선 업무는 결재와 채팅이다. |
| 인증과 권한 | 웹/PWA는 비밀번호 또는 OIDC, Windows SSO는 기기 코드 승인 후 HttpOnly 쿠키를 사용한다. 기기 세션은 다른 기기의 승인자 세션으로 사용할 수 없다. |
| 업무 API | Rust `ax-server`(Axum, SQLx)가 `/api` 전체를 처리하고 요청마다 현재 DB 권한을 적용한다. 인증(`ax-auth`)은 Better Auth 1.7.7의 쿠키, 비밀번호 해시, 세션 형식을 그대로 따라 기존 세션과 계정을 이어 쓴다. |
| 실시간과 작업 | `ax-server`의 `/api/chat/live` WebSocket과 PostgreSQL 알림이 채팅을 전달한다. 출력물 생성과 주기 작업은 Rust `ax-worker`가 수행한다. |

Windows 알림 명령은 빌드에 지정한 포털 출처와 main 창에만 허용한다. 알림에는 방 제목과 보낸 사람만 넣고, 열 때 서버가 현재 방 참여 권한을 검사한다. SSO 승인 링크는 동일 포털의 고정된 기기 연결 URL만 기본 브라우저로 연다. PWA 캐시는 공개 오프라인 안내만 보관한다. 일반 업무는 연결 중 세션으로 조회한다.

## 구현된 업무와 보존할 경계

| 업무 | 현재 코드에서 확인한 동작 | 이관 시 확인할 항목 |
| --- | --- | --- |
| 인증/공통 | 비밀번호, OIDC, 기기 승인, 역할별 메뉴, 개인별 홈, 언어와 테마 | 휴면 계정, 세션 만료, CSRF 출처, 로그아웃, 민감 필드 |
| HR | 사원 조회, 일괄 편집, 충돌/재시도, 조직/계정/책임자 연결, 내 인사정보 | 조회/수정/출력 필드 권한, 조직 범위, 변경 감사 |
| 결재 | 교육 초안, 상신, 결재선 정책, 구매와 교육의 승인/반려/회수/복사 | 요청 ID, 버전, 결재선 스냅샷과 순서 |
| ERP | 구매요청, 공급사별 분할 발주, 확정, 부분 입고와 장부, 잔량 | 과입고 차단, 권한 변경 시 재검사, 수량과 원문 유지 |
| 메일 | SMTP 발송, IMAP 받은편지함, 보낸편지함, 상세/답장 | 계정 간 분리, 중복 발송 방지, 실패 후 입력 보존 |
| 메신저 | 방/초대, 초대 전 이력, 보관 기간, WebSocket 재연결, 읽음, 멘션, 방별 알림 | 권한이 바뀐 연결, 최소화/복원, 본문 없는 Windows 알림 |
| 출력/파일/감사 | 파일 격리, 사원 Excel/PDF 작업, 다운로드 재인가와 감사 | 파일과 DB 동시 복원, Worker 재시도와 중복 방지 |
| 회계 연계 시연 | 가상 SAP 전표 파일과 로컬 수신함 | 실제 SAP, 회계 원장, 급여 마감은 별도 개발 |

## 요청 경로

1. 화면이 `packages/ui/request`의 공통 요청 함수나 생성된 OpenAPI 타입 클라이언트로 `/api/*`를 호출한다.
2. Caddy가 `/api/internal/*`을 404로 막고 나머지 `/api/*`를 `ax-server`(api:8081)로 보낸다. 경로 기준표는 `tests/api/route-baseline.json`이고 `pnpm api:check`가 누락을 검사한다.
3. `ax-auth`가 서명 쿠키 또는 기기 Bearer로 세션을 확인한다. `ax-kernel`이 현재 계정 상태, 권한, 행 범위, 필드 권한을 DB에서 다시 판정한다.
4. 쓰기는 요청 ID 멱등성, rowVersion 충돌 검사, 업무 행 변경, 성공 감사를 한 트랜잭션에서 확정한다.
5. 출력 요청은 `export_jobs`에 저장하고 `ax-worker`가 임대(lease)로 선점해 XLSX(rust_xlsxwriter) 또는 PDF(Chromium 인쇄)를 만든다. 내려받기는 다시 인가하고 감사한다.

[게이트웨이](deploy/caddy/Caddyfile), [서버 진입점](crates/server/src/main.rs), [인증](crates/auth/src/routes/mod.rs), [멱등 명령](crates/kernel/src/command.rs), [출력 Worker](crates/worker/src/exports.rs), [결정 기록](docs/adr/0003-rust-single-backend.md)

## 목표 경계

- 하나의 Rust 서버와 별도 Rust Worker를 운영한다. Auth/Tenant, HR, ERP, 결재, Chat, Mail, AI, Audit은 업무별 서비스와 테이블 소유권을 갖는다. 클라이언트는 공통 React UI와 생성 API 클라이언트를 사용한다. 외부 공개 사이트는 Next.js를 선택할 수 있다.
- 금액은 정확한 십진수로 전달한다. 급여/원가/전표 변경, 멱등 결과와 감사 기록은 같은 트랜잭션에서 확정한다. 마감 후 수정, 중복 전기, 시행일이 바뀐 계산을 별도로 시험한다.
- 비동기 발행은 도메인 변경과 같은 트랜잭션에 outbox 행을 추가한다. 재수신 소비자는 이벤트 ID와 소비자 키로 중복을 판정한다. 재시도, 실패함, 재처리와 대사 절차가 필요하다.
- AI 입력은 호출자의 테넌트, 행 범위, 민감 필드 권한을 거친다. 검색/인용 권한은 결과를 내보낼 때 다시 검사한다. 쓰기는 업무 서비스를 호출하고 고위험 작업은 승인과 감사 기록을 요구한다. 외부 Provider는 기본 비활성이고 SSE 중단/취소도 작업 이력에 남긴다.
- 모바일은 결재, 채팅, 알림, 휴가/근태, 현장 입력, 경영정보, AI를 우선한다. PWA의 오프라인 캐시에 개인정보나 업무 응답을 넣는 정책은 별도로 검증한다.

[단계와 복귀 조건](MIGRATION_PLAN.md), [기술 선정](TECH_STACK.md), [아키텍처 결정](docs/adr/0001-platform-migration.md), [Rust 단일 백엔드](docs/adr/0003-rust-single-backend.md)
