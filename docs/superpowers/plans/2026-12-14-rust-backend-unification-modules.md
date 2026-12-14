# Rust 백엔드 단일화: 모듈 이관 상세 계획 (Phase 3-8)

> **For agentic workers:** 마스터 플랜 `docs/superpowers/plans/2026-12-14-rust-backend-unification.md`의 Phase 3-8 표를 이 문서의 Task로 대체한다. 각 Task는 마스터 플랜 "모듈 이관 절차 A-F"를 따른다. Steps는 checkbox(`- [ ]`)로 추적한다.

**근거:** 2026-12-14 코드 조사. `apps/web/app/api/**/route.ts` 115개, `packages/server` import 관계, `tests/integration` 64개, `tests/unit` 31개, `tests/e2e` 78개. 줄 수는 `wc -l` 값이다. `file:line`은 `packages/server/` 기준 상대 경로이며, route 파일은 `apps/web/app/api/` 기준이다.

**Spec:** `docs/superpowers/specs/2026-12-14-rust-backend-unification.md`

---

## 0. 공통 전제

### 0.1 선행 조건

모든 Task는 마스터 플랜 Task 0.1-0.3, 1.1-1.5, 2.1-2.2 완료를 전제로 한다. Caddy `route` 구조와 `X-AX-Upstream` 헤더는 마스터 Task 0.1, HTTP 하네스(`api.createUser`, `expectUpstream`, `api:diff`)는 마스터 Task 0.2, `command-vectors.mjs`와 `command-handoff.test.ts`는 마스터 Task 2.1이 만든다. 이 문서의 Task 3.1은 첫 쓰기 모듈이며, 마스터 Task 2.1 Step 3의 인계 시험을 처음 실행한다.

### 0.2 커널 인터페이스와 operation별 해시 입력

이 문서의 시그니처는 아래 이름을 전제로 한다. 이름과 인자는 마스터 Task 0.1, 2.1, 2.2와 같다. `Actor`는 어디서나 `ax_kernel::actor::Actor`다.

```rust
// ax_kernel (마스터 Task 0.1, 2.1, 2.2)
use ax_kernel::actor::{Actor, Permission, DataScope};
use ax_kernel::db::Tx; // = sqlx::Transaction<'static, sqlx::Postgres>
pub enum RowLock { Share, NoKeyUpdate, Update }

// approvals/service.ts:62-110 approvalActor + approvalWrite
pub type write::RolePolicy = fn(&str) -> BTreeSet<Permission>; // 서버: |role| ax_auth::policy::for_role(role).permissions (kernel은 ax-auth에 의존하지 않는다)
pub async fn write::authorized_write<T, F, Fut>(pool: &PgPool, actor: &Actor, policy: RolePolicy, operation: &str, required: &[Permission],
    f: F) -> Result<T, ApiProblem>
    where F: FnOnce(Tx, Actor) -> Fut, Fut: Future<Output = (Tx, Result<T, ApiProblem>)>;
    // required는 TS body가 requireGrant를 맨 먼저 하는 경우에만 채운다. TS가 404/422를 먼저 판정하면 &[]를 넘기고 클로저 안에서 require_grant를 부른다.
    // 트랜잭션과 재조회한 Actor(current)를 소유권으로 넘기고 돌려받는다(클로저 수명 문제 회피).
    // lock::xact_text(actor_id) + app_users FOR SHARE 재조회, 실패 시 audit DENIED(403/404)/FAILED, action = operation (approvals/service.ts:99-107)
pub async fn write::reload(tx: &mut Tx, actor: &Actor, lock: RowLock, policy: RolePolicy) -> Result<Option<Actor>, ApiProblem>; // 없음/비활성 None. 알 수 없는 data_scope는 DataScope::Unsupported로 통과(TS approvalActor와 같음) // 인라인 멱등 모듈용 재조회(아래 인라인 표의 잠금 수준)
pub fn write::has(session: &Actor, current: &Actor, p: Permission) -> bool;                         // :80
pub fn write::require_grant(session: &Actor, current: &Actor, p: Permission) -> Result<(), ApiProblem>; // :83, 403 "이 작업을 수행할 권한이 없습니다."

// approvals/service.ts:112-171 command()
pub async fn command::run<F, Fut>(tx: Tx, actor: &Actor, operation: &str, request_id: &str, payload: &serde_json::Value,
    changed_fields: &[&str], f: F) -> (Tx, Result<serde_json::Value, ApiProblem>)
    where F: FnOnce(Tx) -> Fut, Fut: Future<Output = (Tx, Result<serde_json::Value, ApiProblem>)> + Send;
    // request_id는 본문 원문 문자열(대소문자 그대로, z.uuid()와 같은 검증). 여러 단계 본문은 |mut tx| async move { let r = async { a(&mut tx).await?; b(&mut tx).await }.await; (tx, r) }.
    // 요청 DTO: snake_case 필드 + #[serde(rename_all = "camelCase")]. Valid<T>가 422 경로를 camelCase로 바꾼다. camelCase 변환과 다른 JSON 키는 422 경로 시험을 따로 둔다.
    // TS W 래퍼(workspaceRoute/documentRoute, 인증 뒤 parse) 경로는 Valid<T> 대신 ax_kernel::http::{assert_json, read_json_or_null}과 ax_kernel::validate의 Zod 필드 빌더, write::approval_actor(무잠금 재조회)를 쓴다(Task 3.1 projects가 기준 구현). 모듈 안에 같은 헬퍼를 다시 만들지 않는다.
    // 모든 모듈 라우트는 utoipa::path로 OpenAPI에 등록하고 pnpm api:check(openapi.json 갱신)를 통과한다(spec :72). operation_id는 명시하고 모듈 접두사를 붙인 camelCase로 전역 고유하게 둔다(예: projectsWorkspace, applyProjectCommand).
    // SQL은 sql/<area>/<stmt>.sql 한 파일 한 문장(query_file!).
    // hash/audit Value를 만들 때 Map::remove 대신 shift_remove(serde_json preserve_order).
    // payload = 해당 operation의 hash_input(&req, &<Op>HashCtx). HashCtx에는 TS가 본문 밖에서 해시에 넣는 값(경로 id, 재조회 employeeId, 서버 계산 급여 값)을 명시한다. 재사용 409 IDEMPOTENCY_KEY_REUSED "같은 요청 ID의 내용이 다릅니다." (:136-140), 권한 변경 403 "권한이 변경되었습니다." (:133)
    // 성공 감사 changedFields 기본값 ["status","steps"](:120). 호출 측이 `changed_fields`로 명시하며 모듈별 값은 Task에 적는다.
pub async fn command::lookup(tx: &mut Tx, actor_id: Uuid, operation: &str, request_id: Uuid) -> Result<Option<StoredCommand>, ApiProblem>; // 인라인 모듈용
pub async fn command::store(tx: &mut Tx, actor_id: Uuid, operation: &str, request_id: Uuid, payload_hash: &str,
    authz_version: i32, http_status: u16, result: &serde_json::Value) -> Result<(), ApiProblem>;               // 인라인 모듈용
pub fn command::digest(value: &serde_json::Value) -> String; // sha256 hex of JSON.stringify 동등 직렬화 (approvals/service.ts:58)

pub async fn lock::xact_text(tx: &mut Tx, key: &str) -> Result<(), ApiProblem>; // pg_advisory_xact_lock(hashtextextended($1, 0))
pub fn lock::sha256_key(input: &str) -> i64;                                     // sha256 앞 8바이트 signed BE (employees 일괄 저장)
pub async fn audit::write(tx: &mut Tx, event: AuditEvent) -> Result<(), ApiProblem>;
pub async fn audit::write_failure(pool: &PgPool, event: AuditEvent) -> Result<(), ApiProblem>; // 별도 트랜잭션. employees/service.ts:47 writeAudit처럼 트랜잭션 밖 읽기 감사에도 쓴다
pub fn version::check(current: i32, expected: i32) -> Result<(), ApiProblem>; // 409 VERSION_CONFLICT, 모듈 문구는 호출 측이 message를 바꾼다
// 이 문서가 추가로 요구하는 커널 함수
pub async fn time::server_time(tx: &mut Tx) -> Result<OffsetDateTime, ApiProblem>; // select clock_timestamp() (attendance/service.ts:91-96)
// ax_auth (Actor를 받아 판정만 한다)
pub fn policy::can(actor: &Actor, p: Permission) -> bool;  pub fn policy::can_read_field(actor: &Actor, f: Field, export: bool) -> bool;
pub fn policy::project_employee(actor: &Actor, row: EmployeeRow, for_export: bool) -> serde_json::Value; // 권한 없는 필드는 키 제거
```

이하 시그니처의 `current: &Actor`는 `authorized_write` 또는 `write::reload`가 돌려준 재조회 Actor다. 클로저 안에서는 `&mut tx`로 하위 함수를 부른다.

#### operation별 해시 입력 (command_results, `command()` 경유)

TS는 `digest(payload)` = sha256(JSON.stringify(payload))를 저장한다(approvals/service.ts:58, :122). "parse 결과"는 Zod 출력이다: `.default()` 적용, `.transform()` 결과, 정의 밖 키 제거, 키 순서는 스키마 shape 순서, `undefined` 값의 키는 JSON.stringify가 생략한다. Rust는 operation마다 `fn hash_input(&Req) -> serde_json::Value`를 두고 아래 구성과 같은 바이트를 만든다(`serde_json` `preserve_order`, `Option::None`인 optional은 키 생략, nullable `null`은 키 유지, 숫자는 JS 표기).

| operation | 호출 위치 | 해시 입력 구성 |
| --- | --- | --- |
| `policy.publish` | approvals/policies.ts:222 | `policyEdit.extend({requestId}).parse(body)` 전체(requestId가 마지막 키, :217) |
| `approval.decision`, `approval.withdraw` | approvals/service.ts:374 | `{id, input}`. id는 경로 값, input은 `{...decisionCommand.parse(body), action:"decision"}` 또는 `{...withdrawCommand.parse(body), action:"withdraw"}`(action이 마지막 키, :361-364) |
| `assets.{class\|acquire\|depreciate\|dispose}` | assets/service.ts:141 | `assetCommand.parse` 전체 |
| `attendance.calendar.save` | attendance/calendar.ts:112 | `workCalendarCommand.parse` 전체 |
| `attendance.calendar.national` | attendance/national-holidays.ts:200 | `nationalHolidayCommand.parse` 전체 |
| `attendance.regime.assign` | attendance/regimes.ts:280 | `assignWorkRegimeCommand.safeParse().data` 전체 |
| `attendance.regime.close` | attendance/regimes.ts:386 | `closeWorkRegimeCommand.safeParse().data` 전체 |
| `education.submit` | education-requests/approval.ts:129 | `{id, input}`, input = `submitCommand.parse` |
| `finance.bank.register`, `finance.bank.match` | finance/bank.ts:182, :276 | `financeBankSave.parse`, `financeBankMatch.parse` 전체 |
| `finance.credit.issue`, `.allocate`, `.refund` | finance/credits.ts:276, :401, :486 | `financeIssueCredit`, `financeAllocateCredit`, `financeRefundCredit` parse 전체 |
| `finance.period.review`, `.close` | finance/periods.ts:183, :225 | `financeReviewPeriod`, `financeClosePeriod` parse 전체 |
| `finance.account.save` | finance/service.ts:124 | `financeAccountSave.parse` 전체 |
| `finance.journal.save`, `.post` | finance/service.ts:548, :585 | `financeJournalSave`, `financeJournalPost` parse 전체 |
| `finance.purchase.invoice`, `finance.settle` | finance/settlements.ts:175, :398 | `financePurchaseInvoice`, `financeSettle` parse 전체 |
| `leave.statutory.review`, `.apply` | leave/accrual.ts:303, :395 | `reviewLeaveAccrualCommand`, `applyLeaveAccrualCommand` safeParse data 전체 |
| `leave.promotion.*` | leave/promotion.ts:509, :548 | `leavePromotionCommand.safeParse().data` 전체 |
| `maintenance.*` | maintenance/service.ts:201 | `maintenanceCommand.parse` 전체 |
| `manufacturing.lot.open` | manufacturing/lot.ts:592 | `inventoryLotCommand.parse` 전체 |
| `manufacturing.nonconformance.*` | manufacturing/nonconformance.ts:460 | `nonconformanceCommand.parse` 전체 |
| `manufacturing.plan.*` | manufacturing/planning.ts:344 | `planningCommand.parse` 전체 |
| `manufacturing.<action>` | manufacturing/service.ts:650 | `manufacturingCommand.parse` 전체 |
| `manufacturing.valuation.open` | manufacturing/valuation.ts:321 | `inventoryValuationCommand.parse` 전체 |
| `org.corporation.*` | org-master/corporations.ts:90 | `corporationCommand.safeParse().data` 전체 |
| `org.reorganization.*` | org-master/reorganization.ts:435 | `reorganizationCommand.safeParse().data` 전체 |
| `org.master.save` | org-master/service.ts:79 | `departmentCommand.safeParse().data` 전체 |
| `payroll.schedule.*` | payroll/pay-schedule.ts:166 | `payScheduleCommand.safeParse().data` 전체 |
| `payroll.finalizeBatch` | payroll/service.ts:642 | `payrollCommand` finalizeBatch 분기 data 전체 |
| `payroll.{saveInsuranceNotice\|saveItem\|calculate\|finalize}` | payroll/service.ts:907 | calculate가 아니면 data 전체. calculate는 `{...data, withholding}`이며 수동 간이세액이면 withholding을 서버가 재구성한 `{itemCode, incomeTax, rate, effectiveFrom, sourceSha256, sourceUrl, source:"manual", overrideReason?, localTaxItemCode}`로 바꾼다(값이 없는 overrideReason, localTaxItemCode 키는 생략, :878-906). 재구성 값은 `quote_withholding` 결과에 의존하므로 같은 표 버전에서만 해시가 같다 |
| `payroll.taxProfile.*` | payroll-tax-profiles/service.ts:234 | `payrollTaxProfileCommand.safeParse().data` 전체 |
| `performance.*` | performance/service.ts:203, :274, :380 | `performanceCommand.safeParse().data` 전체 |
| `projects.*` | projects/service.ts:202 | `projectCommand.parse` 전체 |
| `purchase.return.create` | purchasing/returns.ts:278 | `purchaseReturnCommand.parse` 전체 |
| `purchase.rfq.create` | purchasing/rfq.ts:124 | `{approvalId, supplierIds}`. supplierIds는 `[...].sort()` 기본 정렬(UTF-16 코드 단위, :120) |
| `purchase.rfq.{quote\|select\|order}` | purchasing/rfq.ts:290 | `{id, ...rfqCommand.parse}`(경로 id가 첫 키) |
| `purchase.save` | purchasing/service.ts:108 | `purchaseSave.parse` 전체 |
| `purchase.submit` | purchasing/service.ts:213 | `{id, input}`, input = `submitCommand.parse` |
| `purchase.order.create` | purchasing/service.ts:449 | `{id, supplierId, lines}`. lines는 `sourceLineId.localeCompare`로 정렬한 parse 결과(:441-443). Rust는 ICU 기본 정렬과 같은 비교를 쓴다(대소문자 섞인 UUID 사례를 벡터에 넣는다) |
| `purchase.order.confirm`, `purchase.receipt.create` | purchasing/service.ts:477 | `{approvalId, ...fulfillmentCommand.parse}` |
| `severance.*` | retirement/severance.ts:346 | `severanceCommand.safeParse().data` 전체 |
| `sales.*` | sales/service.ts:350 | `salesCommand.parse` 전체 |
| `sales.taxInvoice.*` | sales/tax-invoices.ts:323 | `salesTaxInvoiceCommand.parse` 전체 |
| `subcontract.*` | subcontract/service.ts:229 | `subcontractCommand.parse` 전체 |
| `training.requirement.assign`, `training.target.complete` | training/requirements.ts:131, :192 | `publishTrainingRequirement`, `completeTrainingTarget` safeParse data 전체 |
| `training.course.save`, `training.offering.save` | training/service.ts:148, :198 | `trainingCourseCommand`, `trainingOfferingCommand` safeParse data 전체 |

#### 인라인 멱등 (command_results 직접 조회/저장)

`command::run`과 해시 입력, 행 잠금, 오류 코드가 다르다. `write::reload` + `command::lookup/store`로 조립하고 해시는 `command::digest(hash_input(&req))`로 만든다.

| 모듈 | app_users 잠금 | operation | 해시 입력 구성 | 재사용 오류 |
| --- | --- | --- | --- | --- |
| employees | FOR UPDATE (:248) + `lock::sha256_key` | `employee.batch` | `request.changes` 배열(요청 순서 그대로, :222) | 409 IDEMPOTENCY_KEY_REUSED "같은 요청 ID에 다른 내용이 있습니다" |
| organization | FOR UPDATE (:273) | `organization.update` | 배열 `[kind, targetId, employeeId, rowVersion]`(:255-256) | 409 IDEMPOTENCY_KEY_REUSED (:284-298) |
| hr-register | FOR NO KEY UPDATE (:54) | `hr.register` | `hrRegisterCommand.parse` 전체(route:35, service :326) | 409 IDEMPOTENCY_KEY_REUSED (:338-352) |
| education-requests | FOR NO KEY UPDATE (:52) | `education.draft.save` | `educationRequestSave.parse` 전체(:293-295) | 409 IDEMPOTENCY_KEY_REUSED (:304-318) |
| personnel | FOR NO KEY UPDATE (:50) | `personnel.change` | `personnelCommand.parse` 전체(route:35, service :326) | 409 PERSONNEL_CONFLICT "요청 ID가 다른 내용에 사용되었습니다." |
| recruiting | FOR NO KEY UPDATE (:40) | `recruiting.change` | `recruitmentCommand.parse` 전체(route:35, service :330) | 409 RECRUITMENT_CONFLICT |
| leave | FOR NO KEY UPDATE (:76) | `leave.change` | `leaveCommand.parse` 전체(route:29, service :874) | 409 LEAVE_CONFLICT |
| payroll-profiles | FOR NO KEY UPDATE (:55) | `payroll.profile` | `payrollProfileCommand.parse` 전체(route:35, service :272) | 409 PAYROLL_PROFILE_CONFLICT |
| retirement | FOR NO KEY UPDATE (:70, :496) | `retirement.change` | `retirementCommand.parse` 전체(route:35, service :476) | 409 RETIREMENT_CONFLICT |
| chat | FOR UPDATE/SHARE OF app_users (chat/service.ts:66) | `chat.<action>` | 배열 `[employeeId, cmd]`, cmd = `chatCommand.parse`(:470), employeeId는 재조회 계정 값(:479-480) | 409 CONFLICT "이미 사용한 요청 ID입니다." (:489-492) |

#### command_results 밖의 멱등

| 모듈 | 저장 위치 | 비교 입력 |
| --- | --- | --- |
| benefits | `benefit_commands.signature` (benefits/service.ts:321-345) | sha256(JSON.stringify(`[targetId, cmd]`)). targetId: policy.save는 `cmd.id ?? ""`(:397), submit은 `cmd.policyId`(:497), decide/withdraw는 경로 id(:622, :707). 불일치 409 CONFLICT "이미 사용한 요청 번호입니다." |
| mail | `sent_mail(owner_id, request_id)` (db/schema.ts:538) | 해시 없음. recipient, subject, body, inReplyTo 문자열 비교(mail/service.ts:98-103) |
| attendance 타각 | `attendance_punches(employee_id, request_id)` (db/schema.ts:644) | 해시 없음. previousId 체인(attendance/service.ts:199, :219) |
| exports (Phase 9 참고) | `export_jobs.payload_hash` | sha256(JSON.stringify(`{format, query, selectedIds}`)) (exports/service.ts:21-29) |

### 0.3 전환 기간 동시 쓰기 규칙

