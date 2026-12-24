# AX Starter

웹, Windows 설치형 앱(Tauri 2), 모바일 PWA가 같은 React 화면을 공유하는 사내 업무 플랫폼이다. HR, 근태, 급여, 교육, 결재, 재무/자산, 구매, 영업, 재고/생산/MES, 메일, 채팅을 로컬 Docker에서 가상 데이터로 실행한다. 실제 임직원 데이터, 운영 IdP, 외부 AI는 연결하지 않는다. [제품 기준](PRODUCT.md)

## 업무 모듈

경로는 [Caddy 포털 경로](deploy/caddy/Caddyfile)와 [포털 라우터](apps/web-portal/main.tsx)에 등록된 것이다. 화면 코드는 대부분 `apps/web/app/<경로>`에 있다.

| 모듈 | 주요 기능 | 포털 경로 | 상세 문서 |
| --- | --- | --- | --- |
| 공통 | 로그인(비밀번호/OIDC), 내 업무/포털 홈, Windows 기기 승인, 한국어/English, 테마 | `/login`, `/`, `/desktop-link` | [아키텍처](ARCHITECTURE.md) |
| 인사/조직 | 사원 원장과 일괄 편집, 조직/계정/책임자 연결, 법인 소속, 발령, 인사기록카드, 조직개편안 예약과 기준일 조직도, 채용/입사, 퇴직, 인사평가 | `/employees`, `/organization`, `/org-master`, `/hr-register`, `/personnel`, `/recruiting`, `/retirement`, `/performance` | [조직개편안](docs/hr/REORGANIZATION.md), [HR/ERP 대조](docs/HR_ERP_COVERAGE.md) |
| 근태/휴가 | 타각, 근무표, 정정/승인, 주 집계와 월 마감, 자정을 넘는 교대, 선택/탄력근무 정산, 국가 공휴일 반영, 휴가, 법정 연차 발생, 연차 사용촉진 | `/my-profile`, `/work-regimes`, `/leave`, `/leave-accrual`, `/leave-promotion` | [근태 원장](docs/attendance/WORK_TIME.md), [근무제](docs/attendance/WORK_REGIMES.md), [연차 발생](docs/attendance/LEAVE_ACCRUAL.md), [사용촉진](docs/attendance/LEAVE_PROMOTION.md), [공휴일](docs/attendance/NATIONAL_HOLIDAYS.md) |
| 급여/퇴직금/복리후생 | 효력일별 급여 기준, 지급일정, 간이세액, 과세 프로필과 지방소득세, 사회보험, 급여대장/전표, 퇴직금과 퇴직소득세, 복리후생 한도와 신청 | `/payroll`, `/pay-profiles`, `/severance`, `/benefits` | [간이세액](docs/payroll/WITHHOLDING.md), [지방소득세](docs/payroll/LOCAL_INCOME_TAX.md), [사회보험](docs/payroll/SOCIAL_INSURANCE.md), [퇴직금](docs/payroll/SEVERANCE.md), [퇴직소득세](docs/payroll/SEVERANCE_TAX.md) |
| 교육/결재 | 교육 과정/회차, 필수교육, 내 신청함, 교육/구매 결재(승인/반려/회수/복사), 결재선 정책 | `/training`, `/my-requests`, `/approvals`, `/approval-policies` | [아키텍처](ARCHITECTURE.md) |
| 재무/자산 | 계정과목, 복식 전표, 원장/시산표/재무제표, 회계 월 마감, 은행 대사, 고정자산 상각/처분, 이동평균 재고평가 | `/finance`, `/assets`, `/inventory-valuation` | [월 마감](docs/FINANCE_PERIOD_CLOSE.md), [은행 대사](docs/FINANCE_BANK_RECONCILIATION.md), [재고평가](docs/FINANCE_INVENTORY_VALUATION.md) |
| 구매 | 구매요청, 공급사별 분할 발주, 부분 입고와 입고 장부(Rust API), 공급사 견적 비교, 구매 반품 | `/purchasing`, `/purchase-orders`, `/purchase-receipts`, `/purchase-rfqs`, `/purchase-returns` | [견적과 반품](docs/purchasing/RFQ_RETURNS.md) |
| 영업/프로젝트 | 거래처, 견적/수주/부분 납품/청구, 반품과 크레딧, 매출 세금계산서 원장, 프로젝트 원가 | `/sales`, `/sales-tax-invoices`, `/projects` | [세금계산서](docs/sales/TAX_INVOICE.md) |
| 재고/생산/MES | 품목/창고/BOM, 작업지시와 실적, 공정별 작업표준과 현장 배포, 단말 실적/로트 투입/정지 기록, 설비 효율(OEE), 품질 검사, 로트 추적, 부적합 격리/재작업/폐기, 외주가공, 설비보전 | `/manufacturing`, `/mes-terminal`, `/mes`, `/mes-master`, `/lot-trace`, `/nonconformance`, `/subcontract`, `/maintenance` | [MES](docs/manufacturing/MES.md), [부적합](docs/manufacturing/NONCONFORMANCE.md) |
| 소통/관리 | SMTP/IMAP 메일, 직원 채팅(초대, 읽음, 멘션, 방별 알림), 감사 기록, 디자인 시스템 예시 | `/mail`, `/chat`, `/audit`, `/design-system` | [디자인 시스템](DESIGN.md) |

