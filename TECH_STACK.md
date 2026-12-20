# AX Starter 기술 스택

## 실행 중인 기술

| 계층 | 현행 버전 | 선택 근거 |
| --- | --- | --- |
| Windows | Tauri 2.13.0, WebView2, NSIS | 공통 웹 화면과 시스템 브라우저 SSO, WinRT 알림, 사용자 단위 설치 |
| 모바일 | 반응형 React, Web App Manifest, Service Worker | 결재/채팅, 앱 설치, 오프라인 안내 |
| 포털 | React 19.3.0, TypeScript 6.0.2, Vite 8.3.3, React Router DOM 7.18.6 | 경로별 지연 로딩. 기존 React 화면, 상태 처리, 언어와 테마를 재사용한다. |
| 공통 업무 UI | Base UI 1.8.0, AG Grid Community 36.2.0, 자체 DataGrid, Zod 4.6.6 | 이미 검증한 업무 밀도, 키보드, 편집/충돌 동작을 유지한다. |
| Rust 서버 | Axum 0.8.9, Tokio 1.54.1, SQLx 0.8.6, Utoipa 5.5.0, Reqwest 0.12.28, Serde, scrypt 0.11.0, lettre 0.11.26, async-imap 0.12.0, mail-parser 1.0.5, tokio-tungstenite 0.29.0 | `/api` 전체, Better Auth 형식 호환 인증, SMTP/IMAP 메일, 채팅 WebSocket. 단일 백엔드로 정한 근거는 [ADR 0003](docs/adr/0003-rust-single-backend.md) |
| Rust Worker | rust_xlsxwriter 0.106.0, Debian bookworm Chromium(헤드리스 인쇄), poppler-utils | 출력물 XLSX/PDF와 주기 작업. 이미지는 `crates/server/Dockerfile` 하나로 api와 함께 만든다. |
| API 계약 | OpenAPI 3.1, openapi-typescript 7.13.0, openapi-fetch 0.17.0 | Rust가 명세를 내보내고 클라이언트 타입을 생성한다. `pnpm api:check`가 양쪽 생성물의 차이를 검사한다. |
| 데이터/배포 | PostgreSQL 18.6, Caddy 2.10.2, Docker Compose | 동일 출처와 경로 단위 전환. 기본 HTTP는 루프백에만 공개한다. 사설망에서는 별도 HTTPS 게이트웨이를 사용한다. |
| 검사 | Vitest 5.0.3, Playwright, Rust/Cargo(SQLx 시험 DB), HTTP API 시험(`tests/api`), Tauri 실창과 PWA 설치 검사 | 실제 PostgreSQL과 Caddy를 거친 API를 사용한다. |

버전은 저장소의 npm/Cargo lockfile 기준이다. 설치된 패키지의 선언에서 React, Base UI, AG Grid Community, React Router DOM, Vite, openapi-fetch와 openapi-typescript의 MIT를 확인했다. Axum/Tokio는 MIT, Tauri/SQLx/Utoipa/Reqwest는 MIT 또는 Apache-2.0을 선택할 수 있다. 상용 배포 전에는 전이 의존성, 글꼴, 심볼, WebView2 재배포 조건과 고지 파일을 배포물 기준으로 확인한다. openapi-typescript의 TypeScript 5 peer 경고가 있으며 현재 6.0.2에서 생성과 타입 검사를 별도로 수행한다.

## 그리드 선택