- 같은 advisory lock 키를 TS와 Rust가 같은 값으로 계산한다. 이 문서에 나오는 키 전체: actor_id(approvals/service.ts:72), `work-calendar:<orgId>`(attendance/schedule.ts:14), `benefits.budget/<employeeId>/<policyId>/<period>`(benefits/service.ts:513), `finance.period:<month>`(finance/posting-period.ts:8), `maintenance:<orgId>`(maintenance/service.ts:199), `inventory:<orgId>`(manufacturing/service.ts:333), `org.corporation.catalog`(org-master/corporations.ts:102), `org.master.hierarchy`(org-master/reorganization.ts:91, org-master/service.ts:89), `recruiting:<email>`(recruiting/service.ts:267), sha256 `<actorId>:employee.batch:<requestId>`(employees/service.ts:225-232). 각 Task C 단계에서 `scripts/lock-vectors.mjs`(마스터 Task 2.2)에 해당 키를 추가하고 `scripts/lock-inventory.mjs`로 누락이 없는지 확인한다.
- 재사용 오류: `IDEMPOTENCY_KEY_REUSED`는 공통 `command()`를 쓰는 operation에만 기대한다. 다른 operation은 0.2절 표의 TS 코드를 쓴다.
- 해시: 쓰기가 있는 모든 Task의 C 단계에서 0.2절 표의 operation마다 Rust `hash_input`을 구현하고, `scripts/command-vectors.mjs <module>`(마스터 Task 2.1)이 TS 호출 지점에서 채집한 직렬화 문자열과 sha256을 Rust `#[test]`로 바이트 단위 대조한다. Zod 필드 순서만 맞추는 방식으로 대신하지 않는다.
- `command_results.result`에 저장하는 JSON은 TS 응답과 같은 모양이어야 한다(재전송 시 그대로 반환).
- `authorized_write`를 거치지 않고 쓰기 트랜잭션을 직접 여는 모듈(예: mail/service.ts:86처럼 `approvalActor`를 직접 부르는 경로)은 `write::reload` 전에 actor 잠금(`lock::xact_text`, actor id 소문자 하이픈 문자열)을 직접 잡는다. lock-inventory는 키 계열 단위로 대조하므로 이 누락을 잡지 못한다. 리뷰에서 확인한다.

### 0.4 HTTP/오류 계약 (모든 Task)

- `http.ts:62-100 errorResponse`: `ApiError` -> `{code,message,correlationId,approvalId?}`. `approvalId`는 값이 있을 때만 키가 있다(`skip_serializing_if = "Option::is_none"`). 현재 값을 채우는 곳은 purchasing/service.ts:95-100, education-requests/approval.ts:34-39, education-requests/service.ts:362-368 세 곳이다.
- Zod `.parse` 실패 -> 422 `{code:"VALIDATION",message:"입력값을 확인하세요",details:flatten(),issues:[{path,message}],correlationId}` (http.ts:78-91). `safeParse` 후 `invalid(msg)` -> 422 `{code:"VALIDATION",message:<한국어>,correlationId}`만. Task마다 어느 쪽인지 적는다. Rust `ax_kernel::validate`는 `details`와 `issues`의 메시지 문자열까지 Zod 출력과 같게 만든다.
- 도메인 오류 상태는 실제 helper를 따른다. `errors.ts`의 `invalid`는 422 VALIDATION, `conflict`는 409다. 아래 모듈은 자체 helper로 **400**을 쓴다: INVALID_MANUFACTURING_INPUT(manufacturing/service.ts:58-59), INVALID_PRODUCTION_PLAN(planning.ts:39-40, planning-bom.ts:13-14), INVALID_NONCONFORMANCE(nonconformance.ts:50-51), INVALID_LOT_ALLOCATION(lot-post.ts:18-19), INVALID_INVENTORY_VALUATION(valuation-post.ts:23-24), INVALID_MAINTENANCE_INPUT(maintenance/service.ts:28-29). purchasing/rfq.ts:38-39 `invalid(code, msg)`는 422에 코드를 지정하고, purchasing/returns.ts:64-65 `conflict(code, msg)`는 409다. finance/periods.ts:247 SEPARATION_REQUIRED는 403이다.
- 래퍼(approval-http.ts): W/D는 POST에서 `assertSameOrigin`(403 "허용되지 않은 요청 출처입니다", http.ts:6-10)과 `assertJson`(422 "JSON 요청이 필요합니다", http.ts:12-16)을 먼저 하고 본문 파싱 실패는 `null`로 넘긴다. D는 `[id]`가 uuid가 아니면 404 "신청서를 찾을 수 없습니다."(approval-http.ts:23, approvals/service.ts:55). M(수동)은 route마다 다르므로 Task에 적는다.
- `Cache-Control: private, no-store`는 현재 Caddy가 `/api/*` 응답에 붙인다. 마스터 Task 0.1의 `route` 블록에서 rust, next 두 `reverse_proxy` 모두 같은 `header_down`을 유지해야 한다. Rust 응답 자체에도 같은 값을 넣어 `api.via("rust")` 직접 호출과 비교가 맞게 한다.
- `timestamp without time zone`은 커널 `DbTime`으로만 읽고 쓴다. 업무 시간대 SQL은 `businessTimeZone`("Asia/Seoul")을 리터럴이 아닌 바인드 파라미터로 넘긴다(TS와 같은 SQL).

### 0.5 Caddy 규칙

- 구조: 마스터 Task 0.1을 따른다. 기존 `handle /api/internal/*`(404)가 `handle /api/*`보다 앞에 있다. `handle /api/*` 안에서는 `route { @rust path ...; reverse_proxy @rust api:8081 {...}; reverse_proxy web:3000 {...} }`로 순서를 고정한다. `/openapi.json`은 별도 handle이다. 모듈 Task D 단계는 이 구조를 바꾸지 않고 `@rust path` 목록에 경로만 추가한다.
- 경로 표기: 존재하는 route만 정확 경로로 넣는다. 그 접두 아래 route를 Task가 모두 가져갈 때만 `X/*`를 쓰고, `X` 자체가 route이면 `X`와 `X/*`를 함께 넣는다. Caddy `path /api/x/*`는 `/api/x`와 맞지 않는다.
- 예외: Task 3.4만 정규식이 필요하다. 같은 `route` 안 `@rust` 프록시 다음, next 프록시 앞에 `@rust_re path_regexp ^/api/employees/[^/]+/files$`와 `reverse_proxy @rust_re api:8081 { header_down X-AX-Upstream rust }`를 두고 Task 4.3에서 둘 다 삭제한다. `scripts/caddy-order.mjs`가 이 블록을 rust 그룹으로 인정하도록 3.4에서 함께 고친다.
- 검사: 모든 D 단계 뒤 `caddy adapt --config deploy/caddy/Caddyfile`과 `node scripts/caddy-order.mjs`가 PASS여야 한다(`/api/internal/*` handle이 `/api/*` handle보다 앞, route 안 rust 다음 next).
- WebSocket: Caddy 2.10.2는 101 응답에 `header_down`을 적용하지 않는다. WS upstream은 접속 로그로 확인한다(Rust `ws_upgrade` tracing 이벤트, Node 채팅 게이트웨이 로그).
- upstream 헤더: 이름 `X-AX-Upstream`, 값 `rust` 또는 `next`. E 단계의 "upstream" 표기는 `tests/api/upstreams.json`에서 그 Task 경로의 기대값을 `rust`로 바꾸고, `expectUpstream`이 모든 요청의 메서드, 상태, upstream을 함께 단언함을 뜻한다. 수동 확인: `curl -s -o /dev/null -D - -b "$COOKIE" "$BASE_URL<경로>" | grep -i '^x-ax-upstream: rust'`. 아직 넘기지 않은 이웃 경로는 `next`로 단언한다.
- 되돌리기: 문제가 생기면 그 Task가 추가한 경로만 `@rust path`에서 빼고 `upstreams.json`을 `next`로 되돌린다.

### 0.6 테스트 규칙

- HTTP 테스트 파일은 `tests/api/<module>.test.ts`. DB 준비/검증 SQL은 원본을 유지하고 Service 호출만 HTTP로 바꾼다. 응답은 `packages/contracts` 스키마로 `parse`한다.
- 주체: 원본이 임의 issuer(예: `project-test`, tests/integration/projects.test.ts:33)의 `app_users` fixture와 `resolveActorContext(actorId)`를 쓰면 Next가 그 주체를 찾지 못한다(auth/context.ts:65-98). 마스터 Task 0.2 `api.createUser({ username, role, orgId, dataScope, employeeId? })`로 대체한다. 이 함수는 user, account(seed와 같이 `providerId="credential"`, `accountId=user.id`, 해시된 비밀번호), app_users(issuer `local-password`, subject = username)를 연결해 만들고 HTTP로 로그인한다. DB 준비 SQL이 actor id를 쓰면 username으로 `app_users`를 조회해 얻는다. 시드 계정은 `api.as(username)`을 쓴다.
- 멱등 사례: 쓰기가 있는 모듈의 HTTP 테스트에는 operation마다 다음 6가지를 넣는다. (1) optional 필드 생략과 `null` 전송, (2) 품목 배열 순서 반전(정렬하는 operation은 같은 해시, 정렬하지 않는 operation은 409), (3) `.default()`가 적용되는 optional 생략, (4) `.transform()`이 바꾸는 입력(공백, 대소문자, 숫자 문자열), (5) 중첩 객체 안 배열, (6) 같은 DB에서 `api.via("next")`와 `api.via("rust")`에 같은 요청 ID와 본문을 동시에 보낸다(Promise.all 20회). 기대값은 operation별 TS 실제 동작이다. 먼저 Next끼리 동시 요청(`api.via("next")` 2개)으로 응답 집합과 업무 효과를 기록한다. 그다음 next/rust 혼합 결과가 그 집합 안에 있고 업무 효과(행 변경, 성공 감사)가 같은지 단언한다. 공통 `command()`를 쓰는 operation(파일럿 `projects.*` 포함)은 두 응답이 같은 성공 상태와 본문이고, 업무 행 변경과 감사 행 수는 Next 단독 실행에서 기록한 operation별 건수와 같다. 감사가 2종 이상인 operation이 있다. 예: 차변전표가 생기는 구매 반품은 `purchase.return.debit-note` 감사와 공통 `command()` 감사가 각 1건이다(purchasing/returns.ts:501, approvals/service.ts:154). 재전송 뒤에도 각 감사는 1건이다. 인라인 멱등 모듈은 0.2절 표의 실제 응답을 따른다(예: 인사기록의 다른 본문은 `PERSONNEL_CONFLICT`(personnel/service.ts:364), 메일 동시 재전송은 `submitting`과 `accepted`가 섞일 수 있음(mail/service.ts:122)). 같은 요청 ID에 다른 본문을 보낼 때의 상태와 코드도 operation별 TS 값으로 단언한다. (6)은 `tests/api/command-handoff.test.ts`에 모듈 사례로 추가한다. 해당 스키마에 default나 transform이 없으면 그 항목은 "없음"으로 적는다.
- HTTP 테스트는 백엔드와 무관하다. 다른 모듈 경로를 함께 부르는 테스트(예: overnight-shift가 `/api/payroll` 호출)는 주 모듈 Task에서 옮기고, 나중 모듈 Task E 단계에서 다시 돌린다.
- HTTP로 표현할 수 없는 테스트(내부 함수 직접 호출, worker 함수, `vi.mock`으로 시계를 바꾸는 테스트)는 `crates/<crate>/tests/<name>.rs` Rust 통합 테스트로 옮긴다. 시계 고정은 `ax_kernel::time::Clock::Fixed(OffsetDateTime)`를 `AppState`에 주입한다(Task 5.2 C에서 커널에 추가, 이전에는 `Clock::Db`만 존재).
- 서버 계산 규칙은 `crates/rules`로 옮기고 TS 단위 테스트 입력/기대값을 `#[test]`로 옮긴다. 화면도 쓰는 규칙(day-work, attendance, national-holidays, work-regimes, social-insurance, severance-tax)은 `scripts/rule-vectors.mjs <rule>`가 TS로 만든 `crates/rules/tests/fixtures/<rule>.json`을 Rust가 읽어 대조한다.
- `pnpm api:diff <module>`(마스터 Task 0.2): 같은 시드에서 Next와 Rust 기록을 같은 순서로 비교한다. 정규화는 `correlationId`, UUID, 시각, 쿠키 값만. 성공 응답과 실패 응답(400, 403, 404, 409, 413, 422, 503)을 모두 비교하며 `message`, 422의 `details`와 `issues` 메시지 문자열까지 같아야 한다. 각 Task A 단계는 0.4절의 오류 상태별 실패 요청을 하나 이상 넣는다.

### 0.7 크레이트 배치와 순환 해소

크레이트 배치는 spec D1을 따른다. Phase는 사용자 지정 순서이고 크레이트는 spec 소속이다(예: Phase 3 프로젝트는 `ax-ops`, Phase 5 교육은 `ax-approval`, 복리후생은 `ax-pay`).

| 순환 (TS import 근거) | 해소 |
| --- | --- |
| 근태 <-> 휴가: attendance/work.ts:38, regimes.ts:34, regime-facts.ts:16 -> leave/settlement; leave/service.ts:34-39 -> attendance/schedule, regime-plans | 같은 크레이트 `ax-time`. Task 5.1이 양쪽 기반 함수를 먼저 옮긴다 |
| 조직 <-> 급여: employees/service.ts:17 -> payroll-profiles/basis; retirement/service.ts:307-322 -> employees, app_users 갱신 | `ax-pay -> ax-org` 방향만 허용. 포트 타입 `InitialSalary`와 `PayrollSalaryPort`는 ax-org 소유, 구현은 ax-pay, 주입은 ax-server(아래). 현재 급여 SQL 조각은 ax-org가 읽기로 가진다 |
| 결재 <-> 구매: approvals/detail.ts:4 -> purchasing.purchaseSnapshot; purchasing/service.ts:24-29 -> createApproval, resolvePolicy | `ax-purchasing -> ax-approval` 방향만 허용. 포트 타입 `PurchaseSnapshot`과 `ApprovalSnapshotPort`는 ax-approval 소유, 구현은 ax-purchasing, 주입은 ax-server(아래) |
| 회계 <-> 생산: finance/settlements.ts:29 -> manufacturing.lockInventory; manufacturing/valuation.ts:28-35, valuation-post.ts:7-8 -> finance | `lock_inventory`와 재고평가(valuation, valuation-post)를 `ax-finance`로 옮긴다(spec D1 "ax-finance: 재고평가"). `ax-ops -> ax-finance` 방향만 남는다 |
| 생산 <-> 영업: manufacturing/sales-demand.ts:4 -> sales/fulfillment.remainingSalesLines; sales/service.ts:28, returns.ts:16 -> manufacturing | `remaining_sales_lines`(순수 함수 20줄)를 `ax-rules::sales`로 옮긴다. `ax-sales -> ax-ops` 방향만 남는다 |

남는 크레이트 방향: kernel < auth < rules < org < time < approval < pay < finance < ops < sales, purchasing; groupware -> org, approval. 다른 크레이트 테이블 쓰기는 소유 크레이트 공개 함수로 바꾼다: `finance_open_items`(purchasing/returns.ts), `employees`(retirement/service.ts:307), `app_users`(retirement/service.ts:317, organization/service.ts:236, home/service.ts:38).

```rust
// ax_org::ports (Task 4.3에서 정의, ax-org 소유)
pub struct InitialSalary { pub employee_id: Uuid, pub org_id: Uuid, pub monthly_salary: Option<Money>, pub hire_date: Date, pub actor_id: Uuid }
#[async_trait] pub trait PayrollSalaryPort: Send + Sync {
    async fn initialize(&self, tx: &mut Tx, input: InitialSalary) -> Result<(), ApiProblem>; // basis.ts:18
}
// 구현: ax_pay::payroll_profiles::basis::PayrollSalaryAdapter: ax_org::ports::PayrollSalaryPort (ax-pay가 ax-org에 의존)

// ax_approval::ports (Task 6.3에서 정의, ax-approval 소유)
pub struct PurchaseSnapshot { pub lines: Vec<PurchaseSnapshotLine>, pub orders: Vec<PurchaseOrderView> } // packages/contracts PurchaseSnapshot과 같은 JSON
#[async_trait] pub trait ApprovalSnapshotPort: Send + Sync {
    async fn purchase(&self, tx: &mut Tx, approval_id: Uuid) -> Result<PurchaseSnapshot, ApiProblem>; // purchasing/service.ts:248
}
// 구현: ax_purchasing::snapshot::PurchaseSnapshotAdapter: ax_approval::ports::ApprovalSnapshotPort (ax-purchasing이 ax-approval에 의존)

// 주입: crates/server/src/state.rs
// 업무 크레이트 라우터는 `router<S>() where PgPool: FromRef<S>, Arc<Config>: FromRef<S>, Arc<dyn Port>: FromRef<S>` 제네릭 상태를 받는다(마스터 Task 0.1).
pub struct AppState { pub payroll_salary: Arc<dyn ax_org::ports::PayrollSalaryPort>, pub approval_snapshots: Arc<dyn ax_approval::ports::ApprovalSnapshotPort>, /* pool, config, clock */ }
// ax-server가 AppState에 FromRef를 구현하고 어댑터를 넣어 모든 라우터를 조립한다. ax-org와 ax-approval은 ax-pay, ax-purchasing을 import하지 않는다.
```

---

## 1. 의존 표

마스터 플랜 선행(0.1-2.2)은 모두 공통이라 생략한다. 같은 행의 선행이 끝나면 병렬 진행 가능하다.

| Task | 범위 | 크레이트 | 선행 |
| --- | --- | --- | --- |
| 3.1 | 프로젝트 (파일럿) | ax-ops | - |
| 3.2 | 감사 조회 | ax-groupware | 3.1 |
| 3.3 | 홈/내 정보 + 조직 개요/결재함/최근 신청 읽기 선행 이식 | ax-groupware, ax-org, ax-approval | 3.1 |
| 3.4 | 파일 + 사원 단건 읽기 선행 이식 | ax-groupware, ax-org | 3.1 |
| 3.5 | 메일 | ax-groupware | 3.1 |
| 3.6 | 채팅 + WebSocket | ax-groupware | 3.1 |
| 4.1 | 조직, 조직 기준, 법인 | ax-org | 3.3 |
| 4.2 | 조직개편 | ax-org, ax-rules | 4.1 |
| 4.3 | 사원 + 급여 기준 basis | ax-org, ax-pay | 3.4 |
| 4.4 | 인사기록/발령, 인사 변경 | ax-org | 3.3 |
| 4.5 | 채용, 평가 | ax-org | 3.3 |
| 5.1 | 타각, 팀 근태, 근무 달력, 공휴일 + 근태/휴가 기반 함수 | ax-time, ax-rules | 3.1 |
| 5.2 | 일별 근무 + 휴가 신청 | ax-time | 5.1 |
| 5.3 | 근로시간제 | ax-time, ax-rules | 5.1 |
| 5.4 | 연차 발생 | ax-time, ax-rules | 5.2 |
| 5.5 | 연차 사용촉진 | ax-time, ax-rules | 5.2 |
| 5.6 | 교육 과정/필수 교육 | ax-approval | 3.3 |
| 5.7 | 복리후생 | ax-pay | 4.3 |
| 6.1 | 결재선 정책 + 결재 생성 | ax-approval | 3.3 |
| 6.2 | 교육 신청(내 신청) | ax-approval | 6.1, 5.6 |
| 6.3 | 결재함, 결정, 상세 + 구매 스냅샷 선행 이식 | ax-approval, ax-purchasing | 6.2 |
| 7.1 | 회계 전기 커널 + 계정/전표/보고서/기간 | ax-finance | 3.1 |
| 7.2 | 정산, 대변, 은행, 재고 회계 | ax-finance | 7.1 |
| 7.3 | 고정자산 | ax-finance, ax-rules | 7.1 |
| 7.4 | 재고평가 | ax-finance | 7.2 |
| 7.5 | 급여 기준(기본급), 세무 기준 | ax-pay | 4.3 |
| 7.6 | 지급일정, 간이세액, 사회보험 예상 | ax-pay, ax-rules | 7.5, 5.1 |
| 7.7 | 급여 계산/확정/대장 | ax-pay | 7.6, 7.1 |
| 7.8 | 지급 대사 + xlsx | ax-pay | 7.7 |
| 7.9 | 퇴직, 퇴직금 | ax-pay, ax-rules | 7.5, 7.1, 4.3 |
| 8.1 | 구매 요청/발주/입고 + 입고 장부 흡수 | ax-purchasing | 6.3 |
| 8.2 | 생산 기본 + 재고 전기 커널 | ax-ops | 7.2, 7.4 |
| 8.3 | 견적(RFQ), 구매 반품 | ax-purchasing, ax-rules | 8.1, 8.2 |
| 8.4 | 영업 + 세금계산서 | ax-sales, ax-rules | 8.2, 7.1 |
| 8.5 | 생산 계획 + 로트 추적 | ax-ops | 8.2, 8.4 |
| 8.6 | 부적합 | ax-ops | 8.2, 7.4 (경로 와일드카드 합치기는 8.5 완료 후) |
| 8.7 | 외주 | ax-ops | 8.2 |
| 8.8 | 설비 보전 | ax-ops | 3.1 |

Phase 8 내부 순서는 사용자 나열(구매, 영업, 생산, 외주, 설비)과 다르다. 구매 반품(purchasing/returns.ts:43)과 영업(sales/service.ts:28, returns.ts:16)이 생산 재고 전기 함수를 부르므로 생산 기본(8.2)을 먼저 둔다. `/api/manufacturing/*` 와일드카드는 8.5와 8.6이 모두 끝난 뒤 둘 중 나중에 끝나는 Task의 D 단계에서 합친다. 그 전에는 정확 경로만 넘긴다.

---

## Phase 3. 그룹웨어

### Task 3.1: 프로젝트 (파일럿, `ax-ops::projects`)