계열사별 ERP 적용 후보는 [ISU ERP 범위](docs/ISU_ERP_SCOPE.md)에 있다.

## 구조

| 위치 | 역할 |
| --- | --- |
| `apps/web-portal` | Vite 포털 진입점과 라우터, 채팅 화면. `apps/web/app`의 업무 화면을 지연 로딩한다. |
| `apps/web` | 업무 화면 컴포넌트(`app/<경로>/page.tsx`)와 정적 파일. Next 앱은 Task 10.4에서 지웠고 포털이 이 화면을 지연 로딩한다. |
| `apps/desktop` | Tauri 2 Windows 셸. 포털을 WebView2로 열고 SSO, 알림, 창 복원을 담당 |
| `packages/contracts` | 화면과 서버가 공유하는 업무 계약(Zod) |
| `packages/core` | 화면이 쓰는 권한 정책, 날짜 계산, 퇴직소득세 미리보기. 서버 계산 규칙은 `crates/rules`에 있다. |
| `packages/ui`, `packages/grid` | 공통 업무 UI와 토큰, 자체 DataGrid(AG Grid Community 어댑터) |
| `packages/api-client` | Rust 서버 OpenAPI에서 생성한 클라이언트 |
| `crates/server` | `ax-server`(serve, migrate, seed, openapi). /api 전체 라우터와 OpenAPI 명세 |
| `crates/worker` | `ax-worker`. 출력물(XLSX, PDF) 작업과 주기 작업(파일 삭제, 채팅 보관 정리, 조직개편 적용) |
| `crates/<업무>` | auth, kernel(공통 오류, 권한, 멱등 명령, 감사), org, time, pay, approval, purchasing, sales, finance, groupware(메일, 채팅, 파일, 출력), ops, rules의 Service와 SQL |
| `db/migrations` | SQL 마이그레이션과 저널. 새 파일은 `ax-server migrate new <이름>`으로 만든다. |
| `deploy/` | Caddy 설정, Compose 보조 파일(사설 HTTPS, 테스트, 사내 CA) |

브라우저 요청은 Caddy(3190)가 받아 포털 정적 파일을 제공하고 `/api/*` 전체를 ax-server(api:8081)로 보낸다. 백엔드는 Rust 하나다([ADR 0003](docs/adr/0003-rust-single-backend.md)). 상세는 [아키텍처](ARCHITECTURE.md), [기술 스택](TECH_STACK.md)에 있다.

의존 규칙([AGENTS.md](AGENTS.md) 3항, `pnpm architecture`가 검사):

- `packages/contracts`에는 DB, Next, AG Grid 타입을 넣지 않는다.
- `packages/core`는 서버 구현을 import하지 않는다.
- UI는 repository를 직접 호출하지 않고 `/api`(`packages/ui/request` 또는 생성 클라이언트)를 거친다.
- AG Grid Enterprise는 의존성에 넣지 않는다.

공용 규칙은 한 곳에 두고 가져다 쓴다. 같은 규칙을 모듈마다 다시 만들지 않는다.