가상 행, 셀 편집/정렬, 키보드 탐색은 Community와 기존 어댑터를 사용한다. 범위 선택, 붙여넣기와 채우기는 기존 자체 로직을 사용하고 Excel 파일은 Worker에서 생성한다. AG Grid의 Enterprise Server-Side Row Model, 내장 범위 선택/클립보드, Excel Export 등은 유료 기능이다. 현재 서버 페이징은 자체 조회 API를 사용한다. 유료 도입 시 개발자/배포 조건과 견적을 확인하고, 자체 구현은 한글 IME, 다중 셀 검증, 장기 유지보수 공수를 실제 업무로 비교한다. [공식 기능 비교](https://www.ag-grid.com/react-data-grid/community-vs-enterprise/)

## 다음 단계의 기술

- 마이그레이션은 `ax-server migrate`가 Drizzle 저널 형식(`db/migrations/meta/_journal.json`, `drizzle.__drizzle_migrations`)과 호환되게 적용하고, 새 파일은 `ax-server migrate new <이름>`으로 만든다. Flyway 전환이 필요해지면 이 이력을 기준선으로 검증한다.
- Tailwind, shadcn/ui, Radix, TanStack Query, Zustand, React Hook Form, i18next, ECharts와 Lucide는 기존 컴포넌트나 상태를 교체할 구체적 수요가 있을 때 대조한다.
- 검색은 PostgreSQL FTS, pg_trgm, pgvector를 후보로 둔다. 한국어 가상 문서로 검색 품질/지연시간과 권한 필터를 측정한다.
- WebSocket은 기존 채팅 동등성부터 검증한다. AI 스트리밍에 SSE, 실제 복합 조회 요구가 생기면 GraphQL을 평가한다.
- OpenTelemetry, 서명된 updater, 설치 파일 코드 서명, SBOM/취약점/비밀 검사와 k3s는 제품화 단계에 배치한다. 테넌트 격리, 실제 IdP, 서명 키 관리와 업데이트 롤백이 상용 배포의 선행 조건이다.

[Vite 정적 배포](https://vite.dev/guide/static-deploy.html), [Tauri 권한 모델](https://v2.tauri.app/security/capabilities/), [Axum 문서](https://docs.rs/axum/latest/axum/)

## 보안 권고 확인

초기 `pnpm audit --prod --json`은 치명 3, 높음 7, 중간 19, 낮음 5를 보고했다. Next, Better Auth와 Drizzle 인증 어댑터, Zod, Vite 및 Vitest를 수정 버전으로 올리고 lockfile을 갱신했다. 재검사 결과는 치명 0, 높음 0, 중간 2, 낮음 1이다. 중간 2건은 ExcelJS가 가져오는 uuid, Drizzle Kit의 개발용 esbuild에 있고 낮음 1건은 Drizzle Kit가 가져오는 다른 esbuild에 있다. 납품 전 Excel 출력 경로와 도구용/운영용 이미지 의존성을 분리해 다시 확인한다. 범용 강제 버전 재정의로 ExcelJS의 기존 호출 계약을 변경하지 않았다. Task 10.4에서 Next, Better Auth, Drizzle, pg-boss를 지웠으므로 다음 감사에서 다시 확인한다. [초기 감사 결과](output/migration-261203/pnpm-audit.json), [갱신 후 결과](output/migration-261203/pnpm-audit-patched.json)

`cargo-audit 0.23.0`으로 세 lockfile을 검사했다. 이전 점검 당시 두 Windows lockfile의 취약성 항목은 0건이었다. 서버 lockfile에는 SQLite 라이브러리와 RSA 권고 2건이 있으며 Linux x64 서버의 실제 역의존 트리에서는 둘 다 나오지 않았다. SQLx의 활성 드라이버는 PostgreSQL이다. 유지보수 중단/철회 패키지 경고는 별도로 남아 있다. [서버](output/migration-261203/audit-server.json), [Tauri](output/migration-261203/audit-desktop.json), [GPUI](output/migration-261203/audit-gpui.json)

이번 전환에 추가한 Windows 단일 인스턴스 플러그인, WinRT 알림과 기기 SSO를 포함한 lockfile의 RustSec 검사에서 취약성 항목은 0건이었다. npm 운영 의존성 재검사는 치명/높음 0, 중간 2, 낮음 1건이다. [Windows 검사](output/web-first/desktop-audit.json), [npm 검사](output/web-first/npm-audit.json)