- **Routes:** `GET /api/projects`(W, 쿼리스트링 전체 -> `projectsWorkspace`), `POST /api/projects`(W). Caddy: `/api/projects` 정확 경로만(하위 route 없음).
- **TS 원본:** projects/service.ts 293, projects/tables.ts 99, route 12 = 404.
- **Rust 대상:** `crates/ops/{Cargo.toml,src/lib.rs}`, `crates/ops/src/projects/{mod.rs,routes.rs,service.rs,sql/workspace.sql,sql/command.sql}`.
- **Consumes:** `write::authorized_write`, `command::run`, `write::require_grant`, `version::check`.
- **Produces:** 없음(타 모듈이 import하지 않음).
- **잠금/멱등:** actor lock(approvalWrite, approvals/service.ts:70-72). operation `projects.{project|task|status|time}`(projects/service.ts:198), changed_fields 표(:188-193).
- **테스트:** 통합 `projects.test.ts` -> `tests/api/projects.test.ts`. 단위 없음. e2e `projects.spec.ts`.
- **보존 동작:** `projectCommand.parse`(:196) Zod 422 details. 409 VERSION_CONFLICT "작업 상태가 변경됐습니다. 다시 조회하세요."(:27-28), 404 "프로젝트, 작업 또는 사원을 찾을 수 없습니다."(:26).
- **Steps:**
  - [ ] A. `tests/api/projects.test.ts` 작성. 원본의 `project-test` issuer fixture(tests/integration/projects.test.ts:33)는 `api.createUser({ username, role, orgId, dataScope })`로 바꾼다(0.6, 원본과 같이 SALES_MANAGER 3명과 PURCHASER 1명, `dataScope` ORG, 그중 1명은 다른 조직). 0.6 멱등 사례 6종을 operation `projects.{project|task|status|time}`마다 넣고 `command-handoff.test.ts`에 projects 동시 요청 사례를 추가한다.
  - [ ] B. `pnpm test:api -- tests/api/projects.test.ts` PASS (Next).
  - [ ] C. 크레이트 생성, workspace members 추가, 구현, `command-vectors.mjs projects`로 `hash_input` 바이트 대조, `cargo test -p ax-ops` PASS.
  - [ ] D. `@rust path`에 `/api/projects` 추가. `caddy adapt`와 `node scripts/caddy-order.mjs` PASS.
  - [ ] E. 같은 HTTP 테스트 PASS (Rust), `pnpm api:diff projects` 차이 0, `upstreams.json`의 `/api/projects` = rust, `command-handoff.test.ts` PASS, `pnpm e2e tests/e2e/projects.spec.ts` PASS.
  - [ ] F. `feat(rust): projects API를 ax-server로 이관`

### Task 3.2: 감사 조회 (`ax-groupware::audit`)