| 규칙 | 위치 |
| --- | --- |
| 문서 번호 접두어와 자릿수(`document_number`) | [crates/kernel/src/rules.rs](crates/kernel/src/rules.rs) |
| 업무 시간대, 날짜, UTC 오프셋(`businessTimeZone`, `businessDate`) | [packages/core/time-zone.ts](packages/core/time-zone.ts) |
| 검색어 LIKE 패턴 이스케이프(`like_contains`) | [crates/kernel/src/rules.rs](crates/kernel/src/rules.rs) |
| 스프레드시트 수식 주입 방지(`spreadsheet_text`) | [crates/kernel/src/rules.rs](crates/kernel/src/rules.rs) |
| 업무 오류 422/409/404/403(`invalid`, `conflict`, `not_found`, `forbidden`) | [crates/kernel/src/error.rs](crates/kernel/src/error.rs) |
| 실행 프로필과 공개 주소(`is_fixture`, `APP_ORIGIN`) | [crates/kernel/src/config.rs](crates/kernel/src/config.rs) |

## 처음 실행

준비물: Docker Desktop(Linux 컨테이너, Compose 2.40 이상), Node 24, pnpm 10.33.0(`packageManager`). 저장소 루트 PowerShell에서 실행한다.

```powershell
pnpm install --frozen-lockfile
pnpm start
```

`pnpm start`는 포털을 빌드하고 Compose 프로젝트 `ax-platform-pilot`(local 프로필)에서 이미지 빌드, DB 마이그레이션, 빈 DB일 때만 시드, api/Worker/포털 기동을 수행한다. 끝나면 http://localhost:3190/login 을 연다.

| 명령 | 용도 |
| --- | --- |
| `pnpm dev` | `start`와 같고, 이어서 포털을 감시 빌드한다. 화면에서 새로고침한다. |
| `pnpm build` | 정적 포털만 빌드 |
| `pnpm stop` | 현재 프로젝트 중지(volume 보존) |

사내 TLS 검사로 컨테이너 빌드가 실패하면 `AX_BUILD_CA_FILE`에 신뢰할 공개 CA PEM의 절대 경로를 지정한 뒤 실행한다.

### 테스트 계정

비밀번호는 모두 compose의 `LOCAL_FIXTURE_PASSWORD` 값이다. 'SSO로 로그인'은 로컬 OIDC fixture를 열고 subject에 같은 아이디를 입력하며, 비밀번호 계정과 별도 업무 계정으로 감사에 기록된다. 역할별 확인은 다른 브라우저 프로필에서 한다.

| 계정 | 역할(범위) | 주로 확인할 업무 |
| --- | --- | --- |
| `hr-admin` | HR_ADMIN(전체) | HR 기준, 조직, 급여, 휴가, 복리후생, 교육, 평가, 채용, 퇴직, 결재선 관리 |
| `org-manager` | ORG_MANAGER(조직) | 조직 책임자 결재, 조직 범위 사원/소속 근태 |
| `education-reviewer` | EDUCATION_REVIEWER(본인) | 교육 신청 최종 승인 |
| `purchase-user` | PURCHASE_REQUESTER(본인) | 구매요청 작성, 직원 셀프서비스 |
| `purchase-manager` | PURCHASE_MANAGER(본인) | 구매 책임자 승인 |
| `purchase-buyer` | PURCHASER(조직) | 발주, 입고, 견적 비교, 구매 반품 |
| `finance-manager`, `finance-closer` | FINANCE_MANAGER(전체) | 회계/고정자산. 월 마감의 검토자와 확정자를 나눠 확인 |
| `production-manager` | PRODUCTION_MANAGER(조직) | 재고, 생산/MES, 품질, 외주가공, 설비보전 |
| `production-operator` | PRODUCTION_OPERATOR(조직) | 작업 현장 단말만 사용 |
| `sales-manager` | SALES_MANAGER(조직) | CRM, 견적/수주/납품/청구, 프로젝트 원가 |
| `inactive-user` | 비활성 | 인증 경로와 무관하게 업무 접근 거부 확인 |

계정 정의는 [crates/server/src/seed](crates/server/src/seed)에 있다(`ax-server seed [--business]`). 새 DB에서는 `seed`가 두 묶음을 모두 만든다.

### 기존 DB 갱신

