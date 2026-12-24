# ERPNext 소스에서 본 AX Starter의 ERP/HR 확장 경계

2026-12-11 갱신. 이번 반영의 소스 버전, 사업 범위와 구현/검증 현황은 [HR, ERP, MES 업무 대조](HR_ERP_COVERAGE.md)를 따른다. 아래는 구매/입고에 착수한 시점의 조사 기록이다.


조사일은 2026-11-23이다. AX Starter의 Next.js/TypeScript 웹, pg-boss 워커, PostgreSQL 구성을 유지하고 **교육 신청 결재와 구매요청을 같은 기반에서 한 번씩 완주하는 것**을 제안한다. 두 업무가 공유하는 것은 사원, 권한, 결재 기록이다. 구매 수량, 입고 잔량, 회계 전표는 각 업무가 소유한다.

## 조사 범위

로컬 ERPNext의 `develop` 커밋 `42ddfad856d05b90797c8d76a65235ce241317cf`는 `17.0.0-dev`다. `erpnext/<모듈>/doctype/<이름>/<이름>.json` 중 `doctype == "DocType"`인 정의를 집계하면 536개다. 자식 테이블과 설정도 포함한 수치다. 이 중 구매 문서 4종의 정의, 행 간 연결, 제출/취소 경로, 관련 테스트 소스를 추적했다. Frappe HR은 별도 공식 저장소의 고정 커밋에서 앱 의존성과 급여 전표 생성 경로를 대조했다. 이번 결과는 정적 소스 분석이며 설치, DB 실행, 부하 측정, 한국 회계/급여 적합성 검증은 수행하지 않았다. [ERPNext 기준 커밋](https://github.com/frappe/erpnext/tree/42ddfad856d05b90797c8d76a65235ce241317cf) / [모듈 목록](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/modules.txt) / [Frappe HR 기준 커밋](https://github.com/frappe/hrms/tree/ea4158c4f8ec84b4c76db028f0898294817cdf06)

## 세 층이 맡는 일

| 층 | 소스에서 확인한 책임 | AX Starter에 적용할 판단 |
| --- | --- | --- |
| Frappe Framework | DocType으로 필드와 문서 구조를 기술하고, 컨트롤러의 수명주기와 백그라운드 작업 API를 제공한다. | 공통화할 단위는 문서 식별, 소유자, 상태 전이 기록, 권한 판정이다. 도메인 필드는 기존 TypeScript 계약과 DB 마이그레이션으로 관리한다. |
| ERPNext | 발주서의 헤더와 품목 행이 분리되어 있고 제출 가능 여부, 역할별 권한이 선언돼 있다. 예산, 승인 권한, 발주량 갱신은 Python 컨트롤러가 처리한다. | 같은 결재 화면을 쓰더라도 구매 승인 조건과 입고 수량 검사는 구매/재고 서비스에서 집행한다. |
| Frappe HR | ERPNext를 필수 앱으로 선언한다. ERPNext의 Employee에 법인, 부서, 상급자, 사용자 연결이 있고, HR의 Payroll Entry는 제출된 급여명세를 바탕으로 회계의 Journal Entry를 만든다. | 계정/사원 식별자와 조직 이력을 연결하되 급여 계산은 HR이, 분개 확정은 회계가 소유하도록 계약을 나눈다. |

근거는 [DocType 설명](https://docs.frappe.io/framework/user/en/basics/doctypes), [발주 문서 정의](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/buying/doctype/purchase_order/purchase_order.json), [발주 제출](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/buying/doctype/purchase_order/purchase_order.py#L461), [Employee 정의](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/setup/doctype/employee/employee.json), [HR 앱 의존성](https://github.com/frappe/hrms/blob/ea4158c4f8ec84b4c76db028f0898294817cdf06/hrms/hooks.py#L7), [급여 전표 생성](https://github.com/frappe/hrms/blob/ea4158c4f8ec84b4c76db028f0898294817cdf06/hrms/payroll/doctype/payroll_entry/payroll_entry.py#L817)에서 확인할 수 있다.

## 구매 한 건을 따라가면

다음은 재고 품목을 요청하고 발주, 입고, 매입 청구하는 한 경로다. ERPNext는 발주에서 바로 매입 청구를 작성하는 경로도 지원한다. 문서 변환은 다음 문서의 초안을 만들고, 제출 시점의 권한과 업무 검사는 별도로 수행한다. [발주 변환 코드](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/buying/doctype/purchase_order/mapper.py#L106)

| 단계 | 소스에서 일어나는 일 | 보존할 업무 사실 |
| --- | --- | --- |
| 자재요청 → 발주 | 매핑 함수가 제출된 구매/외주 요청과 대상 행을 검사한다. 발주 품목에는 요청 문서와 원래 요청 행의 식별자가 함께 남는다. 발주 제출은 이전 문서 상태와 수량을 갱신하고 예산과 승인 권한을 검사한다. | 무엇을 요청했고 어느 발주 행에서 얼마를 처리했는가. [요청 매핑](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/stock/doctype/material_request/mapper.py#L87) / [발주 제출](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/buying/doctype/purchase_order/purchase_order.py#L461) |
| 발주 → 입고 | 발주 행을 기준으로 기입고량과 작성 중 문서에 이미 매핑된 양을 반영한다. 단위 변환, 초과 입고 허용량, 직송 여부에 따라 처리할 행이나 수량이 달라진다. | 어느 발주 행의 어느 단위로 몇 개를 받았고 몇 개가 남았는가. [입고 매핑](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/buying/doctype/purchase_order/mapper.py#L31) / [초과 입고 테스트](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/buying/doctype/purchase_order/test_purchase_order.py#L126) |
| 입고 확정/취소 | 제출은 앞선 문서 상태를 갱신한 뒤 재고 원장과 회계 반영 메서드를 호출한다. 취소 경로도 상태, 재고, 회계 취소를 처리한다. 실제 회계 반영 내용은 품목과 회계 설정에 따른다. | 승인, 실물 입고, 원장 반영은 서로 다른 사실이다. 취소가 어느 원거래를 되돌리는지 추적해야 한다. [입고 제출/취소](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/stock/doctype/purchase_receipt/purchase_receipt.py#L370) |
| 입고 → 매입 청구 | 입고 행별 기청구량과 반품을 확인한다. 청구 제출은 발주/입고의 청구 상태와 총계정원장을 갱신하고, 재고 갱신 옵션이 켜진 경우에는 재고 처리도 수행한다. | 입고했다고 곧바로 청구나 지급이 완료되는 것은 아니다. 청구 가능 수량, 미지급액, 회계 기간을 구분한다. [청구 매핑](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/stock/doctype/purchase_receipt/mapper.py#L61) / [청구 제출](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/accounts/doctype/purchase_invoice/purchase_invoice.py#L780) / [총계정원장 처리](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/accounts/general_ledger.py#L34) |

노트북 10대를 발주해 6대를 입고하고 그중 4대를 청구했다면, 반품이나 수량 허용 오차가 없는 조건에서 미입고는 4대, 입고 후 미청구는 2대다. 화면에 ‘승인 완료’ 하나만 저장하면 두 질문에 답할 수 없다. AX의 구매 파일럿에서는 원문서 행 ID와 수량을 연결하고, 구매 승인 상태와 이행 현황을 따로 조회할 수 있어야 한다.

## 웹과 워커의 경계

ERPNext는 일반 입고 제출 중에 원장 갱신을 호출한다. 반면 재고 가치 재계산은 별도 장시간 큐에 문서별 작업 ID와 중복 억제 옵션을 지정하며, 스케줄러에서도 재계산 작업을 찾는다. 같은 제품 안에서도 즉시 일치해야 할 수량과 나중에 다시 계산할 수 있는 작업의 처리 방식이 다르다. [입고 처리](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/stock/doctype/purchase_receipt/purchase_receipt.py#L370) / [재계산 큐](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/stock/doctype/repost_item_valuation/repost_item_valuation.py#L1123) / [스케줄러](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/erpnext/hooks.py#L510) / [Frappe 백그라운드 작업](https://docs.frappe.io/framework/user/en/api/background_jobs)

AX Starter의 교육 초안 저장은 이미 DB 트랜잭션 안에서 권한, 요청 ID, 버전, 감사 이벤트를 다룬다. 출력은 Worker가 `export_jobs`에서 대기 중인 작업을 임대로 선점한다. 구매를 추가할 때에는 다음처럼 나누는 것이 적합하다. [교육 신청 서비스](../crates/approval/src/education/service.rs) / [출력 Worker](../crates/worker/src/exports.rs)

- **웹/업무 서비스**는 상신 시 결재선과 제출 당시 문서 버전을 저장한다. 입고 확정 시에는 원발주 행의 잔량 검사, 입고 행과 재고 증감 기록을 한 트랜잭션에서 처리한다. 중복 요청과 동시 입고에서도 수량이 한 번만 반영돼야 한다.
- **워커**는 메일 알림, Excel/PDF, 외부 ERP 전송, 집계 재계산을 처리한다. 외부 시스템에 전표를 보내야 하면 확정 거래와 전송 대기 기록을 같은 DB 트랜잭션에 남기고, 워커가 동일 전송 키로 재시도한다. 업무 확정과 외부 시스템 반영 여부를 화면에서 구별한다.
- **배포 단위**는 초기에는 웹, 워커, PostgreSQL을 유지한다. 출력 때문에 전표 전송이 밀리면 먼저 큐와 워커 동시성을 분리한다. 서비스 분리나 Rust 도입은 업무량, 독립 배포 필요성, 장애 영향 범위를 측정한 뒤 판단한다.

## AX Starter와 Vibe HR에 적용할 순서

| 단계 | 구현 범위 제안 | 완료를 판정할 사례 |
| --- | --- | --- |
| 1. 교육 신청 결재 | 기존 초안에 상신, 접수번호, 결재선 스냅샷, 승인/반려 이력을 추가한다. | 같은 요청을 재전송해도 접수번호 하나. 상신 뒤 조직장이 바뀌어도 제출 당시 결재선이 남고, 권한 없는 사용자의 처리는 거절된다. |
| 2. 구매요청과 부분 입고 | 공통 신청함/결재 이력을 재사용하고, 구매가 품목, 단위, 요청 수량, 발주 행을 소유한다. 재고 모듈은 입고 사실을 소유한다. | 10대 발주, 6대 입고 후 잔량 4대. 입고 재전송으로 재고가 늘어나지 않으며 취소 시 원발주 잔량과 재고가 함께 복구된다. |
| 3. 회계와 HR 연결 | 매입 청구 또는 급여 확정 중 하나를 골라 원거래 ID, 법인, 귀속 기간, 통화, 코스트센터, 전표 행을 연결한다. 기존 Vibe HR을 연동하면 사원/발령/급여의 원본 시스템과 ID 매핑을 먼저 정한다. | 원거래에서 전표까지 왕복 조회, 재전송 중복 방지, 마감 기간 차단, 취소 분개 연결. 회계에는 필요한 금액과 귀속 차원만 전달하고 개인 급여 상세 조회는 HR 권한으로 제한한다. |

**고객별 확장**은 승인 한도, 결재선, 코드 매핑과 같은 차이를 고객 설정으로 시작한다. 가격, 세액, 재고 평가처럼 제품마다 의미가 다른 계산은 도메인 코드와 테스트로 관리한다. 교육과 구매에서 정말 같은 규칙으로 작동하는 부분이 확인되면 그 부분을 공통 패키지로 올린다. [AX Starter 제품 기준](../PRODUCT.md)

**도입 결정 전 확인할 것**은 국내 세무/급여와 고객별 마감 규칙, 실제 물량에서의 동시 입고 및 큐 지연, 외부 ERP의 중복 전표 처리 방식이다. ERPNext 원본은 GPL v3 라이선스를 제공한다. 이번 조사는 설계 비교이며, 원본 코드나 자산을 제품에 포함하는 안은 별도 출처/라이선스 검토 대상으로 둔다. [ERPNext 라이선스](https://github.com/frappe/erpnext/blob/42ddfad856d05b90797c8d76a65235ce241317cf/license.txt)