- **Routes:** `GET /api/audit`(M, `from`/`to` 쿼리, 응답 `{rows}`, route에 Cache-Control 없음). Caddy: `/api/audit`.
- **TS 원본:** audit/service.ts 30, route 17 = 47.
- **Rust 대상:** `crates/groupware/{Cargo.toml,src/lib.rs}`, `crates/groupware/src/audit/{mod.rs,routes.rs,service.rs}`.
- **Consumes:** `policy::can`. **Produces:** 없음.
- **잠금/멱등:** 없음(읽기).
- **테스트:** 통합 `audit-scope.test.ts` -> `tests/api/audit.test.ts`. e2e `audit-layout.spec.ts`, `auth-and-workspace.spec.ts`.
- **보존 동작:** 403 "감사 기록 권한이 없습니다", 403 "감사 기록은 전사 범위 계정만 조회할 수 있습니다"(audit/service.ts:15-17). 100행, `occurred_at desc`(:8, :28-29). `rows`는 drizzle `select()` 전체 행이므로 키는 audit_events 스키마의 camelCase 필드명(db/schema.ts:225). `from`/`to`는 JS `new Date()` 파싱이므로 잘못된 값의 현재 응답(상태 코드)을 A 단계 테스트로 고정한다.
- **Steps:**
  - [ ] A. `tests/api/audit.test.ts` 작성(잘못된 `from` 케이스 포함).
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-groupware` PASS.
  - [ ] D. `@rust path`에 `/api/audit`.
  - [ ] E. Rust PASS, `pnpm api:diff audit` 0, upstream `GET /api/audit`, e2e `audit-layout.spec.ts auth-and-workspace.spec.ts` PASS.
  - [ ] F. `feat(rust): audit API를 ax-server로 이관`

### Task 3.3: 홈/내 정보 + 읽기 선행 이식 (`ax-groupware::home`)

홈은 Phase 4, 6 모듈의 읽기 함수를 부른다(home/workspace.ts:3-6). 이 Task가 그 읽기 함수를 소유 크레이트에 먼저 옮기고, Task 4.1, 6.2, 6.3은 이를 소비해 확장한다.

- **Routes:** `GET /api/home`(M), `GET /api/home/mode`(M), `PUT /api/home/mode`(M, 같은 출처 + JSON), `GET /api/my-profile`(M, `{self}`), `GET /api/my-profile/view`(W). Caddy: `/api/home /api/home/* /api/my-profile /api/my-profile/*`.
- **TS 원본:** home/service.ts 43, home/workspace.ts 62, organization/my-profile.ts 25, routes 14+31+16+4. 선행 이식: organization/service.ts:55-248(getOrganizationOverview 약 194), approvals/service.ts:203-319(ownerGrants, listApprovals 약 117), education-requests/service.ts:40-102(getActor, getLatestEducationDraft 약 63). 합계 약 570. D9 로더: `apps/web/app/home/loadWorkspaceHome.ts`, `apps/web/app/my-profile/loadMyProfile.ts`.
- **Rust 대상:** `crates/groupware/src/home/{mod.rs,routes.rs,service.rs}`, `crates/org/{Cargo.toml,src/lib.rs,src/organization/{mod.rs,read.rs}}`, `crates/approval/{Cargo.toml,src/lib.rs,src/approvals/{mod.rs,list.rs},src/education/{mod.rs,latest.rs}}`, `crates/auth/src/accounts.rs`.
- **Consumes:** `policy::{can, can_read_field}`, `write::reload`.
- **Produces:**
  ```rust
  pub async fn ax_org::organization::overview(pool: &PgPool, actor: &Actor, view: OverviewView /* Directory|SelfOnly */) -> Result<OrganizationOverview, ApiProblem>; // organization/service.ts:55
  pub async fn ax_approval::approvals::list(pool: &PgPool, actor: &Actor, mailbox: ApprovalBox, page: u32, page_size: ApprovalPageSize /* 3|20 */) -> Result<ApprovalPage, ApiProblem>; // approvals/service.ts:242
  pub async fn ax_approval::education::latest_draft(pool: &PgPool, actor: &Actor) -> Result<Option<EducationDraftSummary>, ApiProblem>; // education-requests/service.ts:90
  pub async fn ax_auth::accounts::home_mode(pool: &PgPool, actor: &Actor) -> Result<HomeMode, ApiProblem>;               // home/service.ts:24
  pub async fn ax_auth::accounts::set_home_mode(pool: &PgPool, actor: &Actor, mode: HomeMode) -> Result<HomeMode, ApiProblem>; // home/service.ts:32
  ```
- **잠금/멱등:** 없음. `PUT /api/home/mode`는 `app_users` 단일 UPDATE에 `active=1 AND authz_version=<세션 값>` 조건(home/service.ts:9-17), 0행이면 403 "업무 계정 정보가 변경되었습니다"(:20-21).
- **테스트:** 통합 `home-mode.test.ts` -> `tests/api/home.test.ts`. 원본 테스트가 없는 `/api/home`, `/api/my-profile`, `/api/my-profile/view`는 contracts parse + 권한별(`emp.read` 없음, `approval.decide` 없음) 케이스를 A 단계에서 추가. e2e `home.spec.ts`, `hr-shortcuts.spec.ts`, `groupware-entry.spec.ts`, `profile-nav.spec.ts`.
- **보존 동작:** `readSection`(home/workspace.ts:8-19): 401/403은 전파, 그 밖의 오류는 `failed.<section>=true`, `data=null`. 결재 미리보기 3건(:35), `salaryRead`(:43). `myProfile`은 `emp.read` 없으면 `profile:null`(my-profile.ts:10). 조직 개요의 시간대 바인딩 `(now() at time zone $tz)::date`(organization/service.ts:110). `homeModeUpdate.parse` Zod 422 details. 오류 문구 "사용자 계정이 필요합니다"(home/service.ts:12).
- **Steps:**
  - [ ] A. `tests/api/home.test.ts` 작성.
  - [ ] B. Next PASS.
  - [ ] C. 구현. D9: 두 로더를 `/api/home`, `/api/my-profile/view` fetch로 바꾸고 `WorkspaceHome` 타입을 `packages/contracts/home.ts`, `MyProfile` 타입을 `packages/contracts/my-profile.ts`로 옮긴다(`apps/web/app/page.tsx`, `apps/web/app/my-profile/page.tsx`, `ProfileView.tsx:9`). `pnpm typecheck`, `cargo test -p ax-groupware -p ax-org -p ax-approval` PASS.
  - [ ] D. `@rust path`에 `/api/home /api/home/* /api/my-profile /api/my-profile/*`.
  - [ ] E. Rust PASS, `pnpm api:diff home` 0, upstream `GET /api/home`, `GET /api/home/mode`, `GET /api/my-profile`, `GET /api/my-profile/view`, e2e 4개 PASS.
  - [ ] F. `feat(rust): home, my-profile API를 ax-server로 이관`

### Task 3.4: 파일 + 사원 단건 읽기 선행 이식 (`ax-groupware::files`)

파일 서비스는 모든 경로에서 `getEmployee`로 행 범위를 검사한다(files/service.ts:26, :99, :129, :150). `getEmployee`는 급여 SQL 조각(payroll-profiles/basis.ts:9-17)을 쓴다. 이 Task가 읽기 부분을 ax-org에 먼저 옮긴다.

- **Routes:** `GET /api/employees/[id]/files`(M, `{rows}`), `POST /api/employees/[id]/files`(M, 같은 출처만 검사, multipart, 201), `GET /api/files/[id]/content`(M, 스트림 첨부), `DELETE /api/files/[id]`(M, 같은 출처만). Caddy: `@rust path`에 `/api/files/*`, 0.5 예외 규칙의 `@rust_re path_regexp ^/api/employees/[^/]+/files$` 프록시(Task 4.3에서 삭제하고 `/api/employees/*`로 대체).
- **TS 원본:** files/service.ts 205, storage/fs.ts 145, routes 55+34+16. 선행 이식: employees/service.ts:37-46(scopeSql), :149-190(getEmployee), payroll-profiles/basis.ts:9-17. 합계 약 515.
- **Rust 대상:** `crates/groupware/src/files/{mod.rs,routes.rs,service.rs}`, `crates/groupware/src/storage.rs`(Task 1.5 health/ready에 이미 있으면 재사용), `crates/org/src/employees/{mod.rs,read.rs,salary_sql.rs}`.
- **Consumes:** `policy::{can, can_read_field, project_employee}`, `audit::{write, write_failure}`.
- **Produces:**
  ```rust
  pub async fn ax_org::employees::get_employee(pool: &PgPool, actor: &Actor, id: Uuid, for_export: bool) -> Result<serde_json::Value, ApiProblem>; // employees/service.ts:149, 투영 + sensitive_read 감사
  pub fn ax_org::employees::scope_filter(actor: &Actor) -> ScopeFilter; // employees/service.ts:37 (Phase 9 출력도 사용)
  pub fn ax_org::employees::current_salary_sql() -> &'static str;     // basis.ts:9-17, $tz 바인드
  pub async fn ax_groupware::files::apply_scan_result(pool: &PgPool, id: Uuid, verdict: ScanVerdict) -> Result<bool, ApiProblem>; // files/service.ts:184 (Phase 9 worker)
  pub struct ax_groupware::storage::FsStorage; // put(key, stream, meta) -> Stored{size, sha256}, get(key), delete(key); new_object_key(id) (storage/fs.ts:73, :142); check_marker() (:21)
  ```
- **잠금/멱등:** advisory 없음, command_results 없음. 삭제는 `where row_version = <읽은 값>` 낙관적 갱신, 0행이면 409 CONFLICT "파일 상태가 변경됐습니다. 다시 시도하세요"(files/service.ts:157-171).
- **테스트:** 통합 `files.test.ts` -> `tests/api/files.test.ts`. `applyFileScanResult` 직접 호출 -> `crates/groupware/tests/files_scan.rs`. `fileStorage`, `newObjectKey`, `checkStorageMarker` 직접 호출 -> `crates/groupware/tests/storage.rs`. e2e `workspace-system.spec.ts`.
- **보존 동작:** multipart 상한 5 MiB + 32 KiB, 30초 타임아웃(route `employees/[id]/files`:20-28), 413 FILE_TOO_LARGE "파일은 5 MiB 이하여야 합니다", 503 RETRY "업로드 시간이 초과됐습니다"(http.ts:18-60), multipart 아님 422 "파일 요청 형식이 올바르지 않습니다". `file` 필드 없음은 route가 직접 만든 422 `{code,message:"파일을 선택하세요",correlationId}`(route:30-38). 파일명 정제 정규식(files/service.ts:29-32), 확장자+MIME+매직바이트 PNG/PDF(:34-43), fixture 프로필 해시 면제(:12-13, :53, :66-72), 임시파일 0600 + 하드링크 게시(storage/fs.ts:97-102), 마커 검사(:21-31). 다운로드 헤더 `Content-Disposition: attachment; filename="download"; filename*=UTF-8''<encodeURIComponent>`, `X-Content-Type-Options: nosniff`, `Content-Length`(route `files/[id]/content`). Rust 퍼센트 인코딩 집합은 JS `encodeURIComponent`와 같게(`A-Z a-z 0-9 - _ . ! ~ * ' ( )` 비인코딩). 스트림 전에 `file.download STARTED` 감사, 감사 실패 시 스트림 폐기. `getEmployee` 부수효과: 급여 읽기 권한이면 매 호출 `employee.sensitive_read` 감사(employees/service.ts:169-170).
- **Steps:**
  - [ ] A. `tests/api/files.test.ts` 작성(multipart 업로드, 다운로드 헤더, 413, 422 파일 없음).
  - [ ] B. Next PASS.
  - [ ] C. 구현, Rust 통합 테스트 2개 포함 `cargo test -p ax-groupware -p ax-org` PASS.
  - [ ] D. `@rust path`에 `/api/files/*`, 같은 `route` 안 rust 프록시 다음에 `@rust_re` 프록시 추가, `scripts/caddy-order.mjs`가 `@rust_re`를 rust 그룹으로 인정하도록 수정, `caddy adapt`와 `caddy-order.mjs` PASS. `GET /api/employees/<id>`는 `next`로 단언.
  - [ ] E. Rust PASS, `pnpm api:diff files` 0(다운로드는 바이트 sha256 비교), upstream `GET /api/employees/<id>/files`, `GET /api/files/<id>/content`, e2e `workspace-system.spec.ts` PASS.
  - [ ] F. `feat(rust): files API를 ax-server로 이관`

### Task 3.5: 메일 (`ax-groupware::mail`)

- **Routes:** `GET /api/mail`(M, `mailboxQuery.parse`), `POST /api/mail`(M, 같은 출처 + JSON, route에 Cache-Control 없음), `POST /api/mail/open`(M, `strictObject{box:"inbox"|"sent", id:max 64}`). Caddy: `/api/mail /api/mail/*`.
- **TS 원본:** mail/service.ts 180, mail/account.ts 83, mail/imap.ts 132, routes 34+23 = 452.
- **Rust 대상:** `crates/groupware/src/mail/{mod.rs,routes.rs,service.rs,account.rs,imap.rs,smtp.rs}` (lettre, async-imap, mail-parser).
- **Consumes:** `write::require_grant`, `policy::can`, `audit::write`. **Produces:** 없음.
- **잠금/멱등:** advisory 없음, command_results 없음. 도메인 unique `sent_mail(owner_id, request_id)`(db/schema.ts:538), 내용 다르면 409 IDEMPOTENCY_KEY_REUSED "같은 요청 ID의 메일 내용이 다릅니다."(mail/service.ts:94-108). 감사 `mail.send` outcome SUCCESS/FAILED/UNKNOWN(:163-176).
- **테스트:** 통합 `mail.test.ts` -> `tests/api/mail.test.ts`(greenmail, `compose.groupware.yaml`). e2e `groupware-mail.spec.ts`, `groupware-entry.spec.ts`, `flow-draft-nav.spec.ts`.
- **보존 동작:** 503 MAIL_CONFIG "이 계정의 메일 연결 설정을 확인하세요."(account.ts:28-29), 403 "메일 사용 권한이 없습니다."/"메일 사용 권한이 변경되었습니다."(:33, :43), 503 MAIL_UNAVAILABLE(imap.ts:43-47), 404 "메일이 이동되었거나 삭제되었습니다. 목록을 다시 조회하세요."(:88-92), 413 MAIL_TOO_LARGE 10 MiB(:107-112), 404 "메일을 찾을 수 없습니다."(service.ts:78). Message-ID `<{id}@{domain}>`(:144-145). SMTP 결과 분류: 응답 코드 400 이상 또는 EAUTH/EDNS/ECONNREFUSED/EENVELOPE는 failed, 그 밖은 unknown(:148-153). lettre 오류를 같은 분류로 매핑한다. 계정 설정 파일 `AX_MAIL_CONFIG_FILE`(account.ts:44).
- **Steps:**
  - [ ] A. `tests/api/mail.test.ts` 작성. 0.6 멱등 사례 중 (1), (6)을 `sent_mail` 요청 ID 기준으로 넣는다(해시 대신 문자열 비교).
  - [ ] B. Next PASS(greenmail 포함 격리 Compose).
  - [ ] C. 구현, `cargo test -p ax-groupware` PASS.
  - [ ] D. `@rust path`에 `/api/mail /api/mail/*`.
  - [ ] E. Rust PASS, `pnpm api:diff mail` 0, upstream `GET /api/mail`, e2e 3개 PASS.
  - [ ] F. `feat(rust): mail API를 ax-server로 이관`

### Task 3.6: 채팅 + WebSocket (`ax-groupware::chat`)

- **Routes:** `GET /api/chat`(M, 쿼리 전체), `POST /api/chat`(M, changeChat), `PUT /api/chat`(M, markChatRead), WebSocket `GET /api/chat/live`(현재 next rewrite `apps/web/next.config.ts:6-16` -> `apps/worker/chat-gateway.ts`). Caddy: `/api/chat /api/chat/*`.
- **TS 원본:** chat/service.ts 579, apps/worker/chat-gateway.ts 221, route 46 = 846.
- **Rust 대상:** `crates/groupware/src/chat/{mod.rs,routes.rs,service.rs,live.rs,listener.rs}`, `crates/server/src/main.rs`(WS 라우트 merge).
- **Consumes:** `command::{lookup, store}`, `audit::write`, `ax_auth::context::resolve`.
- **Produces:**
  ```rust
  pub async fn ax_groupware::chat::prune_expired(pool: &PgPool) -> Result<u64, ApiProblem>; // chat/service.ts:569 (Phase 9 worker, 60초/5초 주기)
  ```
- **잠금/멱등:** app_users `FOR UPDATE|SHARE OF app_users`(chat/service.ts:66). operation `chat.{create|invite|send|notifications|retention}`(:478), 해시 `[employeeId, cmd]`(:479), 재사용 409 CONFLICT "이미 사용한 요청 ID입니다.", 권한 변경 403 "채팅을 사용할 권한이 없습니다."(:489-492).
- **테스트:** 통합 `chat.test.ts` -> `tests/api/chat.test.ts`. `chatDelivery`(7회), `pruneExpiredChat`(2회) 직접 호출 -> `crates/groupware/tests/{chat_delivery.rs,chat_prune.rs}`. e2e `chat-live.spec.ts`, `shared-chat.spec.ts`, `group-chat.spec.ts`.
- **보존 동작:** 같은 트랜잭션 안 `pg_notify('ax_chat_events', chatSignal JSON)`(:101-105, contracts/chat.ts). 메시지 50건 + `hasOlder`(:319-320), 멘션 최대 50(:357), 422 INVALID_MEMBER(:340). WS: Origin 정확 일치와 경로 일치 아니면 403(gateway:141-146), LISTEN 미연결이면 503(:149, :159), 쿠키와 authorization 헤더만 전달, 종료 코드 401->4401, 403->4403, 그 밖 1011(:25-28), `bufferedAmount` 256 KiB 초과 1013(:74), LISTEN 끊김 시 전체 1012(:89), 수신 메시지 1008(:176), maxPayload 1024, deflate 끔(:44-48), 대기 이벤트 128개 이상 전체 끊기(:112), 20초 ping/terminate(:194-207), 연결 직후 `{type:"ready",employeeId}`(:177), 이벤트마다 세션 재확인 403 "채팅 계정이 변경되었습니다."(:29-38).
- **Steps:**
  - [ ] A. `tests/api/chat.test.ts` 작성(WS는 e2e가 담당). 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현(`sqlx::PgListener`), Rust 통합 테스트 포함 `cargo test -p ax-groupware` PASS.
  - [ ] A2. Node 게이트웨이 관측값 추가: `apps/worker/chat-gateway.ts`의 업그레이드 성공 콜백(`handleUpgrade`, :162)에 `logger.info({ actorId: a.id }, "chat_ws_ready")` 한 줄을 넣는다(복귀 시험의 증거, Phase 9에서 파일과 함께 삭제). Rust는 같은 시점에 tracing 이벤트 `ws_upgrade`를 남긴다.
  - [ ] D. `@rust path`에 `/api/chat /api/chat/*`를 추가한다(`/api/chat/live`가 Caddy에서 api로 가므로 Next rewrite는 쓰이지 않지만 아직 지우지 않는다).
  - [ ] E. Rust PASS, `pnpm api:diff chat` 0, upstream `GET /api/chat`(헤더), WS는 Rust `ws_upgrade` 로그가 남고 Node 게이트웨이 로그에 새 `chat_ws_ready`가 없음을 확인, e2e 3개 PASS. 복귀 시험: `/api/chat /api/chat/*`를 `@rust`에서 빼면 WS가 Next rewrite를 거쳐 Node 게이트웨이로 가고(`chat_ws_ready` 로그와 `ready` 메시지 수신) e2e 3개 PASS. 다시 rust로 돌린 뒤 `apps/web/next.config.ts`의 `rewrites()`를 지운다. Node gateway(`apps/worker/index.ts:18`)는 Phase 9까지 둔다.
  - [ ] F. `feat(rust): chat API와 WebSocket을 ax-server로 이관`

---

## Phase 4. 조직/인사

### Task 4.1: 조직, 조직 기준, 법인 (`ax-org::{organization, org_master}`)

- **Routes:** `GET /api/organization`(M), `POST /api/organization`(M), `GET/POST /api/org-master`(W), `GET/POST /api/org-master/corporations`(W). Caddy 정확 경로: `/api/organization /api/org-master /api/org-master/corporations`(chart, reorganizations는 4.2까지 Next).
- **TS 원본:** organization/service.ts 350(개요 194줄은 3.3에서 이식), org-master/service.ts 181, org-master/tables.ts 51, org-master/corporations.ts 210, routes 41+10+12 = 855.
- **Rust 대상:** `crates/org/src/organization/{routes.rs,update.rs}`, `crates/org/src/org_master/{mod.rs,routes.rs,service.rs,corporations.rs}`, `crates/auth/src/accounts.rs`.
- **Consumes:** `ax_org::organization::overview`(3.3), `write::authorized_write`, `command::{run, lookup, store}`, `lock::xact_text`, `audit::write_failure`, `time::server_time`.
- **Produces:**
  ```rust
  pub fn ax_org::org_master::require_org_master(actor: &Actor, current: &Actor) -> Result<(), ApiProblem>; // org-master/service.ts:25 (4.2 사용)
  pub async fn ax_auth::accounts::link_employee(tx: &mut Tx, account_id: Uuid, employee_id: Option<Uuid>, expected_row_version: i32) -> Result<(), ApiProblem>; // organization/service.ts:236-241, authz_version + 1
  ```
- **잠금/멱등:** `org.master.hierarchy`(org-master/service.ts:89), `org.corporation.catalog`(corporations.ts:102). organization은 인라인(0.2 표): operation `organization.update`(:38), 감사 action `organization.manager|organization.account`(:258-259). org master `org.master.save`(:76), 법인 `org.corporation.{save|assign|cancel}`(corporations.ts:86-87).
- **테스트:** 통합 `organization.test.ts`, `org-master.test.ts`, `corporations.test.ts` -> `tests/api/{organization,org-master,corporations}.test.ts`(corporations의 `myProfile` 호출은 `/api/my-profile/view`). e2e `organization.spec.ts`, `org-master.spec.ts`, `corporations.spec.ts`, `pay-schedules.spec.ts`.
- **보존 동작:** POST `/api/organization`은 `safeParse` 실패 시 `organization.update FAILED` 감사 후 ZodError 422 details(route:30-35). 409 VERSION_CONFLICT(organization/service.ts:194, org-master/service.ts:102), 409 ALREADY_LINKED(:224), 409 CONFLICT(org-master/service.ts:33). safeParse 문구: "부서 코드, 이름, 상위 부서를 확인하세요."(org-master/service.ts:72-74), "기준일과 부서를 확인하세요."(corporations.ts:25-26), "법인 기준 입력값을 확인하세요."(:84-85). organizations `FOR NO KEY UPDATE`(organization/service.ts:187).
- **Steps:**
  - [ ] A. HTTP 테스트 3개 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-org -p ax-auth` PASS, lock 벡터 2개 추가.
  - [ ] D. `@rust path`에 `/api/organization /api/org-master /api/org-master/corporations`.
  - [ ] E. Rust PASS, `pnpm api:diff organization` 0, upstream 3개 경로, e2e 4개 PASS.
  - [ ] F. `feat(rust): organization, org-master API를 ax-server로 이관`

### Task 4.2: 조직개편 (`ax-org::reorganization`)

- **Routes:** `GET /api/org-master/chart`(W), `GET/POST /api/org-master/reorganizations`(W). Caddy: 정확 경로 2개 추가 후 org-master 항목을 `/api/org-master /api/org-master/*`로 합친다.
- **TS 원본:** org-master/reorganization.ts 753, reorganization-tables.ts 76, core/reorganization.ts 320, routes 6+12 = 1,167.
- **Rust 대상:** `crates/org/src/reorganization/{mod.rs,routes.rs,service.rs,apply.rs}`, `crates/rules/src/reorganization.rs`.
- **Consumes:** `require_org_master`(4.1), `lock::xact_text`, `time::server_time`, `command::run`.
- **Produces:**
  ```rust
  pub async fn ax_org::reorganization::apply_due(pool: &PgPool) -> Result<u32, ApiProblem>; // reorganization.ts:726 (Phase 9 worker 60초)
  ```
- **잠금/멱등:** `org.master.hierarchy`(:91, 4.1과 같은 키). operation `org.reorganization.{save|confirm|cancel}`(:432).
- **테스트:** 통합 `reorganization.test.ts` -> `tests/api/reorganization.test.ts`. `applyDueReorganizations` 직접 호출 -> `crates/org/tests/reorganization_apply.rs`. 단위 `tests/unit/reorganization.test.ts` -> `crates/rules/tests/reorganization.rs`. e2e `reorganization.spec.ts`.
- **보존 동작:** 시간대 바인딩 `(clock_timestamp() at time zone $tz)::date`(:735). 409 VERSION_CONFLICT(:457). safeParse 문구 "기준일과 부서를 확인하세요."(:346-347), "조직개편안을 다시 선택하세요."(:378-379), "조직개편안 입력값을 확인하세요."(:429-430). 확정 시 employees, hr_appointments 갱신(:673, 같은 크레이트).
- **Steps:**
  - [ ] A. HTTP 테스트 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-org -p ax-rules` PASS.
  - [ ] D. `@rust path`의 org-master 항목을 `/api/org-master /api/org-master/*`로.
  - [ ] E. Rust PASS, `pnpm api:diff reorganization` 0, upstream `GET /api/org-master/chart`, e2e PASS.
  - [ ] F. `feat(rust): reorganization API를 ax-server로 이관`

### Task 4.3: 사원 + 급여 기준 basis (`ax-org::employees`, `ax-pay::payroll_profiles::basis`)

- **Routes:** `GET /api/employees/[id]`(M, uuid 검사 없음), `POST /api/employees/batch`(M), `POST /api/employees/query`(M, `employeeQuery.parse`). Caddy: `@rust path`에 `/api/employees/*`(3.4의 `@rust_re` matcher와 프록시 삭제).
- **TS 원본:** employees/service.ts 450(읽기 일부는 3.4), payroll-profiles/basis.ts 102, routes 15+28+21 = 616.
- **Rust 대상:** `crates/org/src/employees/{routes.rs,query.rs,batch.rs,ports.rs}`, `crates/pay/{Cargo.toml,src/lib.rs,src/payroll_profiles/{mod.rs,basis.rs},src/adapters.rs}`, `crates/server/src/state.rs`(포트 주입).
- **Consumes:** `get_employee`, `scope_filter`, `current_salary_sql`(3.4), `policy::project_employee`, `lock::sha256_key`, `command::{lookup, store}`, `audit::write_failure`.
- **Produces:**
  ```rust
  pub async fn ax_org::employees::query_employees(pool: &PgPool, actor: &Actor, q: EmployeeQuery, for_export: bool) -> Result<EmployeePage, ApiProblem>; // employees/service.ts:65 (Phase 9)
  pub async fn ax_org::employees::retire(tx: &mut Tx, employee_id: Uuid, retired_on: Date, expected_row_version: i32, at: OffsetDateTime) -> Result<(), ApiProblem>; // 7.9 (retirement/service.ts:307-313)
  pub trait ax_org::ports::PayrollSalaryPort; // 0.7
  pub async fn ax_pay::payroll_profiles::basis::initialize_payroll_salary(tx: &mut Tx, input: InitialSalary) -> Result<(), ApiProblem>; // basis.ts:18
  pub async fn ax_pay::payroll_profiles::basis::resolve_payroll_salary(tx: &mut Tx, employee_id: Uuid, from: Date, to: Date, org_scope: Option<Uuid>) -> Result<SalaryResolution, ApiProblem>; // basis.ts:42 (7.5, 7.7)
  ```
- **잠금/멱등:** `lock::sha256_key("<actorId>:employee.batch:<requestId>")` + `pg_advisory_xact_lock($1::bigint)`(employees/service.ts:225-232), `SET LOCAL lock_timeout = '5s'`(:231), app_users FOR UPDATE(:248). operation `employee.batch`(0.2 표). 행 오류/충돌 결과도 command_results에 `http_status` 422/409로 저장하고 재전송 시 그 상태로 반환(:345-360, :262-268).
- **테스트:** 통합 `employees.test.ts` -> `tests/api/employees.test.ts`. `payroll-profiles.test.ts`의 `initializePayrollSalary`, `resolvePayrollSalary` 직접 호출 -> `crates/pay/tests/basis.rs`. e2e `batch-save.spec.ts`, `employee-detail-edit.spec.ts`, `employee-draft-nav.spec.ts`, `grid-state-overlap.spec.ts`, `auth-and-workspace.spec.ts`, `workspace-system.spec.ts`.
- **보존 동작:** 필드 투영(권한 없는 키 제거, :122, :171), `employee.sensitive_read` 감사(:98, :169-170), `retiredOn`은 값 있을 때만 키(:178), 건수 상한 10001(:100-105). 저장 권한 403 "저장 권한이 없습니다", "급여 수정 권한이 없습니다", "연락처 수정 권한이 없습니다" + DENIED 감사(:201-219). batch route는 파싱 실패 시 `employee.batch FAILED` 감사 후 422(route:12-17), 응답 상태는 saveBatch 결과(200/409/422, 본문 `{ok:false,rowErrors,conflicts}`, :345-347). 행 오류 "퇴직 사원 원장은 변경할 수 없습니다."(:341-345). PG 23505 -> 422 "이미 사용 중인 사번입니다", 55P03/57014 -> 503 RETRY "잠시 후 다시 저장하세요"(:443-446). 급여 SQL 시간대 바인딩(basis.ts:13).
- **Steps:**
  - [ ] A. HTTP 테스트 작성(재전송 409 상태 재현 포함). 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, sha256 lock 벡터 추가, `command-vectors.mjs employees`로 `employee.batch` 해시 대조, `cargo test -p ax-org -p ax-pay` PASS.
  - [ ] D. `@rust path`에 `/api/employees/*`, `@rust_re` matcher와 프록시 삭제, `caddy-order.mjs` PASS.
  - [ ] E. Rust PASS, `tests/api/files.test.ts` 재실행 PASS, `pnpm api:diff employees` 0, upstream `POST /api/employees/query`, e2e 6개 PASS.
  - [ ] F. `feat(rust): employees API를 ax-server로 이관`

### Task 4.4: 인사기록/발령, 인사 변경 (`ax-org::{hr_register, personnel}`)

- **Routes:** `GET/POST /api/hr-register`(M, route가 `hrRegisterQuery.parse`/`hrRegisterCommand.parse`), `GET/POST /api/personnel`(M). Caddy: `/api/hr-register /api/personnel`.
- **TS 원본:** hr-register/service.ts 410, tables 56, personnel/service.ts 399, tables 62, routes 42+42 = 1,011.
- **Rust 대상:** `crates/org/src/hr_register/{mod.rs,routes.rs,service.rs}`, `crates/org/src/personnel/{mod.rs,routes.rs,service.rs}`.
- **Consumes:** `write::reload`, `command::{lookup, store}`, `audit::write_failure`. **Produces:** 없음(hr_appointments, hr_basis는 다른 모듈이 SQL로 읽기만 함).
- **잠금/멱등:** advisory 없음. 인라인(0.2 표). hr-register 감사 action `hr.register.basis.create|hr.register.appointment.apply`(:322-325). personnel 감사 action `personnel.<create|update|approve|discard>`(:325).
- **테스트:** 통합 `hr-register.test.ts`, `personnel.test.ts` -> `tests/api/{hr-register,personnel}.test.ts`. e2e `hr-register.spec.ts`, `personnel.spec.ts`.
- **보존 동작:** hr-register 403 "인사 기준과 발령을 관리할 권한이 없습니다"(:48, :61, `data_scope=ALL` 필요), 409 RETIRED_EMPLOYEE(:203), VERSION_CONFLICT(:209), LINKED_EMPLOYEE(:245), DUPLICATE_CODE(:368), DENIED 감사(:405), 발령 시 employees org/position 갱신(:290). personnel 409 PERSONNEL_CONFLICT(:258), DENIED 감사(:395).
- **Steps:**
  - [ ] A. HTTP 테스트 2개 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `command-vectors.mjs`로 operation별 해시 대조, `cargo test -p ax-org` PASS.
  - [ ] D. `@rust path`에 `/api/hr-register /api/personnel`.
  - [ ] E. Rust PASS, `pnpm api:diff hr-register personnel` 0, upstream 2개, e2e 2개 PASS.
  - [ ] F. `feat(rust): hr-register, personnel API를 ax-server로 이관`

### Task 4.5: 채용, 평가 (`ax-org::{recruiting, performance}`)

- **Routes:** `GET/POST /api/recruiting`(M), `GET/POST /api/performance`(W). Caddy: `/api/recruiting /api/performance`.
- **TS 원본:** recruiting/service.ts 388, tables 65, performance/service.ts 429, tables 53, routes 42+12 = 989.
- **Rust 대상:** `crates/org/src/recruiting/{mod.rs,routes.rs,service.rs}`, `crates/org/src/performance/{mod.rs,routes.rs,service.rs}`.
- **Consumes:** `write::{reload, authorized_write, has, require_grant}`, `command::{run, lookup, store}`, `lock::xact_text`. **Produces:** 없음.
- **잠금/멱등:** `recruiting:<email>`(recruiting/service.ts:267) + 인라인(0.2 표), 감사 action `recruiting.<action>`(:333). performance는 actor lock, operation `performance.{saveCycle|assign|submit|finalize}`(:194).
- **테스트:** 통합 `recruiting.test.ts`, `performance.test.ts` -> `tests/api/{recruiting,performance}.test.ts`. e2e `recruiting.spec.ts`, `performance.spec.ts`, `performance-live.spec.ts`.
- **보존 동작:** 연락처 쓰기 권한은 세션과 현재 역할 모두(recruiting/service.ts:54-55), 409 RECRUITMENT_CONFLICT(:161), DENIED 감사(:384), 채용 확정 시 employees 생성(같은 크레이트). performance 평가 필드 권한(performance/service.ts:36-41), safeParse "평가 기간을 선택하세요."(:71-72), "기간, 평가 기준 또는 점수를 확인하세요."(:191-192), 409 PERFORMANCE_CONFLICT(:243).
- **Steps:**
  - [ ] A. HTTP 테스트 2개 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, lock 벡터 추가, `command-vectors.mjs`로 operation별 해시 대조, `cargo test -p ax-org` PASS.
  - [ ] D. `@rust path`에 `/api/recruiting /api/performance`.
  - [ ] E. Rust PASS, `pnpm api:diff recruiting performance` 0, upstream 2개, e2e 3개 PASS.
  - [ ] F. `feat(rust): recruiting, performance API를 ax-server로 이관`

---

## Phase 5. 근태/휴가/교육/복리후생

근태와 휴가는 `ax-time` 한 크레이트다. 교육은 spec D1에 따라 `ax-approval`, 복리후생은 `ax-pay`에 둔다.

### Task 5.1: 타각, 팀 근태, 근무 달력, 공휴일 + 근태/휴가 기반 (`ax-time`)

- **Routes:** `GET/POST /api/attendance`(W), `GET /api/attendance/team`(W), `GET/POST /api/attendance/calendar`(W), `GET/POST /api/attendance/calendar/national-holidays`(W). Caddy: `/api/attendance /api/attendance/team /api/attendance/calendar /api/attendance/calendar/*`(work, regimes는 Next 유지).
- **TS 원본:** attendance/service.ts 325, schedule.ts 86, regime-plans.ts 99, regime-tables.ts 74, calendar.ts 183, calendar-tables.ts 40, national-holidays.ts 251, leave/settlement.ts 56, leave/calculation.ts 46, routes 11+6+12+15 = 1,204. 규칙: core/attendance.ts 46, core/day-work.ts 219, core/national-holidays.ts 366.
- **Rust 대상:** `crates/time/{Cargo.toml,src/lib.rs}`, `crates/time/src/attendance/{mod.rs,routes.rs,punch.rs,team.rs}`, `crates/time/src/schedule.rs`, `crates/time/src/regime/plans.rs`, `crates/time/src/calendar/{mod.rs,routes.rs,service.rs,national_holidays.rs}`, `crates/time/src/leave/{settlement.rs,calculation.rs}`, `crates/rules/src/{attendance.rs,day_work.rs,national_holidays.rs}`.
- **Consumes:** `write::{reload, authorized_write, require_grant}`, `command::run`, `lock::xact_text`, `time::server_time`.
- **Produces:**
  ```rust
  pub async fn ax_time::schedule::lock_work_calendar(tx: &mut Tx, org_id: Uuid) -> Result<(), ApiProblem>; // schedule.ts:12
  pub async fn ax_time::schedule::load_work_calendar(tx: &mut Tx, org_id: Uuid, from: Date, to: Date) -> Result<Vec<WorkCalendarMark>, ApiProblem>; // schedule.ts:32 (7.6 사용)
  pub async fn ax_time::schedule::read_effective_work_schedule(tx: &mut Tx, employee_id: Uuid, org_id: Uuid, date: Date) -> Result<EffectiveSchedule /* {plan, regime} */, ApiProblem>; // schedule.ts:57
  pub fn ax_time::regime::regime_day_plan(date: Date, day: Option<&RegimePlanDay>) -> Option<Plan>; // regime-plans.ts:18
  pub async fn ax_time::regime::list_regime_plans(tx: &mut Tx, employee_id: Uuid, org_id: Uuid, from: Date, to: Date) -> Result<Vec<RegimePlan>, ApiProblem>; // :36
  pub async fn ax_time::regime::has_regime_settlement(tx: &mut Tx, employee_id: Uuid, from: Date, to: Date) -> Result<bool, ApiProblem>; // :81
  pub async fn ax_time::leave::settlement::get_settlement_leaves(tx: &mut Tx, employee_id: Uuid, org_id: Uuid, from: Date, to: Date) -> Result<Vec<SettlementLeave>, ApiProblem>; // leave/settlement.ts:8
  pub fn ax_time::leave::settlement::reflect_approved_leave(day: WorkDay, approved: &[LeaveSegment]) -> WorkDay; // :33
  pub fn ax_time::leave::calculation::{leave_segments, segment_minutes, overlap}; // calculation.ts:6, :38, :42
  ```
- **잠금/멱등:** actor lock + `work-calendar:<orgId>`(calendar.ts:111, national-holidays.ts:199). operation `attendance.calendar.save`(calendar.ts:28), `attendance.calendar.national`(national-holidays.ts:38). 타각은 command_results가 아니라 `attendance_punches(employee_id, request_id)` unique(db/schema.ts:644)와 `previousId` 체인(attendance/service.ts:199, :219), app_users FOR SHARE + employees FOR UPDATE(:63, :80).
- **테스트:** 통합 `attendance.test.ts`, `work-calendar.test.ts`, `national-holidays.test.ts` -> `tests/api/{attendance,work-calendar,national-holidays}.test.ts`(work-calendar의 work/leave 호출은 5.2까지 Next). 단위 `attendance.test.ts`, `day-work.test.ts`, `national-holidays.test.ts`(벡터 JSON), `leave.test.ts`, `overnight-shift.test.ts` -> `crates/rules/tests/*.rs`, `crates/time/tests/leave_calculation.rs`. e2e `attendance.spec.ts`, `work-calendar.spec.ts`, `profile-nav.spec.ts`.
- **보존 동작:** 타각 409 CONFLICT "타각 상태가 변경되었습니다. 기록을 확인하고 다시 시도하세요."(attendance/service.ts:44-48), 403 "근태를 사용할 권한 또는 사원 연결을 확인하세요."(:40-41), safeParse "오늘 또는 이전 날짜를 선택하세요."(:105-106), "타각 요청을 확인하세요."(:188-189), "페이지를 확인하세요."(:257-258). 달력 409 WORK_CONFLICT "이미 마감한 근태가 있는 월의 달력은 바꿀 수 없습니다."(calendar.ts:112-123), 공휴일 WORK_CONFLICT(national-holidays.ts:212). 서버 시각은 `clock_timestamp()`.
- **Steps:**
  - [ ] A. HTTP 테스트 3개 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `scripts/rule-vectors.mjs attendance day-work national-holidays` 벡터 생성, lock 벡터 추가, `cargo test -p ax-time -p ax-rules` PASS.
  - [ ] D. `@rust path`에 4개 경로.
  - [ ] E. Rust PASS, `pnpm api:diff attendance` 0, upstream `GET /api/attendance`, `GET /api/attendance/team`, `GET /api/attendance/calendar`, `GET /api/attendance/calendar/national-holidays`, e2e 3개 PASS.
  - [ ] F. `feat(rust): attendance, work calendar API를 ax-server로 이관`

### Task 5.2: 일별 근무 + 휴가 신청 (`ax-time::{work, leave}`)

- **Routes:** `GET/POST /api/attendance/work`(W), `GET /api/leave`(M, `leaveQuery.parse`), `POST /api/leave`(M, `leaveCommand.parse`). Caddy: `/api/attendance/work /api/leave`(정확 경로, accrual/promotion은 Next).
- **TS 원본:** attendance/work.ts 750, leave/service.ts 933, leave/accrual-ledger.ts 204, leave/accrual-tables.ts 143, leave/tables.ts 147, routes 9+34 = 2,220.
- **Rust 대상:** `crates/time/src/work/{mod.rs,routes.rs,read.rs,change.rs}`, `crates/time/src/leave/{mod.rs,routes.rs,service.rs,balance.rs,accrual_ledger.rs}`, `crates/kernel/src/time.rs`(`Clock` 추가).
- **Consumes:** 5.1 Produces 전부, `command::{lookup, store}`, `audit::{write, write_failure}`.
- **Produces:**
  ```rust
  pub async fn ax_time::leave::read_balance(tx: &mut Tx, employee_id: Uuid, policy: &LeavePolicy, today: Date) -> Result<LeaveBalance, ApiProblem>; // leave/service.ts:97
  pub async fn ax_time::leave::accrual_ledger::get_statutory_lots(tx: &mut Tx, employee_id: Uuid, policy_code: &str, leave_on: Date, today: Date) -> Result<Vec<StatutoryLot>, ApiProblem>; // accrual-ledger.ts:12
  pub async fn ax_time::leave::accrual_ledger::read_statutory_ledger(tx: &mut Tx, employee_id: Uuid, today: Date) -> Result<Vec<LeaveAccrualLedgerEntry>, ApiProblem>; // :117 (5.4)
  pub async fn ax_time::leave::accrual_ledger::{statutory_transfers_from_legacy, allocated_by_legacy_policy}(tx: &mut Tx, employee_id: Uuid, policy_id: Uuid); // :67, :90
  pub enum ax_kernel::time::Clock { Db, Fixed(OffsetDateTime) } // 테스트 시계 주입
  ```
- **잠금/멱등:** work는 actor 검사 + 대상 employees FOR UPDATE(work.ts:92), `work-calendar:<orgId>`(:717), command_results 없음, 감사 action `attendance.<assign|request|decide|close>`(:743). leave는 인라인(0.2 표) + `work-calendar:<orgId>`(leave/service.ts:503), 감사 action `leave.<action>`(:877).
- **테스트:** 통합 `day-work.test.ts`, `leave.test.ts`, `overnight-shift.test.ts` -> `tests/api/{day-work,leave,overnight-shift}.test.ts`(overnight-shift의 `/api/payroll`은 7.7까지 Next). `leave-carry.test.ts`는 `vi.mock`으로 `serverTime`을 고정(leave-carry.test.ts:27-28)하므로 -> `crates/time/tests/leave_carry.rs`(`Clock::Fixed`), 시계와 무관한 권한/422/멱등 케이스만 `tests/api/leave-carry.test.ts`. e2e `day-work.spec.ts`, `leave.spec.ts`, `overnight-shift.spec.ts`.
- **보존 동작:** work 409 WORK_CONFLICT 14곳(work.ts:458 등, 다른 근무일 교대 정정 422 포함), 근무제 정산 기간 거부(:378-379). leave 409 LEAVE_CONFLICT 16곳(leave/service.ts:482 등), DENIED 감사(:929), `carry`는 관리자 + 전사 범위만(:881).
- **Steps:**
  - [ ] A. HTTP 테스트 4개 작성, `leave_carry.rs` 케이스 목록 확정. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS(HTTP 4개, TS `leave-carry.test.ts`는 기존 통합 실행으로 기준선).
  - [ ] C. 구현, `Clock` 추가, `command-vectors.mjs`로 operation별 해시 대조, `cargo test -p ax-time -p ax-kernel` PASS.
  - [ ] D. `@rust path`에 `/api/attendance/work /api/leave`.
  - [ ] E. Rust PASS, `tests/api/work-calendar.test.ts` 재실행, `pnpm api:diff work leave` 0, upstream `GET /api/attendance/work`, `GET /api/leave`, e2e 3개 + `leave-accrual.spec.ts` PASS.
  - [ ] F. `feat(rust): attendance work, leave API를 ax-server로 이관`

### Task 5.3: 근로시간제 (`ax-time::regime`)

- **Routes:** `GET/POST /api/attendance/regimes`(W, `employeeNo`, `date`), `POST /api/attendance/regimes/settlements`(W). Caddy: `/api/attendance/regimes /api/attendance/regimes/*`, 이후 attendance 항목을 `/api/attendance /api/attendance/*`로 합친다.
- **TS 원본:** attendance/regimes.ts 436, regime-facts.ts 275, routes 17+6 = 734. 규칙: core/work-regimes.ts 788.
- **Rust 대상:** `crates/time/src/regime/{mod.rs,routes.rs,service.rs,facts.rs}`, `crates/rules/src/work_regimes.rs`.
- **Consumes:** `get_settlement_leaves`, `reflect_approved_leave`, `list_regime_plans`(5.1), `write::authorized_write`, `command::run`, `write::has`. **Produces:** 없음(급여는 work_regime_settlements를 SQL로 읽음).
- **잠금/멱등:** actor lock. operation `attendance.regime.assign`(regimes.ts:277), `attendance.regime.close`(:372). 대상 employees FOR UPDATE(:98).
- **테스트:** 통합 `work-regimes.test.ts`, `work-regime-payroll.test.ts` -> `tests/api/{work-regimes,work-regime-payroll}.test.ts`(`regimeDayPlan` 직접 호출은 순수 함수라 `#[test]`). 단위 `work-regimes.test.ts`(벡터 JSON). e2e `work-regimes.spec.ts`.
- **보존 동작:** safeParse "사번과 기준일을 확인하세요."(:229-230), "사원과 근로시간제 배정 입력을 확인하세요."(:273-275), "정산 대상, 버전과 조치 및 급여 검토 근거를 확인하세요."(:367-369). hr_appointments 읽기(:33).
- **Steps:**
  - [ ] A. HTTP 테스트 2개 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `rule-vectors.mjs work-regimes`, `cargo test -p ax-time -p ax-rules` PASS.
  - [ ] D. `@rust path`의 attendance 항목을 `/api/attendance /api/attendance/*`로.
  - [ ] E. Rust PASS, `pnpm api:diff regimes` 0, upstream `GET /api/attendance/regimes`, e2e PASS.
  - [ ] F. `feat(rust): work regime API를 ax-server로 이관`

### Task 5.4: 연차 발생 (`ax-time::leave::accrual`)

- **Routes:** `GET /api/leave/accrual`(W), `POST /api/leave/accrual/review`(W), `POST /api/leave/accrual/apply`(W). Caddy: `/api/leave/accrual /api/leave/accrual/*`.
- **TS 원본:** leave/accrual.ts 468, accrual-evidence.ts 258, routes 5+5+5 = 741. 규칙: core/leave-accrual.ts 422.
- **Rust 대상:** `crates/time/src/leave/accrual/{mod.rs,routes.rs,service.rs,evidence.rs}`, `crates/rules/src/leave_accrual.rs`.
- **Consumes:** `accrual_ledger::*`(5.2), `write::{authorized_write, has}`, `command::run`, `time::server_time`. **Produces:** 없음.
- **잠금/멱등:** actor lock + employees `FOR UPDATE OF employees`(accrual.ts:92). operation `leave.statutory.review`(:299), `leave.statutory.apply`(:386).
- **테스트:** 통합 `leave-accrual.test.ts` -> `tests/api/leave-accrual.test.ts`. `readStatutoryLedger` 직접 호출 -> `crates/time/tests/accrual_ledger.rs`. 단위 `leave-accrual.test.ts` -> `crates/rules/tests/leave_accrual.rs`. e2e `leave-accrual.spec.ts`.
- **보존 동작:** 409 VERSION_CONFLICT(accrual.ts:53), LEAVE_CONFLICT(accrual-evidence.ts:253), safeParse "법정 연차 조회 조건을 확인하세요."(:186-189), "출근 증빙, 연차 대상 및 수동 부여 대사 내역을 확인하세요."(:295-297), "연차 검토 결과와 기준 버전을 확인하세요."(:382-384).
- **Steps:**
  - [ ] A. HTTP 테스트 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-time -p ax-rules` PASS.
  - [ ] D. `@rust path`에 `/api/leave/accrual /api/leave/accrual/*`.
  - [ ] E. Rust PASS, `pnpm api:diff leave-accrual` 0, upstream `GET /api/leave/accrual`, e2e PASS.
  - [ ] F. `feat(rust): leave accrual API를 ax-server로 이관`

### Task 5.5: 연차 사용촉진 (`ax-time::leave::promotion`)

- **Routes:** `GET/POST /api/leave/promotion`(W), `GET /api/leave/promotion/expiry`(W). Caddy: `/api/leave/promotion /api/leave/promotion/*`, 이후 leave 항목을 `/api/leave /api/leave/*`로 합친다.
- **TS 원본:** leave/promotion.ts 708, promotion-tables.ts 120, routes 11+5 = 844. 규칙: core/leave-promotion.ts 151.
- **Rust 대상:** `crates/time/src/leave/promotion/{mod.rs,routes.rs,service.rs}`, `crates/rules/src/leave_promotion.rs`.
- **Consumes:** accrual 테이블 읽기, `write::{authorized_write, has}`, `command::run`, `time::server_time`(`Clock`). **Produces:** 없음.
- **잠금/멱등:** actor lock. operation `leave.promotion.{issueFirst|acknowledge|submitPlan|issueSecond}`(promotion.ts:498).
- **테스트:** `leave-promotion.test.ts`는 시계 mock(leave-promotion.test.ts:35-36) -> `crates/time/tests/leave_promotion.rs`(`Clock::Fixed`), 시계 무관 케이스만 `tests/api/leave-promotion.test.ts`. 단위 `leave-promotion.test.ts` -> `crates/rules/tests/leave_promotion.rs`. 전용 e2e 없음, `leave.spec.ts` 재실행.
- **보존 동작:** 409 VERSION_CONFLICT(:71), LEAVE_PROMOTION_CONFLICT 8곳(:476 등), 상태 코드 FIRST_DUE, FIRST_LATE, AWAIT_PLAN, SECOND_DUE, SECOND_LATE(:75-79), safeParse "사용촉진 조회 조건을 확인하세요."(:243-244), "미사용 연차 조회 기간을 확인하세요."(:357-358), "사용촉진 입력 내용을 확인하세요."(:495-496).
- **Steps:**
  - [ ] A. HTTP 테스트 + Rust 통합 케이스 목록. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-time -p ax-rules` PASS.
  - [ ] D. `@rust path`의 leave 항목을 `/api/leave /api/leave/*`로.
  - [ ] E. Rust PASS, `pnpm api:diff leave-promotion` 0, upstream `GET /api/leave/promotion`, e2e `leave.spec.ts` PASS.
  - [ ] F. `feat(rust): leave promotion API를 ax-server로 이관`

### Task 5.6: 교육 과정, 필수 교육 (`ax-approval::training`)

- **Routes:** `GET /api/training`(W), `POST /api/training/courses`(W), `POST /api/training/offerings`(W), `GET/POST /api/training/requirements`(W), `POST /api/training/completions`(W). Caddy: `/api/training /api/training/*`.
- **TS 원본:** training/service.ts 268, requirements.ts 230, enrollment.ts 82, tables.ts 109, routes 4+6+6+12+6 = 723.
- **Rust 대상:** `crates/approval/src/training/{mod.rs,routes.rs,service.rs,requirements.rs,enrollment.rs}`.
- **Consumes:** `write::{authorized_write, has, require_grant}`, `command::run`, `time::server_time`.
- **Produces:**
  ```rust
  pub async fn ax_approval::training::enrollment::check_training_seat(tx: &mut Tx, course_id: Uuid, employee_id: Uuid, writing: bool) -> Result<TrainingSeat, ApiProblem>; // enrollment.ts:35 (6.2)
  pub fn ax_approval::training::enrollment::reserved_seats_sql() -> &'static str; // :28 (6.2)
  pub async fn ax_approval::training::enrollment::used_seats(tx: &mut Tx, education_course_id: Uuid) -> Result<i64, ApiProblem>; // :11
  ```
- **잠금/멱등:** actor lock. operation `training.course.save`(service.ts:144), `training.offering.save`(:194), `training.requirement.assign`(requirements.ts:125), `training.target.complete`(:189).
- **테스트:** 통합 `training.test.ts`(교육 신청/결재 경로는 Phase 6까지 Next), `required-training.test.ts` -> `tests/api/{training,required-training}.test.ts`. e2e `training.spec.ts`, `required-training.spec.ts`.
- **보존 동작:** safeParse "교육 과정 코드와 이름을 확인하세요."(service.ts:141-142), "모집 기간, 교육 일정, 정원을 확인하세요."(:190-192), "교육 기준과 페이지를 확인하세요."(requirements.ts:40-41), "과정, 대상 조직과 이수 기한을 확인하세요."(:121-123), "이수일과 수료 근거를 확인하세요."(:186-187). 과정 저장 시 education_courses도 갱신(같은 크레이트).
- **Steps:**
  - [ ] A. HTTP 테스트 2개 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-approval` PASS.
  - [ ] D. `@rust path`에 `/api/training /api/training/*`.
  - [ ] E. Rust PASS, `pnpm api:diff training` 0, upstream `GET /api/training`, `GET /api/training/requirements`, e2e 2개 PASS.
  - [ ] F. `feat(rust): training API를 ax-server로 이관`

### Task 5.7: 복리후생 (`ax-pay::benefits`)

- **Routes:** `GET /api/benefits`(W, `historyPage`, `inboxPage`), `POST /api/benefits`(W), `POST /api/benefits/policies`(W), `POST /api/benefits/[id]/decision`(D), `POST /api/benefits/[id]/withdraw`(D). Caddy: `/api/benefits /api/benefits/*`.
- **TS 원본:** benefits/service.ts 730, tables.ts 141, routes 17+6+4+4 = 902.
- **Rust 대상:** `crates/pay/src/benefits/{mod.rs,routes.rs,service.rs,command.rs}`.
- **Consumes:** `write::reload`(FOR SHARE, benefits/service.ts:59), `lock::xact_text`, `time::server_time`, `audit::write`. **Produces:** 없음(급여는 benefit_requests를 SQL로 읽음).
- **잠금/멱등:** `benefits.budget/<employeeId>/<policyId>/<period>`(:513). command_results가 아니라 `benefit_commands`(request_id unique): 서명 sha256 `[targetId, command]`, action/actor/서명 불일치 409 CONFLICT "이미 사용한 요청 번호입니다."(:311-345). action `benefits.policy.save`(:396), `benefits.request.submit`(:496), `benefits.request.decide`(:621), `benefits.request.withdraw`(:706).
- **테스트:** 통합 `benefits.test.ts` -> `tests/api/benefits.test.ts`(`/api/payroll`은 7.7까지 Next). 단위 `benefits.test.ts`(계약 검증) -> `crates/pay/tests/benefit_commands.rs`(serde 검증). e2e `benefits.spec.ts`, `payroll-live.spec.ts`(benefits 부분).
- **보존 동작:** safeParse 422 "지원항목, 한도, 유효기간을 확인하세요."(:364-366), "지원항목, 신청 금액, 신청 사유를 확인하세요."(:476-478), "승인 금액 또는 반려 사유를 확인하세요."(:557-559), "회수할 신청 정보를 확인하세요."(:687-688). D 래퍼 uuid 404.
- **Steps:**
  - [ ] A. HTTP 테스트 작성. 0.6 멱등 사례 6종을 `benefit_commands` 서명 기준으로 넣는다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, lock 벡터와 서명 벡터 추가, `cargo test -p ax-pay` PASS.
  - [ ] D. `@rust path`에 `/api/benefits /api/benefits/*`.
  - [ ] E. Rust PASS, `pnpm api:diff benefits` 0, upstream `GET /api/benefits`, e2e 2개 PASS.
  - [ ] F. `feat(rust): benefits API를 ax-server로 이관`

---

## Phase 6. 결재

### Task 6.1: 결재선 정책 + 결재 생성 (`ax-approval::{policies, approvals::create}`)

- **Routes:** `GET/POST /api/approval-policies`(W), `POST /api/approval-policies/preview`(W). Caddy: `/api/approval-policies /api/approval-policies/*`.
- **TS 원본:** approvals/policies.ts 285, approvals/service.ts:173-201(createApproval 약 30), routes 9+5 = 329.
- **Rust 대상:** `crates/approval/src/policies/{mod.rs,routes.rs,service.rs,resolve.rs}`, `crates/approval/src/approvals/create.rs`.
- **Consumes:** `write::{authorized_write, account, require_grant}`, `command::run`, `ax_auth::policy::for_role`.
- **Produces:**
  ```rust
  pub async fn ax_approval::policies::resolve_policy(tx: &mut Tx, current: &Actor, kind: PolicyKind) -> Result<ResolvedPolicy /* {line: Vec<Assignee>, identity, policy_version_id: Uuid} */, ApiProblem>; // policies.ts:142 (6.2, 8.1)
  pub async fn ax_approval::approvals::create_approval(tx: &mut Tx, header: NewApprovalHeader /* kind,title,owner_id,employee_id,org_id,organization,applicant */, line: Vec<Assignee>, policy_version_id: Option<Uuid>) -> Result<ApprovalResult, ApiProblem>; // service.ts:173 (6.2, 8.1)
  ```
- **잠금/멱등:** actor lock. operation `policy.publish`(policies.ts:220-222). 정책 head `FOR SHARE`(:149-153), app_users FOR SHARE(:101).
- **테스트:** `approvals.test.ts`의 정책 케이스와 `purchasing.test.ts`의 `previewPolicy` 케이스 -> `tests/api/approval-policies.test.ts`. e2e `purchase-draft-nav.spec.ts`(`/approval-policies` 화면).
- **보존 동작:** 422 "적용된 결재선이 없습니다. 관리자에게 문의하세요."(policies.ts:154-155), 정책 재검증 VERSION_CONFLICT(공용 conflict "처리 상태가 바뀌었습니다. 다시 조회하세요."). 결재 생성 시 첫 단계 PENDING, 나머지 WAITING(service.ts:194-199), 접수번호 `documentNumber("approvalReceipt")`(:162).
- **Steps:**
  - [ ] A. HTTP 테스트 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-approval` PASS.
  - [ ] D. `@rust path`에 `/api/approval-policies /api/approval-policies/*`.
  - [ ] E. Rust PASS, `pnpm api:diff approval-policies` 0, upstream `GET /api/approval-policies`, e2e PASS.
  - [ ] F. `feat(rust): approval policy API를 ax-server로 이관`