`pnpm start`는 실행할 때마다 `migrate` 컨테이너로 미적용 마이그레이션을 적용한다. 시드는 빈 DB에서만 실행되므로, 기존 DB에 ERP 전용 계정이나 새 계정과목(예: 2310)이 필요하면 `seed --business`를 seed 컨테이너에서 실행한다. 호스트에서 직접 실행하면 `APP_PROFILE`이 없어 거부된다. 기존 계정과 비밀번호는 바꾸지 않는다.

```powershell
docker compose -p ax-platform-pilot -f compose.yaml -f compose.override.yaml --profile local run --rm seed seed --business
```

중요한 로컬 데이터가 있으면 반영 전에 `pg_dump`로 백업한다. 로컬 DB/파일 volume은 기본 명령에서 삭제하지 않는다. 상태 확인은 `docker compose -p ax-platform-pilot -f compose.yaml -f compose.override.yaml --profile local ps`로 한다.

## 테스트와 검증

```powershell
pnpm check                               # 포맷, 린트, 타입, 아키텍처 경계
pnpm check:security                      # pnpm과 Rust 서버, Windows 앱 의존성 보안 공지
pnpm exec vitest run tests/unit          # 단위 테스트 (= pnpm test)
pnpm build                               # 포털 빌드
./scripts/test-clients.ps1 -Stage Web    # 격리 Compose에서 HTTP API 시험 + Chromium e2e
./scripts/test-clients.ps1 -Stage Devices # Windows 실창 + 설치형 PWA
./scripts/test-clients.ps1 -Stage All    # 두 단계 모두 (= pnpm test:platforms)
```

- `test-clients.ps1`은 단계마다 `ax-check-<단계>-<임의값>` Compose 프로젝트(test 프로필)를 만들고, 끝나면 그 프로젝트의 컨테이너, 네트워크, volume과 전용 이미지 태그만 정리한다.
- Devices 단계는 `cargo`(Windows x64 MSVC Rust)로 `apps/desktop`을 빌드하고 Chrome으로 Windows/PWA 검사를 실행한다. 실행하는 셸의 PATH에 `cargo`, MSVC, Windows SDK가 잡혀 있어야 한다(없으면 `cargo`를 찾지 못해 이 단계만 실패한다). 기본 포트 3194/8194는 `AX_TEST_PORT`, `AX_TEST_IDP_PORT`로 바꾼다. 사내 CA가 필요하면 `AX_BUILD_CA_FILE`을 지정한다.
- `pnpm api:check`는 Rust OpenAPI와 생성 클라이언트의 차이, `tests/api/route-baseline.json`의 경로 누락을 검사하며 `cargo`가 필요하다.
- `pnpm check:security`는 레지스트리와 RustSec 공지에 접근할 수 있는 환경에서 실행한다. 개발 의존성도 포함하며 Rust는 루트와 별도 `apps/desktop/Cargo.lock`을 검사한다. 기존 서버 예외 1건의 적용 근거는 [deny.toml](deny.toml)에 있다.
- Rust 시험은 `cargo test --workspace`로 실행한다. SQLx 시험은 `DATABASE_URL`에 지정한 PostgreSQL에 시험별 DB를 만들므로 로컬 업무 DB가 아닌 격리 DB를 지정한다.
- 일회성 Docker 검사 규칙([AGENTS.md](AGENTS.md) 8항): 고유한 `-p` 이름을 쓰고, 끝나면 전용 자원인지 확인한 뒤 `docker compose -p <이름> --profile test down --volumes --remove-orphans`로 정리한다. `ax-platform-pilot`/`ax-starter`의 local volume, 다른 작업의 컨테이너, 공유 이미지는 보존하고 `docker system prune`은 쓰지 않는다.

테스트 위치: `tests/unit`, `tests/api`(HTTP), `tests/e2e`, `tests/clients`(Windows/PWA), `crates/*/tests`.

## Windows 앱과 모바일 PWA

Windows 빌드에는 Windows x64 MSVC Rust, Visual C++ 빌드 도구, Windows SDK가 필요하고, 설치 PC에는 WebView2 Runtime과 포털 연결이 필요하다.

```powershell
pnpm desktop:build
```

Tauri CLI가 실행 파일과 NSIS 설치 파일(현재 사용자 설치, 코드 서명 전) 경로를 출력한다. 기본 서버 주소는 `http://localhost:3190/`이며, 다른 주소는 빌드 전에 `AX_PORTAL_URL`로 지정한다. Windows 앱의 'SSO로 로그인'은 기본 브라우저에서 기기 코드를 승인하는 방식이다.

