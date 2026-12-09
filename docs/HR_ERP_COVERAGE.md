# AX Starter HR, ERP, MES 업무 대조

기준일 2026-12-09. 운영 환경에는 AX 업무 서비스를 사용한다. ERPNext는 업무 상태, 전표, 재고 원장과 제조 문서의 참조 소스다. 각 기능의 실행 검사와 미실행 항목은 [진행 기록](PROGRESS.md)에 남긴다.

## 참조 기준

로컬 ERPNext develop를 공식 원격에서 fast-forward했다. 기준은 2026-12-08 커밋 `60bf98aec5b78b03db9e857b34f2d466c7017abf`의 17.0.0-dev다. 가져온 v16 계열 최신 태그는 v16.62.0이다. 정의 파일명과 DocType 이름을 대조해 부모/자식/설정 포함 536개를 확인했다. 이런 파일 수를 AX 모듈 완성도로 환산하지 않는다. 예를 들어 Accounts는 190개, Stock은 78개, Manufacturing은 52개 정의를 포함한다. [기준 소스](https://github.com/frappe/erpnext/tree/60bf98aec5b78b03db9e857b34f2d466c7017abf/erpnext), [v16.62.0](https://github.com/frappe/erpnext/releases/tag/v16.62.0)

Vibe HR 로컬 커밋 `e6dac36`의 hr, hri, org, pap, payroll, tim, tra, wel 업무 화면과 서버를 대조했다. 외부 사례는 효력일이 있는 사원 배정, 복리후생 한도/승인, 교육 모집 정원, 급여 지급/공제 항목, 평가 기간과 피드백에 사용했다. [Oracle HCM 효력일](https://docs.oracle.com/en/cloud/saas/human-resources/faiam/date-effectivity.html), [SAP 복리후생 기준](https://help.sap.com/docs/successfactors-employee-central/implementing-global-benefits/bbf410330b3f4a2ca99c255756f7e4a0.html), [Oracle Learning 정원](https://docs.oracle.com/en/cloud/saas/talent-management/fatul/how-capacity-rules-and-waitlist-work-for-oracle-learning-course-offerings.html), [Frappe HR 급여 구조](https://docs.frappe.io/hr/salary-structure), [Frappe HR 평가 기간](https://docs.frappe.io/hr/appraisal-cycle)

## 업무별 대조

| 업무 | AX에서 연결한 작업 | 확장할 범위 |
| --- | --- | --- |
| 인사/조직 | 사원 원장과 내 인사정보, 조직 기준과 트리, 직급/직책/사유, 발령 전후 조회 | 법인 원장, 조직개편 예약, 과거 시점 조직도, 발령 다건 승인 |
| 채용/퇴직 | 공고부터 지원/면접/합격/입사, 퇴직 체크리스트와 사원/계정 상태 반영 | 외부 채용 연동, 예약 입사, 퇴직금 계산/지급 |
| 인사기록/평가 | 경력 등 인사카드와 민감정보별 권한, 평가 기준/기간/평가자 배정, 제출과 확정 | 외부 증빙 발급, 다면 평가와 조직별 조정 |
| 근태/휴가 | 실시간 타각, 기본 주간 근무표, 정정/마감, 연도별 휴가 정책과 부여/예약/차감, 근무/휴게 구간과 대조 | 선택/탄력근로 기간 정산, 휴가 자동발생/이월, 공휴일 기준표 고도화. [근로시간제 설계](attendance/WORK_TIME.md) |
| 급여/복리후생 | 지급/공제 항목, 마감 근태와 승인 복리후생을 검토해 월 급여 확정, 최대 20명 검토본 일괄 확정, 본인 명세, 회계 전기 | 한국 원천징수/사회보험 자동 산정, 연말정산, 퇴직정산, 은행 이체. 외부에서 확인한 법정 공제 금액의 근거를 입력하는 방식으로 시작한다. |
| 교육 | 과정/회차/모집 정원, 교육 신청과 기존 결재, 본인 승인 이력 | 법정 필수교육 대상자 자동 선정, 이러닝 수료 연동 |
| 구매/채무 | 구매 요청과 결재, 발주, 수량 입고, 입고 기반 매입 청구 및 지급/부분 반제 | 공급사 견적 비교, 반품/세금계산서, 외화, 합산 지급 |
| 영업/채권 | 거래처, 담당자별 기회, 견적/수주/납품/청구, 출고와 매출 전기, 수납/잔액 | 부분 납품, 부분 청구, 반품/역분개, 가격표/세금 |
| 재고/제조/MES | 품목/창고/BOM, 자재 수불, 수주/수동 수요의 1단계 BOM 소요량 및 부족량 계산, 작업지시, 공정별 작업카드, 실적과 완제품 입고, 품질 기준/검사 | 다단계 MRP, LOT/일련번호 추적, 재고평가/매출원가, 부적합 격리와 재작업 |
| 외주/설비 | 외주 발주, 수탁 창고로 자재 지급, 부분 입고, 보전 일정/서비스 접수와 실적/완료 | 외주 가공비 정산, 수리비 자본화 |
| 재무/자산 | 계정과목, 복식 전표, 원장/시산표/재무제표, AP/AR, 회계 월 검토/확정, 자산 취득/정액상각 | 세무 신고, 다법인/복수통화, 은행 대사, 자산 처분 |
| 프로젝트 | 프로젝트/책임자/예산, 작업과 투입시간, 노무원가 | 구매비/간접비/청구 전표와 프로젝트별 손익 대사 |

회계의 차변/대변, 재고의 수량, HR의 귀속월은 각자 원장에 보존한다. 연결 거래는 원천 문서 ID와 재전송 키로 중복을 차단한다. 단일 원화 장부와 조직별 재고를 전제로 회계 권한, HR 급여 권한, 생산담당 및 영업담당 권한을 분리한다. 대표 흐름을 운영 전체와 같은 범위로 해석하지 않는다. [ERPNext 회계](https://docs.frappe.io/erpnext/accounting), [작업지시](https://docs.frappe.io/erpnext/work-order), [외주가공](https://docs.frappe.io/erpnext/subcontracting), [고정자산 정액상각](https://docs.frappe.io/erpnext/asset-depreciation), [프로젝트 원가](https://docs.frappe.io/erpnext/project-costing)