### Task 6.2: 교육 신청, 내 신청 (`ax-approval::education`)

- **Routes:** `GET /api/requests`(M), `POST /api/requests`(M), `GET /api/requests/[id]`(M, uuid 아니면 서비스가 404 "신청서를 찾을 수 없습니다", education-requests/service.ts:190-191), `GET /api/requests/[id]/review`(D), `POST /api/requests/[id]/submit`(D). Caddy: `/api/requests /api/requests/*`.
- **TS 원본:** education-requests/service.ts 370(latest_draft는 3.3), approval.ts 165, routes 34+17+3+3 = 592.
- **Rust 대상:** `crates/approval/src/education/{routes.rs,service.rs,submit.rs,snapshot.rs}`.
- **Consumes:** `resolve_policy`, `create_approval`(6.1), `check_training_seat`, `reserved_seats_sql`(5.6), `latest_draft`(3.3), `write::reload`, `command::{run, lookup, store}`.
- **Produces:**
  ```rust
  pub async fn ax_approval::education::education_snapshot(tx: &mut Tx, approval_id: Uuid) -> Result<EducationSnapshot, ApiProblem>; // approval.ts:153 (6.3)
  pub async fn ax_approval::education::assert_open_draft(tx: &mut Tx, draft_id: Uuid) -> Result<(), ApiProblem>; // approval.ts:29
  ```