PWA는 같은 포털 URL을 쓴다. Android USB 개발 기기는 `adb reverse tcp:3190 tcp:3190`, `adb reverse tcp:8190 tcp:8190` 후 휴대폰 Chrome에서 `http://localhost:3190/login`을 연다. 여러 기기는 사설 HTTPS가 필요하다. `AX_PORTAL_HOST`, `AX_IDP_HOST`, `AX_PRIVATE_IP`, `AX_SITE_CERT`, `AX_SITE_KEY`, `AX_SITE_CA`와 저장소에 없는 세션 서명 비밀값 `AX_AUTH_SECRET`(32자 이상), 시연 계정 비밀번호 `AX_FIXTURE_PASSWORD`를 지정하고 `pnpm start`를 실행하면 [사설 HTTPS 구성](deploy/compose/private-https.yaml)과 프로젝트 `ax-private-workspace`를 사용한다. 이후 Android Chrome의 '앱 설치' 또는 iOS Safari의 '홈 화면에 추가'를 선택한다. 자세한 절차는 [HANDOFF.md](HANDOFF.md)에 있다.

## 작업 규칙과 문서

| 문서 | 언제 읽나 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | 코딩 전 항상. 변경 범위, 의존 규칙, 권한 판정, 테스트 데이터, 금지 문자, Docker 정리 규칙 |
| [DESIGN.md](DESIGN.md) | 업무 화면을 추가하거나 바꿀 때. 공통 UI, DataGrid, 화면 템플릿(`/design-system`) 기준 |
| [PRODUCT.md](PRODUCT.md) | 제품 목적, 유지할 결정, 만들지 않는 것 |
| [ARCHITECTURE.md](ARCHITECTURE.md), [TECH_STACK.md](TECH_STACK.md), [ADR 0003](docs/adr/0003-rust-single-backend.md) | 실행 경로, Rust 단일 백엔드, 목표 경계, 버전과 라이선스 |
| [MIGRATION_PLAN.md](MIGRATION_PLAN.md) | 웹, Windows, 모바일 순서로 기능을 완성하는 기준 |
| [HANDOFF.md](HANDOFF.md), [Claude 인계서](docs/CLAUDE_HANDOFF_2026-12-11.md) | 실행/설치 절차, 코드 시작점, 인계 당시 검증 |
| [docs/PROGRESS.md](docs/PROGRESS.md) | 작업별 성공 기준, 실행한 명령과 결과. 마지막 항목부터 읽는다. 작업 후 결과를 여기에 남긴다. |
| [docs/MVP_PLAN.md](docs/MVP_PLAN.md) | 초기 MVP 계획. 현재 코드와 다르면 코드와 PROGRESS를 우선한다. |
| [docs/HR_ERP_COVERAGE.md](docs/HR_ERP_COVERAGE.md) | 업무별 구현 범위와 확장할 범위 |
| [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md), [docs/RECOVERY.md](docs/RECOVERY.md) | 의존성 기록, 복구 절차 |

## 현재 상태 (2026-12-24 기준)

- 백엔드는 Rust `ax-server`, `ax-worker` 하나다(Next, TS 서버, Node Worker는 Task 10.4에서 삭제, [ADR 0003](docs/adr/0003-rust-single-backend.md)).
- 마이그레이션은 `0000`부터 `0040_mes`까지 41개다([마지막 SQL](db/migrations/0040_mes.sql)). 최근 반영: 출력 작업 임대와 소유권(0038), 빈 DB 출력 소유자 rust(0039), MES 기준정보와 현장 기록(0040).
- 마지막 전체 회귀(2026-12-24, MES): 독립 스택에서 HTTP API 시험 69개 파일 917건, Chromium 197건 통과([기록](docs/PROGRESS.md)). `pnpm check`, `pnpm check:security`, 단위 17개 파일 116건, `cargo test --workspace` 573건 통과. Windows 실창과 설치형 PWA 390px 단계는 2026-12-21(Task 10.5)에 마지막으로 통과했다.
- 실제 화면 캡처: [교대 작업](docs/screenshots/overnight/README.md), [퇴직소득세/세금계산서/조직개편/부적합](docs/screenshots/wave8/README.md).

알려진 남은 항목:

- 화면: 390px 매출 세금계산서 표의 거래처명은 표 안 가로 스크롤 전까지 말줄임된다.
- 근태: 소속 근태 일별 화면의 익일 교대 구분, 선택/탄력근무 배정의 익일 근무, 야간/연장 수당 산식, 4시간 휴게 미사용 요청 이력.
- 급여/퇴직: 2023년 이전 퇴직 등 특례의 퇴직소득세 자동 계산, 실제 이체와 원천징수 신고, 상여/일용 등 예외, 연말정산.
- 조직: 부서 탭 직접 수정의 과거 시점 복원, 신설 부서의 법인 소속 자동 배정, 다른 화면 부서 목록의 폐지 부서 구분.
- 구매/영업: 공급사 환급 미수 회수, 교환품 재입고, 매입 세금계산서, 외화, 매출 세금계산서의 국세청 전송/ASP 연동.
- 생산: 로트별 원가(현재 창고 이동평균), 재작업 가공비/간접비 배부, 재작업 공정 라우팅, 부분 재검사. MES는 일정 계획(APS), 설비 신호 자동 수집, 공정 중첩 진행과 부분 입고.
- 공휴일: 2025년 이전과 2028년 이후 데이터셋 없음, 임시공휴일 미반영.
- local/test 외 프로필에서는 `APP_ORIGIN`에 경로나 끝 슬래시가 없는 HTTPS 출처를, `OIDC_ISSUER`에 인증 정보, 쿼리, 프래그먼트가 없는 HTTPS 발급자 URL을 지정한다. `OIDC_CLIENT_SECRET`에는 실제 클라이언트 비밀값을 사용한다. 세션 서명 키는 `BETTER_AUTH_SECRETS`의 첫 항목, `BETTER_AUTH_SECRET`, `AUTH_SECRET` 순으로 선택한다. 양끝 공백을 제외하고 32자 이상의 무작위 키를 별도로 발급한다. 누락되거나 로컬 기본값인 설정으로는 기동할 수 없다.
- 메일 발송은 수신 도메인을 제한하지 않는다(사내 정책이 정해지면 추가).
- 운영: 실제 IdP/NAS/S3/악성코드 검사기, 외부 AI, 코드 서명, 테넌트 격리는 연결하지 않았다. [제품 기준](PRODUCT.md), [아키텍처](ARCHITECTURE.md)

## 부가 도구

### 외부 메일 서비스 연결

local 프로필의 메일 서버는 메모리 사서함이며 인터넷으로 전달하지 않는다. 실제 SMTP/IMAP 사서함을 쓰려면 체크아웃 밖에 비밀 JSON을 두고(`smtp`, `imap`의 host/port/secure, `accounts`에 업무 계정 UUID별 address/user/pass) Compose override의 `api`에 아래를 추가한다. 업무 계정 UUID는 로그인 후 `/api/me`의 `actorId`다.

```yaml
services:
  api:
    environment:
      AX_MAIL_CONFIG_FILE: /run/secrets/ax-mail.json
      AX_MAIL_FIXTURE: "0"
    volumes:
      - type: bind
        source: ${AX_MAIL_SECRET_PATH:?set a local mail secret path}
        target: /run/secrets/ax-mail.json
        read_only: true
```

### SAP 회계 전표 파일 시연

[tools/sap/journal.py](tools/sap/journal.py)는 가상 원화 일반전표 JSON을 SAP 비동기 전표 SOAP XML(`TestDataIndicator=true`)로 만들고 로컬 SQLite 수신함에 접수한다. 재수신은 '기접수'로 표시한다. Python 3.10 이상, 저장소 루트에서 실행한다.

```powershell
New-Item -ItemType Directory -Force output/sap | Out-Null
python tools/sap/journal.py export tests/fixtures/sap-journal.json output/sap/journal.xml
python tools/sap/journal.py receive output/sap/journal.xml output/sap/receipts.db
python -B -m unittest discover -s tools/sap
```

### 로그인 글꼴 subset

로그인 문구가 바뀌면 fontTools와 Brotli가 있는 환경에서 `python tools/fonts/build_login_subset.py`로 WOFF2를 다시 만든다.