- **잠금/멱등:** 초안 저장은 인라인(0.2 표, operation `education.draft.save`). 상신은 actor lock + operation `education.submit`(approval.ts:119), payload `{id, input}`(:129).
- **테스트:** 통합 `education-drafts.test.ts` -> `tests/api/education-drafts.test.ts`, `training.test.ts` 재실행. e2e `my-requests.spec.ts`, `request-form.spec.ts`, `home.spec.ts`, `employee-draft-nav.spec.ts`.
- **보존 동작:** 409 ALREADY_SUBMITTED "이미 접수된 신청입니다." + `approvalId`(approval.ts:34-39), 재사용 경로도 `approvalId` 전달(service.ts:330, :362-368), 409 VERSION_CONFLICT(:240), 403 "내 신청함 접근 권한이 없습니다"/"내 신청함 접근 권한이 변경되었습니다"(:46, :58), DENIED 감사(:358).
- **Steps:**
  - [ ] A. HTTP 테스트 작성(`approvalId` 키 유무 포함). 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `command-vectors.mjs`로 operation별 해시 대조, `cargo test -p ax-approval` PASS.
  - [ ] D. `@rust path`에 `/api/requests /api/requests/*`.
  - [ ] E. Rust PASS, `pnpm api:diff requests` 0, upstream `GET /api/requests`, e2e 4개 PASS.
  - [ ] F. `feat(rust): education request API를 ax-server로 이관`

### Task 6.3: 결재함, 결정, 상세 + 구매 스냅샷 선행 이식 (`ax-approval::approvals`)

- **Routes:** `GET /api/approvals`(M, `box` 기본 pending, `page` 1-1000000), `GET /api/approvals/[id]`(D), `POST /api/approvals/[id]/decision`(D), `POST /api/approvals/[id]/withdraw`(D). Caddy: `/api/approvals /api/approvals/*`.
- **TS 원본:** approvals/service.ts 435 중 readApproval/transitionApproval(:320-435 약 115, 커널은 Phase 2, list는 3.3), detail.ts 33, purchasing/service.ts:247-296(purchaseSnapshot 약 50), routes 26+3+5+5 = 237.
- **Rust 대상:** `crates/approval/src/approvals/{routes.rs,read.rs,transition.rs,detail.rs}`, `crates/approval/src/ports.rs`(`PurchaseSnapshot`, `ApprovalSnapshotPort` 정의). Create `crates/purchasing/{Cargo.toml,src/lib.rs,src/snapshot.rs,src/number.rs}`(workspace members 추가, ax-purchasing은 ax-approval에 의존). Modify `crates/server/src/state.rs`(어댑터 주입, 0.7).
- **Consumes:** `list`(3.3), `education_snapshot`(6.2), `write::{authorized_write, require_grant}`, `command::run`.
- **Produces:**
  ```rust
  pub struct ax_approval::ports::PurchaseSnapshot; pub trait ax_approval::ports::ApprovalSnapshotPort; // 0.7, ax-approval 소유
  pub async fn ax_purchasing::snapshot::purchase_snapshot(tx: &mut Tx, approval_id: Uuid) -> Result<ax_approval::ports::PurchaseSnapshot, ApiProblem>; // purchasing/service.ts:248 (8.1이 같은 함수를 계속 사용)
  pub struct ax_purchasing::snapshot::PurchaseSnapshotAdapter; // impl ApprovalSnapshotPort, ax-server가 주입
  pub fn ax_purchasing::number::po_number(n: i64) -> String; // purchasing/service.ts:247 poNumber, ax_kernel::rules::document_number(DocumentKind::PurchaseOrder, n) 래퍼. 스냅샷의 orders[].number가 쓰므로 8.1에서 6.3으로 앞당김
  ```
- **잠금/멱등:** actor lock + 결재 헤더 FOR UPDATE(service.ts:294). operation `approval.decision|approval.withdraw`(:365), payload `{id, input}`(:374).
- **테스트:** `approvals.test.ts` 나머지 -> `tests/api/approvals.test.ts`. `createApproval` 직접 호출(kind `fixture`, approvals.test.ts:308-341)은 SQL 시드로 바꾼다. 단계 실패 주입(ALTER TABLE 제약, :343-360)은 HTTP 500 INTERNAL로 검증. `purchasing.test.ts`, `training.test.ts` 재실행. e2e `education-approvals.spec.ts`, `purchasing.spec.ts`, `flow-draft-nav.spec.ts`.
- **보존 동작:** 상세는 `repeatable read, read only` 트랜잭션 한 스냅샷(detail.ts:14-31), 알 수 없는 kind는 404. `rowVersion` 불일치 409 VERSION_CONFLICT "처리 상태가 바뀌었습니다. 다시 조회하세요."(service.ts:56-57, :382), 동시 승인/반려 시 한 건만 확정. `boxSchema.parse`, 페이지 `z.coerce` 실패는 Zod 422 details.
- **Steps:**
  - [ ] A. HTTP 테스트 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, 포트 주입, `po_number` 벡터(`PO-00000001` 형식, TS `documentNumber("purchaseOrder")`와 같은 값) `#[test]`, `command-vectors.mjs`로 `approval.decision|approval.withdraw` 해시 대조, `cargo test -p ax-approval -p ax-purchasing` PASS.
  - [ ] D. `@rust path`에 `/api/approvals /api/approvals/*`.
  - [ ] E. Rust PASS, `pnpm api:diff approvals` 0(교육, 구매 상세 둘 다), upstream `GET /api/approvals`, e2e 3개 PASS.
  - [ ] F. `feat(rust): approvals API를 ax-server로 이관`

---

## Phase 7. 회계와 급여

### Task 7.1: 회계 전기 커널 + 계정/전표/보고서/기간 (`ax-finance`)

- **Routes:** `GET /api/finance`(W), `POST /api/finance/accounts`(W), `POST /api/finance/journals`(W), `POST /api/finance/post`(W), `GET /api/finance/reports`(W), `GET/POST /api/finance/periods`(W, POST=review), `POST /api/finance/periods/close`(W). Caddy 정확 경로 7개: `/api/finance /api/finance/accounts /api/finance/journals /api/finance/post /api/finance/reports /api/finance/periods /api/finance/periods/close`.
- **TS 원본:** finance/service.ts 701, posting-period.ts 32, statements.ts 60, periods.ts 274, tables.ts 255, routes 9+6+6+6+6+13+6 = 1,374.
- **Rust 대상:** `crates/finance/{Cargo.toml,src/lib.rs}`, `crates/finance/src/{posting.rs,accounts.rs,journal.rs,statements.rs,authorize.rs}`, `crates/finance/src/periods/{mod.rs,routes.rs,service.rs}`, `crates/finance/src/routes.rs`.
- **Consumes:** `write::{authorized_write, require_grant}`, `command::run`, `lock::xact_text`, `rules::document_number`.
- **Produces:**
  ```rust
  pub fn ax_finance::authorize(actor: &Actor, current: &Actor) -> Result<(), ApiProblem>; // service.ts:61
  pub fn ax_finance::journal::journal_number(sequence: i64) -> String; // :70
  pub async fn ax_finance::posting::lock_finance_month(tx: &mut Tx, month: &str) -> Result<(), ApiProblem>; // posting-period.ts:6
  pub async fn ax_finance::posting::assert_posting_open(tx: &mut Tx, posting_dates: &[Date]) -> Result<(), ApiProblem>; // :12, 409 PERIOD_CLOSED
  pub async fn ax_finance::posting::post_finance_source(tx: &mut Tx, actor: &Actor, source: FinanceSource /* SalesInvoice{party_id,party_name,reference} | AssetAcquisition|AssetDepreciation{debit_account_id,credit_account_id} + id,posting_date,description,amount */) -> Result<FinanceJournal, ApiProblem>; // :300
  pub async fn ax_finance::posting::create_posted_journal(tx: &mut Tx, details: PostingDetails /* id, posting_date, description */, lines: &[FinanceLine]) -> Result<PostedJournal, ApiProblem>; // :397
  pub fn ax_finance::posting::payroll_posting_amounts(gross: &Money, deduction: &Money, net: &Money, lines: Option<&[PayrollPostingLine]>) -> Result<PayrollPostingAmounts, ApiProblem>; // :452
  pub async fn ax_finance::posting::post_payroll_accrual(tx: &mut Tx, actor: &Actor, source: PayrollAccrual /* PostingDetails + gross, deduction, net, lines */) -> Result<FinanceJournal, ApiProblem>; // :483
  pub static ax_finance::posting::PAYROLL_ACCOUNT_TYPES: phf::Map<PayrollJournalRole, &[&str]>; // :446
  pub async fn ax_finance::accounts::finance_source_accounts(tx: &mut Tx) -> Result<Vec<FinanceAccount>, ApiProblem>; // :272
  pub async fn ax_finance::accounts::assert_inventory_accounts_unrestricted(tx: &mut Tx, ids: &[Uuid], managing_account: bool) -> Result<(), ApiProblem>; // :217
  ```
- **잠금/멱등:** actor lock + `finance.period:<month>`(posting-period.ts:8, periods.ts:191, :233). operation `finance.account.save`(service.ts:121), `finance.journal.save`(:545), `finance.journal.post`(:582), `finance.period.review`(periods.ts:180), `finance.period.close`(:222). 계정 FOR UPDATE(service.ts:144).
- **테스트:** 통합 `finance.test.ts`, `finance-periods.test.ts` -> `tests/api/{finance,finance-periods}.test.ts`. `finance-periods.test.ts`의 `assertFinancePostingOpen`, `createPostedJournal`, `postFinanceSource`, `postPayrollAccrual` 직접 호출과 `finance.test.ts`의 `postFinanceSource` -> `crates/finance/tests/posting.rs`. 단위 `finance-statements.test.ts` -> `crates/finance/tests/statements.rs`. e2e `finance.spec.ts`, `finance-periods.spec.ts`.
- **보존 동작:** 409 PERIOD_CLOSED "마감된 회계기간에는 전표를 저장하거나 전기할 수 없습니다."(posting-period.ts:24-29), DUPLICATE_ACCOUNT_CODE(service.ts:179), ALREADY_POSTED(:198), DRAFTS_REMAIN(periods.ts:97), PERIOD_UNBALANCED(:106), REVIEW_REQUIRED(:242), REVIEW_STALE(:257), 공용 VERSION_CONFLICT, 403 SEPARATION_REQUIRED(:247-250). 금액은 문자열 decimal. Zod `.parse` 422 details.
- **Steps:**
  - [ ] A. HTTP 테스트 2개 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, lock 벡터 `finance.period:`, Rust 통합 테스트, `cargo test -p ax-finance` PASS.
  - [ ] D. `@rust path`에 정확 경로 7개.
  - [ ] E. Rust PASS, `pnpm api:diff finance` 0, upstream `GET /api/finance`, `GET /api/finance/reports`, `GET /api/finance/periods`, e2e 2개 + `asset-disposal.spec.ts` PASS.
  - [ ] F. `feat(rust): finance posting kernel과 기본 API를 ax-server로 이관`

### Task 7.2: 정산, 대변(크레딧), 은행, 재고 회계 (`ax-finance`)

- **Routes:** `GET/POST /api/finance/bank`(W), `GET/POST /api/finance/bank/match`(W), `GET/POST /api/finance/credits`(W), `POST /api/finance/credits/allocate`(W), `POST /api/finance/credits/refund`(W), `GET /api/finance/open-items`(W), `GET /api/finance/receipts`(W), `POST /api/finance/purchase-invoices`(W), `GET/POST /api/finance/settlements`(W). Caddy: 정확 경로 9개 추가 후 finance 항목을 `/api/finance /api/finance/*`로 합친다.
- **TS 원본:** finance/settlements.ts 474, credits.ts 545, bank.ts 335, inventory.ts 317, routes 15+15+9+5+5+9+9+6+12 = 1,756.
- **Rust 대상:** `crates/finance/src/{settlements.rs,credits.rs,bank.rs,inventory.rs,open_items.rs}`, 각 `routes` 함수는 `crates/finance/src/routes.rs`에 merge.
- **Consumes:** 7.1 Produces, `write::authorized_write`, `command::run`, `lock::xact_text`.
- **Produces:**
  ```rust
  pub async fn ax_finance::inventory::lock_inventory(tx: &mut Tx, org_id: Uuid) -> Result<(), ApiProblem>; // manufacturing/service.ts:331에서 이동, 키 inventory:<orgId>
  pub async fn ax_finance::inventory::validate_inventory_accounts(tx: &mut Tx, mapping: &InventoryAccountMapping, lock: RowLock /* Share|Update */) -> Result<(), ApiProblem>; // inventory.ts:54
  pub async fn ax_finance::inventory::inventory_ledger_balance(tx: &mut Tx, account_id: Uuid, cutoff: Date) -> Result<Money, ApiProblem>; // :107
  pub async fn ax_finance::inventory::verify_inventory_opening(tx: &mut Tx, input: InventoryOpening) -> Result<(), ApiProblem>; // :128
  pub async fn ax_finance::inventory::post_inventory_accounting(tx: &mut Tx, actor: &Actor, source: InventoryAccountingSource /* kind: PurchaseReceipt|Receipt|Issue|Sale|SaleReturn|PurchaseReturn|Scrap|NoGl ... */) -> Result<Option<PostedJournal>, ApiProblem>; // :191
  pub fn ax_finance::inventory::inventory_invoice_lines(input: InvoiceLineInput) -> Vec<FinanceLine>; // :286
  pub async fn ax_finance::open_items::insert(tx: &mut Tx, item: NewOpenItem) -> Result<Uuid, ApiProblem>; // purchasing/returns.ts의 finance_open_items 직접 insert 대체 (8.3)
  ```
- **잠금/멱등:** actor lock, `finance.period:<month>`(assert_posting_open 경유, credits.ts:315/:444/:501, settlements.ts:221, inventory.ts:140/:203), `inventory:<orgId>`(settlements.ts:196). operation `finance.bank.register`(bank.ts:179), `finance.bank.match`(:273), `finance.credit.issue`(credits.ts:273), `finance.credit.allocate`(:398), `finance.credit.refund`(:483), `finance.purchase.invoice`(settlements.ts:172), `finance.settle`(:395).
- **테스트:** 통합 `finance-bank.test.ts`, `finance-inventory.test.ts`, `sales-credit.test.ts` -> `tests/api/{finance-bank,finance-inventory,sales-credit}.test.ts`. `inventoryLedgerBalance`, `postInventoryAccounting`, `verifyInventoryOpening` 직접 호출 -> `crates/finance/tests/inventory.rs`. `sales-credit.test.ts`의 `postFinanceSource` 직접 호출 -> `crates/finance/tests/credits.rs`, HTTP 쪽은 `/api/sales` invoice 명령(8.4까지 Next)으로 같은 상태를 만든다. e2e `finance-bank.spec.ts`, `sales-returns-credits.spec.ts`.
- **보존 동작:** 404 NOT_FOUND, 409 ALREADY_MATCHED(bank.ts:43-47), DUPLICATE_BANK_REFERENCE(:203), ALREADY_BILLED(settlements.ts:208), ALREADY_RETURNED(:245), 공용 VERSION_CONFLICT. credits는 sales_returns를 SQL로 읽는다(credits.ts:20-21).
- **Steps:**
  - [ ] A. HTTP 테스트 3개 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, lock 벡터 `inventory:`, Rust 통합 테스트 2개, `cargo test -p ax-finance` PASS.
  - [ ] D. `@rust path`의 finance 항목을 `/api/finance /api/finance/*`로.
  - [ ] E. Rust PASS, `pnpm api:diff finance-settlements` 0, upstream `GET /api/finance/bank`, `GET /api/finance/credits`, `GET /api/finance/open-items`, `GET /api/finance/settlements`, e2e 2개 PASS.
  - [ ] F. `feat(rust): finance settlement, credit, bank API를 ax-server로 이관`

### Task 7.3: 고정자산 (`ax-finance::assets`)

- **Routes:** `GET/POST /api/assets`(W). Caddy: `/api/assets`.
- **TS 원본:** assets/service.ts 451, tables.ts 92, route 8 = 551. 규칙: core/assets.ts 13.
- **Rust 대상:** `crates/finance/src/assets/{mod.rs,routes.rs,service.rs}`, `crates/rules/src/assets.rs`.
- **Consumes:** `post_finance_source`, `create_posted_journal`, `journal_number`, `assert_inventory_accounts_unrestricted`, `finance_source_accounts`, `assert_posting_open`(7.1), `command::run`. **Produces:** 없음(설비 보전은 fixed_assets를 SQL로 읽음).
- **잠금/멱등:** actor lock, `finance.period:<month>`(assets/service.ts:285, :365). operation `assets.{class|acquire|depreciate|dispose}`(:138).
- **테스트:** 통합 `assets.test.ts`, `asset-disposal.test.ts` -> `tests/api/{assets,asset-disposal}.test.ts`. 단위 `assets.test.ts` -> `crates/rules/tests/assets.rs`. e2e `assets.spec.ts`, `asset-disposal.spec.ts`.
- **보존 동작:** 409 DUPLICATE(:180), ASSET_DISPOSED(:258), VERSION_CONFLICT(:325). 상각일 계산 `depreciationThrough`, `depreciationDate`.
- **Steps:**
  - [ ] A. HTTP 테스트 2개. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-finance -p ax-rules` PASS.
  - [ ] D. `@rust path`에 `/api/assets`.
  - [ ] E. Rust PASS, `pnpm api:diff assets` 0, upstream `GET /api/assets`, e2e 2개 PASS.
  - [ ] F. `feat(rust): assets API를 ax-server로 이관`

### Task 7.4: 재고평가 (`ax-finance::valuation`)

- **Routes:** `GET /api/manufacturing/valuation`(W, `orgId` uuid|null, `page` 1-10000), `POST /api/manufacturing/valuation`(W). Caddy: `/api/manufacturing/valuation` 정확 경로(나머지 manufacturing은 Phase 8까지 Next).
- **TS 원본:** manufacturing/valuation.ts 451, valuation-post.ts 268, valuation-tables.ts 113, route 22 = 854.
- **Rust 대상:** `crates/finance/src/valuation/{mod.rs,routes.rs,service.rs,post.rs}`.
- **Consumes:** `lock_inventory`, `validate_inventory_accounts`, `inventory_ledger_balance`, `verify_inventory_opening`, `post_inventory_accounting`(7.2), `authorize`, `journal_number`, `assert_posting_open`(7.1).
- **Produces:**
  ```rust
  pub async fn ax_finance::valuation::valuation_settings(tx: &mut Tx, org_id: Uuid) -> Result<Option<ValuationSettings>, ApiProblem>; // valuation-post.ts:33 (8.2, 8.3, 8.4, 8.6)
  pub async fn ax_finance::valuation::post_inventory_valuation(tx: &mut Tx, actor: &Actor, org_id: Uuid, entry: StockEntryRef /* id, kind, created_at */, legs: &[ValuationLeg],
      receipt: Option<&ReceiptValuation>, return_costs: Option<&BTreeMap<Uuid, Money>>, loss_account_id: Option<Uuid>) -> Result<(), ApiProblem>; // :42 (8.2)
  pub type ax_finance::valuation::InventoryNumber; // :19
  ```
- **잠금/멱등:** actor lock, `inventory:<orgId>`(valuation.ts:320), `finance.period`(:393, valuation-post.ts:62). operation `manufacturing.valuation.open`(valuation.ts:312). 전환 기간에 TS 생산 서비스(Phase 8 전)도 같은 테이블에 `inventory:<orgId>` 잠금으로 쓰므로 키 벡터 일치가 필수.
- **테스트:** 통합 `inventory-valuation.test.ts` -> `tests/api/inventory-valuation.test.ts`(생산, 영업, 외주 경로는 Phase 8까지 Next). `createPostedJournal` 직접 호출 -> `crates/finance/tests/valuation.rs`. e2e `inventory-valuation.spec.ts`.
- **보존 동작:** 409 INVENTORY_VALUATION_CONFLICT "이미 재고평가를 개시했습니다."(valuation.ts:321-332), valuation-post 8곳(:71 등), 400 INVALID_INVENTORY_VALUATION(valuation-post.ts:23-24). 이동평균 계산과 `decimal.js` 반올림을 `rust_decimal`로 같은 자리수.
- **Steps:**
  - [ ] A. HTTP 테스트 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-finance` PASS.
  - [ ] D. `@rust path`에 `/api/manufacturing/valuation` 정확 경로만 추가. `caddy-order.mjs` PASS, `GET /api/manufacturing`은 `next`로 단언.
  - [ ] E. Rust PASS, `pnpm api:diff valuation` 0, upstream `GET /api/manufacturing/valuation`(그리고 `GET /api/manufacturing`은 next), e2e PASS.
  - [ ] F. `feat(rust): inventory valuation API를 ax-server로 이관`

### Task 7.5: 급여 기준(기본급), 세무 기준 (`ax-pay::{payroll_profiles, tax_profiles}`)

- **Routes:** `GET/POST /api/payroll-profiles`(M), `GET/POST /api/payroll/tax-profiles`(W). Caddy: `/api/payroll-profiles /api/payroll/tax-profiles`.
- **TS 원본:** payroll-profiles/service.ts 439, tables 70, payroll-tax-profiles/service.ts 320, tables 66, payroll/access.ts 27, payroll/calculation.ts:10(wholeWonSalary), routes 42+11 = 975.
- **Rust 대상:** `crates/pay/src/payroll_profiles/{routes.rs,service.rs}`, `crates/pay/src/tax_profiles/{mod.rs,routes.rs,service.rs}`, `crates/pay/src/payroll/access.rs`.
- **Consumes:** `basis::*`(4.3), `write::{reload, authorized_write}`, `command::{run, lookup, store}`, `audit::write`.
- **Produces:**
  ```rust
  pub fn ax_pay::payroll::access::require_manager(actor: &Actor, current: &Actor, write: bool) -> Result<(), ApiProblem>; // access.ts:13 (7.6-7.9)
  pub async fn ax_pay::tax_profiles::tax_profile_at(tx: &mut Tx, employee_id: Uuid, date: Date) -> Result<Option<TaxProfile>, ApiProblem>; // payroll-tax-profiles/service.ts:55 (7.7)
  pub fn ax_pay::tax_profiles::tax_profile_summary(row: &TaxProfile) -> TaxProfileSummary; // :48
  pub const ax_pay::tax_profiles::TAX_PROFILE_SCOPE_ISSUE: &str; // :40
  ```
- **잠금/멱등:** payroll-profiles 인라인(0.2 표), 감사 action `payroll.profile.{schedule|cancel}`(:271). tax-profiles는 actor lock, operation `payroll.taxProfile.{schedule|cancel}`(:211), 대상 employees FOR UPDATE(:124).
- **테스트:** 통합 `payroll-profiles.test.ts`(basis 직접 호출은 4.3에서 처리), `payroll-tax-profiles.test.ts` -> `tests/api/{payroll-profiles,payroll-tax-profiles}.test.ts`, 공용 `payroll-fixtures.ts` -> `tests/api/fixtures/payroll.ts`. 단위 `payroll-profiles.test.ts` -> `crates/pay/tests/payroll_profiles.rs`. e2e `pay-profiles.spec.ts`.
- **보존 동작:** 급여 필드 권한은 세션과 현재 역할 모두(payroll-profiles/service.ts:66-71, access.ts:19-23), 403 FORBIDDEN(access.ts:10-11). 409 PAYROLL_PROFILE_CONFLICT "기본급 이력이 변경되었습니다. 다시 조회하세요."(:381), 422 "입사일과 마지막 재직일 사이의 효력일을 입력하세요."(:333), DENIED 감사(:435). tax-profiles safeParse "사원과 기준일을 확인하세요."(:133-134), 409 PAYROLL_TAX_PROFILE_CONFLICT(:269).
- **Steps:**
  - [ ] A. HTTP 테스트 2개 + fixtures. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `command-vectors.mjs`로 operation별 해시 대조, `cargo test -p ax-pay` PASS.
  - [ ] D. `@rust path`에 `/api/payroll-profiles /api/payroll/tax-profiles`.
  - [ ] E. Rust PASS, `pnpm api:diff payroll-profiles` 0, upstream 2개, e2e PASS.
  - [ ] F. `feat(rust): payroll profile, tax profile API를 ax-server로 이관`

### Task 7.6: 지급일정, 간이세액, 사회보험 예상 (`ax-pay::payroll`)

- **Routes:** `GET/POST /api/payroll/schedules`(W), `POST /api/payroll/withholding`(W), `POST /api/payroll/insurance-estimate`(W, route 안에서 트랜잭션 + 계산). Caddy: `/api/payroll/schedules /api/payroll/withholding /api/payroll/insurance-estimate`.
- **TS 원본:** payroll/pay-schedule.ts 235, pay-schedule-tables.ts 42, withholding.ts 114(+ withholding-table.json 62.9K), routes 11+6+27 = 435. 규칙: core/payroll-tax.ts 106, core/social-insurance.ts 138.
- **Rust 대상:** `crates/pay/src/payroll/{pay_schedule.rs,withholding.rs,insurance_estimate.rs,routes.rs}`, `crates/pay/data/withholding-table.json`(include_bytes), `crates/rules/src/{payroll_tax.rs,social_insurance.rs}`.
- **Consumes:** `require_manager`(7.5), `load_work_calendar`(5.1), `write::{reload, authorized_write}`, `command::run`.
- **Produces:**
  ```rust
  pub async fn ax_pay::payroll::pay_schedule::read_pay_date_suggestion(tx: &mut Tx, org_id: Uuid, month: &str) -> Result<PayDateSuggestion, ApiProblem>; // pay-schedule.ts:29 (7.7)
  pub fn ax_pay::payroll::withholding::quote_withholding(pay_date: Date, input: &WithholdingInputs) -> Result<WithholdingQuote, ApiProblem>; // withholding.ts:47 (7.7)
  ```
- **잠금/멱등:** actor lock. operation `payroll.schedule.{create|cancel}`(pay-schedule.ts:160). 조직 행 FOR NO KEY UPDATE(:178). withholding, insurance-estimate는 읽기(approvalActor 비쓰기).
- **테스트:** 통합 `pay-schedules.test.ts` -> `tests/api/pay-schedules.test.ts`. 단위 `payroll-withholding.test.ts`, `payroll-tax.test.ts`, `social-insurance.test.ts`(벡터 JSON) -> `crates/rules/tests/*.rs`, `crates/pay/tests/withholding.rs`. e2e `pay-schedules.spec.ts`, `payroll-insurance.spec.ts`.
- **보존 동작:** safeParse "조직과 조회 귀속월을 확인하세요."(pay-schedule.ts:93-94), "지급 기준의 조직, 적용 월과 지급일을 확인하세요."(:156-158), 409 VERSION_CONFLICT(:196), "지급일, 과세 월급, 공제대상가족과 자녀 수를 확인하세요."(withholding.ts:107-109), 422 WITHHOLDING_PERIOD(:55). 사회보험 422 "사회보험 귀속월과 보험별 산정 기준액을 확인하세요.", 422 INSURANCE_ESTIMATE_PERIOD "사회보험 예상액은 2025년과 2026년 귀속월을 지원합니다."(route insurance-estimate:16-25).
- **Steps:**
  - [ ] A. HTTP 테스트 작성(insurance-estimate, withholding 케이스 추가). 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `rule-vectors.mjs social-insurance payroll-tax`, `cargo test -p ax-pay -p ax-rules` PASS.
  - [ ] D. `@rust path`에 3개 경로.
  - [ ] E. Rust PASS, `pnpm api:diff pay-schedules` 0, upstream `GET /api/payroll/schedules`, `POST /api/payroll/withholding`, e2e 2개 PASS.
  - [ ] F. `feat(rust): pay schedule, withholding, insurance estimate API를 ax-server로 이관`

### Task 7.7: 급여 계산/확정/대장 (`ax-pay::payroll`)

- **Routes:** `GET/POST /api/payroll`(W), `GET /api/payroll/register`(W). Caddy: `/api/payroll /api/payroll/register`(정확 경로, payout은 7.8).
- **TS 원본:** payroll/service.ts 1,285, calculation.ts 88, regime-basis.ts 25, salary-basis.ts 194, insurance.ts 148, insurance-tables.ts 63, tables.ts 52, routes 9+6 = 1,870.
- **Rust 대상:** `crates/pay/src/payroll/{mod.rs,service.rs,read.rs,write.rs,register.rs,calculation.rs,regime_basis.rs,salary_basis.rs,insurance.rs}`.
- **Consumes:** `post_payroll_accrual`, `PAYROLL_ACCOUNT_TYPES`, `assert_posting_open`(7.1), `tax_profile_at`, `tax_profile_summary`, `TAX_PROFILE_SCOPE_ISSUE`, `require_manager`(7.5), `resolve_payroll_salary`(4.3), `read_pay_date_suggestion`, `quote_withholding`(7.6).
- **Produces:**
  ```rust
  pub async fn ax_pay::payroll::register_org(tx: &mut Tx, current: &Actor, org_id: Uuid) -> Result<RegisterOrg, ApiProblem>; // service.ts:298 (7.8)
  ```
- **잠금/멱등:** actor lock, `finance.period:<month>`(service.ts:664), 대상 employees FOR UPDATE(:136). operation `payroll.{saveInsuranceNotice|saveItem|calculate|finalize|finalizeBatch}`(:854), 일괄 확정 내부 command `payroll.finalizeBatch`(:642).
- **테스트:** 통합 `payroll.test.ts`, `payroll-batch.test.ts`, `payroll-insurance.test.ts`, `payroll-salary-basis.test.ts` -> `tests/api/{payroll,payroll-batch,payroll-insurance,payroll-salary-basis}.test.ts`. 재실행: `overnight-shift`, `work-regime-payroll`, `benefits`. 단위 `payroll.test.ts`, `payroll-salary-basis.test.ts` -> `crates/pay/tests/{calculation,salary_basis}.rs`. e2e `payroll.spec.ts`, `payroll-live.spec.ts`, `payroll-insurance.spec.ts`, `pay-profiles.spec.ts`.
- **보존 동작:** 409 PAYROLL_CONFLICT 11곳(:197 등), 422 PAYROLL_SALARY, PAYROLL_ITEM, PAYROLL_DEDUCTION, PAYROLL_AMOUNT_LIMIT(calculation.ts:22-77), 422 PAYROLL_BASIS_REQUIRED, PAYROLL_PRORATION_REQUIRED, PAYROLL_PRORATION_NOT_APPLICABLE(salary-basis.ts:162, :169, :175), 409 PAYROLL_BASIS_STALE(salary-basis.ts:164, :167), 409 PAYROLL_INSURANCE_FINALIZED, PAYROLL_INSURANCE_ORG, PAYROLL_INSURANCE_STALE(insurance.ts:100-127). safeParse "급여 귀속월과 조직을 확인하세요."(:316-317), "급여 귀속월과 조회 구분을 확인하세요."(:687-690), "사번을 입력하세요."(:717-718). 원 단위 절사 `wholeWonSalary`(calculation.ts:10).
- **Steps:**
  - [ ] A. HTTP 테스트 4개 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-pay` PASS.
  - [ ] D. `@rust path`에 `/api/payroll /api/payroll/register`.
  - [ ] E. Rust PASS, 재실행 3개 PASS, `pnpm api:diff payroll` 0, upstream `GET /api/payroll`, `GET /api/payroll/register`, e2e 4개 PASS.
  - [ ] F. `feat(rust): payroll API를 ax-server로 이관`

### Task 7.8: 지급 대사 + xlsx (`ax-pay::payroll::payout`)

- **Routes:** `GET /api/payroll/payout`(W), `GET /api/payroll/payout/content`(M, xlsx 버퍼 첨부). Caddy: `/api/payroll/payout /api/payroll/payout/*`, 이후 payroll 항목을 `/api/payroll /api/payroll/*`로 합친다(`/api/payroll-profiles`는 별도 접두라 영향 없음).
- **TS 원본:** payroll/payout.ts 270, payout-report.ts 98, routes 6+25 = 399.
- **Rust 대상:** `crates/pay/src/payroll/payout/{mod.rs,routes.rs,service.rs,report.rs}`(rust_xlsxwriter).
- **Consumes:** `register_org`(7.7), `require_manager`(7.5), `lock_finance_month`, `journal_number`, `payroll_posting_amounts`(7.1), `rules::spreadsheet_text`. **Produces:** 없음.
- **잠금/멱등:** download는 `authorized_write`(actor lock, 실패 감사 operation `payroll.payout.export`, payout.ts:37, :239) + `finance.period:<month>`(:243). command_results 없음.
- **테스트:** 통합 `payroll-payout.test.ts` -> `tests/api/payroll-payout.test.ts`. 단위 `payout-report.test.ts` -> `crates/pay/tests/payout_report.rs`(셀 값 대조). e2e `payroll-live.spec.ts`.
- **보존 동작:** 응답 헤더 `Content-Type: payrollPayoutWorkbookType`(packages/contracts/payroll.ts:283), `Content-Disposition: attachment; filename="payroll-reconciliation-<month>.xlsx"`, nosniff(route payout/content:9-20). 출력 권한은 역할 salary.read+export와 세션 export 모두(payout.ts:43-45), 403 "급여 출력 권한을 확인하세요."(:241). 409 PAYOUT_CHANGED, PAYOUT_EMPTY, PAYOUT_NOT_RECONCILED(:246-256). safeParse "급여 귀속월과 조직을 확인하세요."(:199-200), "지급 대사 내역을 먼저 조회하세요."(:236-237). 문자열 셀은 `spreadsheet_text`(payout-report.ts:32, :34, :80, :81). 25행 페이지(:36).
- **Steps:**
  - [ ] A. HTTP 테스트 작성(xlsx를 파싱해 셀 비교). 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-pay` PASS.
  - [ ] D. `@rust path`의 payroll 항목을 `/api/payroll /api/payroll/*`로.
  - [ ] E. Rust PASS, `pnpm api:diff payout` 0(xlsx는 셀 값 비교), upstream `GET /api/payroll/payout`, `GET /api/payroll/payout/content`, e2e PASS.
  - [ ] F. `feat(rust): payroll payout API와 xlsx를 ax-server로 이관`

### Task 7.9: 퇴직, 퇴직금 (`ax-pay::{retirement, severance}`)

- **Routes:** `GET/POST /api/retirement`(M), `GET/POST /api/severance`(W, `caseId`, `q`, `page`). Caddy: `/api/retirement /api/severance`.
- **TS 원본:** retirement/service.ts 550, tables.ts 58, severance.ts 452, severance-settlement.ts 140, severance-tables.ts 55, routes 42+16 = 1,313. 규칙: core/severance.ts 381, core/severance-tax.ts 265.
- **Rust 대상:** `crates/pay/src/retirement/{mod.rs,routes.rs,service.rs}`, `crates/pay/src/severance/{mod.rs,routes.rs,service.rs,settlement.rs}`, `crates/rules/src/{severance.rs,severance_tax.rs}`.
- **Consumes:** `create_posted_journal`(7.1), `require_manager`(7.5), `ax_org::employees::retire`(4.3), `ax_auth::accounts::deactivate_employee_accounts(tx, employee_id)`(이 Task에서 ax-auth에 추가, retirement/service.ts:317-322 대체), `write::{reload, authorized_write, has}`, `command::{run, lookup, store}`, `time::server_time`. **Produces:** 없음.
- **잠금/멱등:** retirement 인라인(0.2 표), 감사 action `retirement.<createItem|createCase|checkItem|confirm|cancel>`(:475). severance actor lock, operation `severance.{calculate|finalize|settle}`(severance.ts:343), retirement 행 FOR SHARE(:78).
- **테스트:** 통합 `retirement.test.ts`, `severance.test.ts`, `severance-tax.test.ts` -> `tests/api/{retirement,severance,severance-tax}.test.ts`. 단위 `severance.test.ts`, `severance-tax.test.ts`(벡터 JSON) -> `crates/rules/tests/{severance,severance_tax}.rs`. e2e `retirement.spec.ts`, `severance.spec.ts`.
- **보존 동작:** 409 RETIREMENT_CONFLICT 14곳(:206 등), "이미 등록된 체크리스트 코드입니다."(:354-356), 422 "퇴직 대상의 재직 상태와 입사일을 확인하세요."(:372-373), "퇴직 처리 건이 변경되었습니다. 다시 조회하세요."(:419), DENIED 감사(:546). 확정 시 employees RETIRED + app_users 비활성, authz_version + 1(:307-322). severance 409 SEVERANCE_CONFLICT(:99, settlement :70), safeParse "퇴직금 대상, 산정 기준과 증빙 입력을 확인하세요."(:339-341), caseId uuid 아니면 404(:226).
- **Steps:**
  - [ ] A. HTTP 테스트 3개. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `rule-vectors.mjs severance severance-tax`, `cargo test -p ax-pay -p ax-rules -p ax-auth` PASS.
  - [ ] D. `@rust path`에 `/api/retirement /api/severance`.
  - [ ] E. Rust PASS, `pnpm api:diff retirement severance` 0, upstream 2개, e2e 2개 PASS.
  - [ ] F. `feat(rust): retirement, severance API를 ax-server로 이관`

---

## Phase 8. ERP

### Task 8.1: 구매 요청/발주/입고 + 입고 장부 흡수 (`ax-purchasing`)

- **Routes:** `GET/POST /api/purchase-requests`(W), `GET /api/purchase-requests/[id]/review`(D), `POST /api/purchase-requests/[id]/submit`(D), `GET/POST /api/purchase-requests/[id]/orders`(D), `POST /api/purchase-requests/[id]/fulfillment`(D), `GET /api/purchase-orders`(W, `page` 1-100000), `GET /api/purchase-receipts`(현재 Rust `crates/server/src/receipts.rs`). `/api/internal/receipt-access`는 Caddy 404 유지, Rust 미구현(Task 1.4에서 위임 제거). Caddy: `@rust path`에 `/api/purchase-requests /api/purchase-requests/* /api/purchase-orders` 추가. `/api/purchase-receipts`, `/openapi.json`은 마스터 Task 0.1에서 이미 `@rust`다.
- **TS 원본:** purchasing/service.ts 586(snapshot 50줄은 6.3), tables.ts 180, receipt-page.ts 7, routes 9+3+3+4+3+14+7 = 816. Rust 원본: crates/server/src/receipts.rs, receipts.sql.
- **Rust 대상:** `crates/purchasing/src/{service.rs,routes.rs,orders.rs,fulfillment.rs,receipts.rs,sql/receipts.sql}`.
- **Consumes:** `resolve_policy`, `create_approval`(6.1), `purchase_snapshot`, `po_number`(6.3), `write::{authorized_write, require_grant}`, `command::run`, `rules::document_number`.
- **Produces:**
  ```rust
  pub fn ax_purchasing::order_scope(current: &Actor) -> Option<OrgFilter>; // service.ts:297 (8.3)
  pub async fn ax_purchasing::approved_source(tx: &mut Tx, current: &Actor, approval_id: Uuid, lock: bool) -> Result<OrderSource, ApiProblem>; // :303 (8.3)
  pub async fn ax_purchasing::insert_order(tx: &mut Tx, current: &Actor, source: &OrderSource, supplier_id: Uuid, lines: &[OrderLineInput]) -> Result<PurchaseOrder, ApiProblem>; // :390 (8.3)
  pub fn ax_purchasing::receipt_page(query: &ReceiptQuery) -> u32; // receipt-page.ts:5 (8.3)
  ```
- **잠금/멱등:** actor lock, 결재 헤더 FOR UPDATE(:320). operation `purchase.save`(:104), `purchase.submit`(:210, payload `{id, input}`), `purchase.order.create`(:446, payload `{id, supplierId, ...}`), `purchase.order.confirm|purchase.receipt.create`(:468, payload `{approvalId, ...input}`).
- **테스트:** 통합 `purchasing.test.ts` -> `tests/api/purchasing.test.ts`, `node tests/integration/receipt-parity.mjs` PASS 유지. e2e `purchasing.spec.ts`, `purchase-draft-nav.spec.ts`.
- **보존 동작:** 409 ALREADY_SUBMITTED "이미 상신한 구매요청입니다." + `approvalId`(:95-100), 422 "중복된 품목 행입니다."(:108), 409 INSUFFICIENT_REMAINING(:413), RECEIPT_EXCEEDS_ORDER(:501), 공용 VERSION_CONFLICT. D 래퍼 uuid 404. 입고 장부 OpenAPI(utoipa)와 `packages/api-client` 생성 타입 유지(`pnpm api:check`).
- **Steps:**
  - [ ] A. HTTP 테스트 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS(입고 장부는 기존 Rust).
  - [ ] C. 구현, receipts.rs 이동, `cargo test -p ax-purchasing` PASS, `pnpm api:check` PASS.
  - [ ] D. `@rust path`에 3개 항목 추가(`/api/purchase-receipts`는 이미 rust).
  - [ ] E. Rust PASS, receipt-parity PASS, `pnpm api:diff purchasing` 0, upstream `GET /api/purchase-requests`, `GET /api/purchase-orders`, `GET /api/purchase-receipts`, e2e 2개 PASS.
  - [ ] F. `feat(rust): purchasing API를 ax-server로 이관하고 입고 장부를 흡수`

### Task 8.2: 생산 기본 + 재고 전기 커널 (`ax-ops::manufacturing`)

- **Routes:** `GET /api/manufacturing`(W, `orgId` uuid|null, `page` 1-100000), `POST /api/manufacturing`(W). Caddy: `/api/manufacturing` 정확 경로(lots, plans, nonconformances는 Next, valuation은 이미 Rust).
- **TS 원본:** manufacturing/service.ts 1,028, tables.ts 259, lot-post.ts 323, lot-tables.ts 126, route 24 = 1,760.
- **Rust 대상:** `crates/ops/src/manufacturing/{mod.rs,routes.rs,service.rs,snapshot.rs,stock.rs,quality.rs,lot_post.rs}`.
- **Consumes:** `lock_inventory`(7.2), `valuation_settings`, `post_inventory_valuation`(7.4), `write::{authorized_write, require_grant}`, `command::run`.
- **Produces:**
  ```rust
  pub fn ax_ops::manufacturing::manufacturing_scope(actor: &Actor, current: &Actor) -> Result<ManufacturingAccess, ApiProblem>; // service.ts:63
  pub fn ax_ops::manufacturing::evaluate_checks(checks: &[QualityCheck], readings: &[InspectionReading]) -> Vec<InspectionFinding>; // :139
  pub async fn ax_ops::manufacturing::post_entry(tx: &mut Tx, actor: &Actor, org_id: Uuid, details: EntryDetails, lines: &[StockLine], valuation: Option<&ReceiptValuation>,
      lots: Option<&[LotAllocation]>, return_costs: Option<&BTreeMap<Uuid, Money>>, loss_account_id: Option<Uuid>) -> Result<StockEntryRef, ApiProblem>; // :345 (8.6)
  pub async fn ax_ops::manufacturing::require_warehouses(tx: &mut Tx, org_id: Uuid, ids: &[Uuid]) -> Result<(), ApiProblem>; // :420
  pub async fn ax_ops::manufacturing::post_subcontract_stock(tx: &mut Tx, actor: &Actor, org_id: Uuid, supplier_id: Uuid, custody_id: Uuid, kind: SubcontractMove, lines: &[StockLine], lots: Option<&[LotAllocation]>) -> Result<StockEntryRef, ApiProblem>; // :441 (8.7)
  pub async fn ax_ops::manufacturing::post_sales_issue(tx: &mut Tx, actor: &Actor, org_id: Uuid, delivery_id: Uuid, warehouse_id: Uuid, lines: &[SalesIssueLine /* code, unit, quantity */], lots: Option<&[LotAllocation]>) -> Result<StockEntryRef, ApiProblem>; // :490 (8.4)
  pub async fn ax_ops::manufacturing::post_sales_return_stock(tx: &mut Tx, actor: &Actor, org_id: Uuid, warehouse_id: Uuid, lines: &[ReturnStockLine /* item_id, quantity, cost */], lots: Option<&[LotAllocation]>) -> Result<StockEntryRef, ApiProblem>; // :525 (8.4)
  pub async fn ax_ops::manufacturing::post_purchase_return_stock(tx: &mut Tx, actor: &Actor, org_id: Uuid, line: PurchaseReturnLine, lots: Option<&[LotAllocation]>) -> Result<StockEntryRef, ApiProblem>; // :556 (8.3)
  pub async fn ax_ops::manufacturing::create_work_order(tx: &mut Tx, org_id: Uuid, input: NewWorkOrder) -> Result<Uuid, ApiProblem>; // :587 (8.5)
  pub async fn ax_ops::manufacturing::lot_post::{create_lot, lot_quantities, lot_closure, closed_production_lots, write_lot_movements}; // lot-post.ts:32, :50, :101, :123, :150 (8.3-8.6)
  ```
- **잠금/멱등:** actor lock + `inventory:<orgId>`(service.ts:451, :499, :533, :568, :649, 이제 `ax_finance::inventory::lock_inventory`). operation `manufacturing.{item|warehouse|movement|purchaseReceipt|bom|workOrder|production|qualityStandard|inspection|workCenter|routing|jobCard}`(:640).
- **테스트:** 통합 `manufacturing.test.ts` -> `tests/api/manufacturing.test.ts`. e2e `manufacturing.spec.ts`, `inventory-valuation.spec.ts`.
- **보존 동작:** 409 MANUFACTURING_CONFLICT 16곳(:389 등), 400 INVALID_MANUFACTURING_INPUT(:58-59), 400 INVALID_LOT_ALLOCATION(lot-post.ts:18-19), 409 LOT_ALLOCATION_CONFLICT(lot-post.ts:20-21). 수량 decimal 문자열(`decimal.js` -> `rust_decimal`), `repeatable read` 스냅샷(service.ts:327).
- **Steps:**
  - [ ] A. HTTP 테스트 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-ops` PASS.
  - [ ] D. `@rust path`에 `/api/manufacturing` 정확 경로만 추가. plans, lots, nonconformances는 `next`로 단언.
  - [ ] E. Rust PASS, `tests/api/inventory-valuation.test.ts` 재실행, `pnpm api:diff manufacturing` 0, upstream `GET /api/manufacturing`, e2e 2개 PASS.
  - [ ] F. `feat(rust): manufacturing core API를 ax-server로 이관`

### Task 8.3: 견적(RFQ), 구매 반품 (`ax-purchasing::{rfq, returns}`)

- **Routes:** `GET/POST /api/purchase-rfqs`(W), `GET/POST /api/purchase-rfqs/[id]`(D), `GET/POST /api/purchase-returns`(W). Caddy: `/api/purchase-rfqs /api/purchase-rfqs/* /api/purchase-returns`.
- **TS 원본:** purchasing/rfq.ts 428, returns.ts 517, routes 10+5+13 = 973. 규칙: core/purchasing-rfq.ts 131.
- **Rust 대상:** `crates/purchasing/src/rfq/{mod.rs,routes.rs,service.rs}`, `crates/purchasing/src/returns/{mod.rs,routes.rs,service.rs}`, `crates/rules/src/purchasing_rfq.rs`.
- **Consumes:** `approved_source`, `insert_order`, `order_scope`, `receipt_page`(8.1), `post_purchase_return_stock`, `lot_post::*`(8.2), `lock_inventory`, `validate_inventory_accounts`, `open_items::insert`(7.2), `valuation_settings`(7.4), `create_posted_journal`(7.1). **Produces:** 없음.
- **잠금/멱등:** actor lock, RFQ 행 `FOR UPDATE OF rfqs`(rfq.ts:183), `inventory:<orgId>`(returns.ts:287). operation `purchase.rfq.create`(rfq.ts:121, payload `{approvalId, ...}`), `purchase.rfq.{quote|select|order}`(:285, payload `{id, ...input}`), `purchase.return.create`(returns.ts:267).
- **테스트:** 통합 `purchasing-rfq-returns.test.ts` -> `tests/api/purchasing-rfq-returns.test.ts`. 단위 `purchasing-rfq-returns.test.ts` -> `crates/rules/tests/purchasing_rfq.rs`. 전용 e2e 없음, `purchase-draft-nav.spec.ts` 재실행.
- **보존 동작:** 409 INSUFFICIENT_REMAINING(rfq.ts:139), RFQ_ORDERED(:300), 422 QUOTE_EXPIRED(:378, :402), SELECTION_REASON_REQUIRED(:382)(rfq.ts:38-39 helper는 422에 코드 지정), 공용 VERSION_CONFLICT. 반품 409 RETURN_NOT_POSTED, RETURN_EXCEEDS_RECEIPT, RETURN_COST_UNKNOWN, RETURN_LOT_UNKNOWN, RETURN_EXCEEDS_LOT, RETURN_INVOICE_UNKNOWN(returns.ts:298-465, helper :64-65), 로트 배부 입력 오류는 errors.ts `invalid` 422 VALIDATION(:325, :338). 직매입 반품 차변메모와 미결 항목 생성(:440-505)은 `open_items::insert` 경유.
- **Steps:**
  - [ ] A. HTTP 테스트 작성. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-purchasing -p ax-rules` PASS.
  - [ ] D. `@rust path`에 3개 항목.
  - [ ] E. Rust PASS, `pnpm api:diff purchase-rfq-returns` 0, upstream `GET /api/purchase-rfqs`, `GET /api/purchase-returns`, e2e PASS.
  - [ ] F. `feat(rust): purchase RFQ, return API를 ax-server로 이관`

### Task 8.4: 영업 + 세금계산서 (`ax-sales`)

- **Routes:** `GET/POST /api/sales`(W, 쿼리 전체), `GET /api/sales/returns`(W, `orgId`, `deliveryId` uuid), `GET/POST /api/sales/tax-invoices`(W). Caddy: `/api/sales /api/sales/*`.
- **TS 원본:** sales/service.ts 616, tables.ts 117, returns.ts 359, return-tables.ts 83, fulfillment.ts 20, tax-invoices.ts 500, tax-invoice-tables.ts 107, routes 12+11+15 = 1,840. 규칙: core/sales-tax-invoice.ts 99.
- **Rust 대상:** `crates/sales/{Cargo.toml,src/lib.rs,src/service.rs,src/routes.rs,src/returns.rs,src/tax_invoices.rs}`, `crates/rules/src/{sales.rs,sales_tax_invoice.rs}`.
- **Consumes:** `post_sales_issue`, `post_sales_return_stock`, `lot_post::*`(8.2), `lock_inventory`(7.2), `valuation_settings`(7.4), `post_finance_source`, `assert_posting_open`(7.1), `write::{authorized_write, require_grant}`, `command::run`.
- **Produces:**
  ```rust
  pub fn ax_rules::sales::remaining_sales_lines(source: &[SalesLine], children: &[Vec<SalesLineQty>]) -> Vec<SalesLine>; // sales/fulfillment.ts:3 (8.5)
  ```
- **잠금/멱등:** actor lock, `inventory:<orgId>`(post_sales_issue 경유, returns.ts:254), `finance.period`(tax-invoices.ts:334, :386, :458, :471). operation `sales.{customer|opportunity|quotation|order|delivery|invoice|return}`(service.ts:341), `sales.taxInvoice.{amend|create|issue|transmit|cancel}`(tax-invoices.ts:319).
- **테스트:** 통합 `sales.test.ts`, `sales-tax-invoice.test.ts` -> `tests/api/{sales,sales-tax-invoice}.test.ts`(`sales-tax-invoice.test.ts`의 `postFinanceSource` 직접 호출은 `/api/sales` invoice 명령으로 대체). 재실행 `sales-credit`, `inventory-valuation`. 단위 `sales-tax-invoice.test.ts` -> `crates/rules/tests/sales_tax_invoice.rs`. e2e `sales.spec.ts`, `sales-tax-invoices.spec.ts`, `sales-returns-credits.spec.ts`.
- **보존 동작:** 409 VERSION_CONFLICT(service.ts:370, tax-invoices.ts:348), SALES_RETURN_CONFLICT(returns.ts:272), 금액 한도 422(service.ts:495-496). 수량은 정수 문자열, `remaining_sales_lines`는 BigInt 연산과 `.0+$` 제거 규칙 유지(fulfillment.ts:11-13).
- **Steps:**
  - [ ] A. HTTP 테스트 2개. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-sales -p ax-rules` PASS.
  - [ ] D. `@rust path`에 `/api/sales /api/sales/*`.
  - [ ] E. Rust PASS, 재실행 2개, `pnpm api:diff sales` 0, upstream `GET /api/sales`, `GET /api/sales/tax-invoices`, e2e 3개 PASS.
  - [ ] F. `feat(rust): sales, tax invoice API를 ax-server로 이관`

### Task 8.5: 생산 계획 + 로트 추적 (`ax-ops::{planning, lot}`)

- **Routes:** `GET/POST /api/manufacturing/plans`(W), `GET/POST /api/manufacturing/lots`(W), `GET /api/manufacturing/lots/options`(W, `purpose` 판별 유니온, 기본 manufacturing). Caddy: `/api/manufacturing/plans /api/manufacturing/lots /api/manufacturing/lots/*`. 8.6이 이미 끝났으면 이 Task D 단계에서 manufacturing 항목 전체를 `/api/manufacturing /api/manufacturing/*`로 합친다.
- **TS 원본:** manufacturing/planning.ts 421, planning-bom.ts 220, lot.ts 677, sales-demand.ts 39, routes 16+18+28 = 1,419.
- **Rust 대상:** `crates/ops/src/planning/{mod.rs,routes.rs,service.rs,bom.rs}`, `crates/ops/src/lot/{mod.rs,routes.rs,service.rs,options.rs}`, `crates/ops/src/sales_demand.rs`.
- **Consumes:** `manufacturing_scope`, `create_work_order`, `require_warehouses`, `lot_post::*`(8.2), `remaining_sales_lines`(8.4), `lock_inventory`(7.2). **Produces:** 없음.
- **잠금/멱등:** actor lock + `inventory:<orgId>`(planning.ts:343, lot.ts:591). operation `manufacturing.plan.{create|refresh|convert|cancel}`(planning.ts:320), `manufacturing.lot.open`(lot.ts:587).
- **테스트:** 통합 `manufacturing-planning.test.ts`, `inventory-lot.test.ts` -> `tests/api/{manufacturing-planning,inventory-lot}.test.ts`. e2e `manufacturing-planning.spec.ts`, `lot-trace.spec.ts`.
- **보존 동작:** 409 PRODUCTION_PLAN_CONFLICT(planning.ts:155), 400 INVALID_PRODUCTION_PLAN(planning.ts:39-40, planning-bom.ts:13-14). lots/options 쿼리: `itemIds` 쉼표 분리 1-20개 uuid(route:12-16), 판별 실패 Zod 422 details. lot은 subcontract, sales 테이블을 SQL로 읽음(lot.ts:27-30).
- **Steps:**
  - [ ] A. HTTP 테스트 2개. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-ops` PASS.
  - [ ] D. `@rust path`에 3개 항목.
  - [ ] E. Rust PASS, `pnpm api:diff planning lots` 0, upstream `GET /api/manufacturing/plans`, `GET /api/manufacturing/lots/options?orgId=...`, e2e 2개 PASS.
  - [ ] F. `feat(rust): manufacturing planning, lot API를 ax-server로 이관`

### Task 8.6: 부적합 (`ax-ops::nonconformance`)

- **Routes:** `GET/POST /api/manufacturing/nonconformances`(W). Caddy: `/api/manufacturing/nonconformances` 정확 경로만. 와일드카드 합치기는 8.5 완료 후(아래 D).
- **TS 원본:** manufacturing/nonconformance.ts 829, nonconformance-tables.ts 132, route 16 = 977.
- **Rust 대상:** `crates/ops/src/nonconformance/{mod.rs,routes.rs,service.rs,disposition.rs}`.
- **Consumes:** `manufacturing_scope`, `evaluate_checks`, `post_entry`, `require_warehouses`, `lot_post::*`(8.2), `lock_inventory`(7.2), `valuation_settings`(7.4). **Produces:** 없음.
- **잠금/멱등:** actor lock + `inventory:<orgId>`(:404). operation `manufacturing.nonconformance.{create|rework|reinspect|scrap|release}`(:394).
- **테스트:** 통합 `manufacturing-nonconformance.test.ts` -> `tests/api/manufacturing-nonconformance.test.ts`. e2e `nonconformance.spec.ts`.
- **보존 동작:** 409 NONCONFORMANCE_CONFLICT 10곳(:417 등), 400 INVALID_NONCONFORMANCE(:50-51), 폐기 손실 계정은 finance_accounts 읽기(:20).
- **Steps:**
  - [ ] A. HTTP 테스트. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-ops` PASS.
  - [ ] D. `@rust path`에 `/api/manufacturing/nonconformances` 정확 경로 추가. 8.5가 이미 끝났을 때만 manufacturing 항목 전체를 `/api/manufacturing /api/manufacturing/*`로 합친다. 8.5가 남아 있으면 plans, lots는 `next`로 단언하고 합치기는 8.5 D 단계에 맡긴다. `caddy-order.mjs` PASS.
  - [ ] E. Rust PASS, `pnpm api:diff nonconformance` 0, upstream `GET /api/manufacturing/nonconformances`, e2e PASS.
  - [ ] F. `feat(rust): nonconformance API를 ax-server로 이관`

### Task 8.7: 외주 (`ax-ops::subcontract`)

- **Routes:** `GET/POST /api/subcontract`(W, 쿼리 전체). Caddy: `/api/subcontract`.
- **TS 원본:** subcontract/service.ts 421, tables.ts 105, route 15 = 541.
- **Rust 대상:** `crates/ops/src/subcontract/{mod.rs,routes.rs,service.rs}`.
- **Consumes:** `post_subcontract_stock`(8.2), `write::{authorized_write, require_grant}`, `command::run`. **Produces:** 없음.
- **잠금/멱등:** actor lock, `inventory:<orgId>`(post_subcontract_stock 경유). operation `subcontract.{order|send|receive}`(:225). 보관 창고 생성은 manufacturing_warehouses insert(같은 크레이트).
- **테스트:** 통합 `subcontract.test.ts` -> `tests/api/subcontract.test.ts`, `inventory-lot` 재실행. e2e `subcontract.spec.ts`, `lot-trace.spec.ts`.
- **보존 동작:** 409 VERSION_CONFLICT(:336), 수량 decimal.
- **Steps:**
  - [ ] A. HTTP 테스트. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, `cargo test -p ax-ops` PASS.
  - [ ] D. `@rust path`에 `/api/subcontract`.
  - [ ] E. Rust PASS, `pnpm api:diff subcontract` 0, upstream `GET /api/subcontract`, e2e 2개 PASS.
  - [ ] F. `feat(rust): subcontract API를 ax-server로 이관`

### Task 8.8: 설비 보전 (`ax-ops::maintenance`)

- **Routes:** `GET /api/maintenance`(W, `orgId` uuid|null), `POST /api/maintenance`(W). Caddy: `/api/maintenance`.
- **TS 원본:** maintenance/service.ts 416, tables.ts 121, route 16 = 553.
- **Rust 대상:** `crates/ops/src/maintenance/{mod.rs,routes.rs,service.rs}`.
- **Consumes:** `write::{authorized_write, require_grant}`, `command::run`, `lock::xact_text`. **Produces:** 없음. fixed_assets, asset_disposals는 SQL 읽기(maintenance/service.ts:14).
- **잠금/멱등:** actor lock + `maintenance:<orgId>`(:199). operation `maintenance.{equipment|plan|schedule|request|assign|start|log|close}`(:189).
- **테스트:** 통합 `maintenance.test.ts` -> `tests/api/maintenance.test.ts`. e2e `maintenance.spec.ts`.
- **보존 동작:** 409 MAINTENANCE_CONFLICT 10곳(:233 등), 400 INVALID_MAINTENANCE_INPUT(:28-29). `orgId` 파싱 실패 Zod 422 details(route:11).
- **Steps:**
  - [ ] A. HTTP 테스트. 0.6 멱등 사례 6종을 operation마다 넣고 (6)은 `command-handoff.test.ts`에 추가한다.
  - [ ] B. Next PASS.
  - [ ] C. 구현, lock 벡터 추가, `cargo test -p ax-ops` PASS.
  - [ ] D. `@rust path`에 `/api/maintenance`.
  - [ ] E. Rust PASS, `pnpm api:diff maintenance` 0, upstream `GET /api/maintenance`, e2e PASS.
  - [ ] F. `feat(rust): maintenance API를 ax-server로 이관`

---

## 부록. Phase 8 종료 시 Next에 남는 경로

`/api/exports`, `/api/exports/[id]`, `/api/exports/[id]/content`(Phase 9), `/api/internal/receipt-access`(Caddy 404, Phase 10 삭제). 나머지 112개 메서드 핸들러는 Phase 1과 이 문서의 Task로 모두 ax-server에 있다. Phase 9 worker는 이 문서의 `prune_expired`(3.6), `apply_due`(4.2), `apply_scan_result`(3.4), `query_employees`, `scope_filter`, `current_salary_sql`(3.4, 4.3)을 소비한다.
