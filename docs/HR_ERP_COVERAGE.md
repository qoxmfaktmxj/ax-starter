# AX Starter HR, ERP, MES 업무 대조

기준일 2026-12-11. 운영 환경에는 AX 업무 서비스를 사용한다. ERPNext는 업무 상태, 전표, 재고 원장과 제조 문서의 참조 소스다. 각 기능의 실행 검사와 미실행 항목은 [진행 기록](PROGRESS.md)에 남긴다.

## 참조 기준

로컬 ERPNext develop를 공식 원격에서 fast-forward했다. 기준은 2026-12-10 커밋 `526cd784d6f47933d37ea80c7477ba060666bd23`의 17.0.0-dev다. 가져온 v16 계열 최신 태그는 v16.63.0이다. 정의 파일명과 DocType 이름을 대조해 부모/자식/설정 포함 536개를 확인했다. 이런 파일 수를 AX 모듈 완성도로 환산하지 않는다. 예를 들어 Accounts는 190개, Stock은 78개, Manufacturing은 52개 정의를 포함한다. [기준 소스](https://github.com/frappe/erpnext/tree/526cd784d6f47933d37ea80c7477ba060666bd23/erpnext), [v16.63.0](https://github.com/frappe/erpnext/releases/tag/v16.63.0)

Vibe HR 로컬 커밋 `e6dac36`의 hr, hri, org, pap, payroll, tim, tra, wel 업무 화면과 서버를 대조했다. 외부 사례는 효력일이 있는 사원 배정, 복리후생 한도/승인, 교육 모집 정원, 급여 지급/공제 항목, 평가 기간과 피드백에 사용했다. [Oracle HCM 효력일](https://docs.oracle.com/en/cloud/saas/human-resources/faiam/date-effectivity.html), [SAP 복리후생 기준](https://help.sap.com/docs/successfactors-employee-central/implementing-global-benefits/bbf410330b3f4a2ca99c255756f7e4a0.html), [Oracle Learning 정원](https://docs.oracle.com/en/cloud/saas/talent-management/fatul/how-capacity-rules-and-waitlist-work-for-oracle-learning-course-offerings.html), [Frappe HR 급여 구조](https://docs.frappe.io/hr/salary-structure), [Frappe HR 평가 기간](https://docs.frappe.io/hr/appraisal-cycle)

## 업무별 대조

Vibe HR 커밋 `e6dac36`에서 `frontend/src/app` 아래 인사 업무 8개 디렉터리의 `page.tsx`를 확인했다. 아래 숫자는 비교할 원본 화면 수다. AX는 한 화면 안의 탭과 역할별 조회를 사용하므로 숫자만으로 이관 여부를 판단할 수 없다.

| 원본 영역 | 화면 수 | AX에서 확인할 진입점 | 원본과 남아 있는 차이 |
| --- | ---: | --- | --- |
| hr | 17 | `/employees`, `/my-profile`, `/personnel`, `/hr-register`, `/recruiting`, `/retirement`, `/severance` | 인사카드, 발령, 입사/퇴직 처리, 일반 퇴직금의 세전 산정/재산정/확정을 연결했다. 퇴직소득세와 실제 지급은 후속이다. |
| hri | 6 | `/my-requests`, `/approvals`, `/payroll` | 신청, 결재, 본인 명세를 지원한다. 업무 담당자가 양식 유형 자체를 정의하는 범용 양식 기준은 후속이다. |
| org | 9 | `/org-master`, `/hr-register` | 법인 원장, 기준일별 부서 소속 법인, 예약 변경/취소와 발령 전후 소속을 확인할 수 있다. 부서 신설/이름 변경/이동/폐지와 사원 이동을 묶은 조직개편안을 검토 후 예약/취소하고 기준일 조직도를 조회한다([조직개편안](hr/REORGANIZATION.md)). 조직 유형은 후속이다. |
| pap | 3 | `/performance` | 평가 대상/평가자 지정, 제출, HR 확정, 본인 결과를 지원한다. 복수 평가자 결과 조정은 후속이다. |
| payroll | 13 | `/pay-profiles`, `/payroll`, `/finance` | 효력일별 기본급, 월중 안분 검토, 조직별 지급일정, 지급/공제 항목, 변동액 입력, 급여대장/전표, 지급 대사, 국세청 지급일별 간이세액 조회, 보험별 근로자 부담 고지와 환급분의 급여 반영을 지원한다. 사원 과세 프로필, 급여 항목 그룹, 급여별 계정 매핑 관리, 퇴직급여 항목 규칙은 후속이다. |
| tim | 12 | `/my-profile`의 개인/소속 근태, `/leave` | 타각, 휴일 기준, 정정, 주간 집계, 월 마감, 휴가 결재/이월, 선택/탄력근로 기간 정산과 증빙 기반 법정 연차 발생/사용을 연결했다. 연차 사용촉진과 자정 경계 교대근무 귀속은 후속이다. |
| tra | 8 | `/training`, `/my-requests`, `/approvals` | 과정/회차, 신청과 승인 이력, 필수교육 배정/이수는 연결했다. 사이버교육 수료 업로드와 학습 기간 연동은 후속이다. |
| wel | 3 | `/benefits`, `/payroll` | 1회 또는 월/연간 누적 한도, 본인 신청/회수, 담당자의 부분 승인과 급여 반영을 연결했다. 항목별 외부 지급기관 정산은 별도 업무다. |

| 업무 | AX에서 연결한 작업 | 확장할 범위 |
| --- | --- | --- |
| 인사/조직 | 사원 원장과 내 인사정보, 법인과 기준일별 부서 소속, 조직 트리, 직급/직책/사유, 발령 전후 조회, 조직개편안 일괄 예약과 기준일 조직도 | 발령 다건 승인, 직접 수정한 부서의 과거 시점 복원 |
| 채용/퇴직 | 공고부터 지원/면접/합격/입사, 퇴직 체크리스트와 사원/계정 상태 반영, 일반 퇴직금 세전 산정/확정 | 외부 채용 연동, 예약 입사, DB/DC 연금 대사, 퇴직소득세와 실제 지급 |
| 인사기록/평가 | 경력 등 인사카드와 민감정보별 권한, 평가 기준/기간/평가자 배정, 제출과 확정 | 외부 증빙 발급, 다면 평가와 조직별 조정 |
| 근태/휴가 | 실시간 타각, 기본 주간 근무표, 조직 휴무일/대체근무일, 정정/마감, 연도별 휴가 정책과 부여/예약/차감/연도 이월, 근무/휴게 구간 대조, 선택/탄력근로 계획과 기간 정산, 급여 귀속월 근거, 법정 연차 미리보기와 승인 부여/기간별 차감, 국가 공휴일 일괄 반영(2026/2027 데이터셋) | 자정 경계 교대 계획, 사용촉진 및 미사용수당. [연차 산정 범위](attendance/LEAVE_ACCRUAL.md), [국가 공휴일](attendance/NATIONAL_HOLIDAYS.md), [근로시간제 설계](attendance/WORK_TIME.md) |
| 급여/복리후생 | 지급/공제 항목, 마감 근태와 월/연 한도와 1회 기준으로 신청/회수할 수 있는 복리후생을 검토해 월 급여 확정, 최대 20명 검토본 일괄 확정, 본인 명세, 회계 전기, 귀속월/조직별 지급 대사표, 국내 거주자 주된 근무지 정기급여의 국세청 간이세액 조회와 공제 반영, 사회보험별 예상액 대조와 공단 고지/소급분 반영 | 지방소득세, 공단 고지 파일 자동 수집, 상여/일용 등 예외, 연말정산, 퇴직소득세, 은행 이체. [간이세액 지원 범위](payroll/WITHHOLDING.md) |
| 교육 | 과정/회차/모집 정원, 교육 신청과 기존 결재, 본인 승인 이력, 조직별 필수교육 배정과 이수 근거 확인 | 입사/전보 시 추가 배정과 정기 갱신, 이러닝 수료 연동 |
| 구매/채무 | 구매 요청과 결재, 발주, 수량 입고, 입고 기반 매입 청구 및 지급/부분 반제, 평가 개시 조직의 미청구매입 상계 | 공급사 견적 비교, 반품/세금계산서, 외화, 합산 지급 |
| 영업/채권 | 거래처, 담당자별 기회, 견적/수주/부분 납품/부분 청구, 품목별 잔량과 관련 문서, 원출고 LOT/원가 반품, 원청구 크레딧 발행/배부/환불, 수납/잔액 | 교환품 재납품 지시, 가격표/세금계산서 |
| 재고/제조/MES | 품목/창고/BOM, 자재 수불, 수주/수동 수요의 다단계 BOM 전개, 반제품 가용량과 원자재 부족량, 작업지시, 공정별 작업카드, 완제품 실적, 작업표준을 복사하는 현장 배포와 단말 실행(로트 투입, 양품/불량, 정지 사유), 설비 효율 [MES](manufacturing/MES.md), 품질 검사, 개시 조직의 이동평균 재고평가/재료비 집계/납품원가 전기와 원출고 평가액 기준의 반품, 품목별 로트 개시/수불과 생산/납품의 양방향 추적, 부적합 격리와 재작업/재검사/폐기/특채 [부적합 처리](manufacturing/NONCONFORMANCE.md) | 공정별 소요시간을 고려한 일정 계획, 설비 신호 자동 수집, 공정 중첩 진행과 부분 입고, 개체별 일련번호, 가공비/간접비 배부, 재작업 가공비와 공정 |
| 외주/설비 | 외주 발주, 수탁 창고로 자재 지급, 부분 입고, 보전 일정/서비스 접수와 실적/완료 | 외주 가공비 정산, 수리비 자본화 |
| 재무/자산 | 계정과목, 복식 전표, 원장/시산표/재무제표, AP/AR, 회계 월 검토/확정, 자산 취득/정액상각/매각/폐기 및 손익 전기, 원화 은행 거래와 전기 원장의 일대일 대사 | 세무 신고, 다법인/복수통화, 은행 파일 자동 수집/분할 매칭, 외상 자산 매각과 처분 역분개 |
| 프로젝트 | 프로젝트/책임자/예산, 작업과 투입시간, 노무원가 | 구매비/간접비/청구 전표와 프로젝트별 손익 대사 |

회계의 차변/대변, 재고의 수량, HR의 귀속월은 각자 원장에 보존한다. 연결 거래는 원천 문서 ID와 재전송 키로 중복을 차단한다. 단일 원화 장부와 조직별 재고를 전제로 회계 권한, HR 급여 권한, 생산담당 및 영업담당 권한을 분리한다. 대표 흐름을 운영 전체와 같은 범위로 해석하지 않는다. [ERPNext 회계](https://docs.frappe.io/erpnext/accounting), [작업지시](https://docs.frappe.io/erpnext/work-order), [외주가공](https://docs.frappe.io/erpnext/subcontracting), [고정자산 정액상각](https://docs.frappe.io/erpnext/asset-depreciation), [프로젝트 원가](https://docs.frappe.io/erpnext/project-costing)

필수교육은 Vibe HR의 대상 생성과 Oracle Learning의 대상, 기한, 실제 이수일 구분을 참고했다. AX에서는 조직 직접 소속 재직자에게 배정한 시점의 대상 명단을 보존한다. 교육 신청 승인 후에도 담당자가 이수일과 근거를 기록해야 이수 인원에 포함된다. [Vibe HR 대상 생성](../../vibe-hr/backend-rust/src/training/generate.rs), [Oracle Learning 배정](https://docs.oracle.com/en/cloud/saas/talent-management/famla/create-and-manage-learning-assignments.html), [은행 대사 구현 범위](FINANCE_BANK_RECONCILIATION.md)

법인 소속은 부서 단위로 최초 배정일과 이후 변경일을 저장한다. 기준일 조회는 그날 유효한 법인 ID를 현재 법인명으로 표시한다. 미래 변경은 실제 적용 전 취소할 수 있고, 취소된 이력과 사유도 남는다. 법인별 회계 장부 분리와 과거 법인 명칭/부서 계층 복원은 별도 업무다.

사회보험 예상액은 2025년과 2026년의 일반 근로자 부담분을 비교하는 용도다. 급여에는 담당자가 확인한 보험별 고지 버전과 귀속월, 과거월 정산액을 반영하고 지급 대사 시 예수금 순액을 확인한다. [사회보험 기준과 경계값](payroll/SOCIAL_INSURANCE.md)

고정자산 처분은 원화로 전액 입금된 매각과 폐기를 지원한다. 처분일까지 도래한 월말 정액상각을 먼저 전기하고, 자산 취득원가와 상각누계를 장부에서 제거한다. 순매각대금과 별도 입력한 부가세를 구분해 입금액과 처분손익을 대사한다. 세금계산서 발행, 외상 매각, 일할 상각, 처분 역분개는 후속 범위다. [ERPNext 자산 매각](https://docs.frappe.io/erpnext/selling-an-asset), [ERPNext 자산 폐기](https://docs.frappe.io/erpnext/scrapping-an-asset)

복리후생 반복 예산은 서울 기준 신청일의 달이나 연도로 집계한다. 대기 중에는 신청액을 예약하고 승인 후에는 승인액만 사용한다. 1회 정책의 기존 승인/회수 이력은 그대로 유지한다.

퇴직금 확정은 일반 퇴직금제도의 세전 금액과 근거를 고정한다. 실제 지급과 세금 신고는 별도다. [퇴직금 산정 범위](payroll/SEVERANCE.md)

기본급 원장은 변경 효력일과 증빙을 보존한다. 전환 전의 월급을 과거 지급 근거로 추정하지 않는다. 월중 변경은 재직 달력일수로 계산한 후보와 담당자의 확정 금액/근거를 함께 보존한다. 지급일은 당월/익월의 지정일 또는 말일에 조직 근무달력의 근무일 보정을 적용해 추천하며 실제 지급일은 담당자가 확인한다. [Vibe HR 지급일정](../../vibe-hr/frontend/src/components/payroll/pay-payment-schedule-manager.tsx), [Frappe HR 급여 구조 배정](https://docs.frappe.io/hr/how-to-process-payroll-in-frappehr)

실물 반품은 반품일의 재고만 복귀하고 기청구 반품의 별도 크레딧이 매출과 채권을 조정한다. 원청구의 실제 수납액은 유지한다. 미배부 크레딧을 동일 고객 청구에 배부하거나 은행으로 환불할 수 있고, 일반 반품은 새로운 납품 의무를 만들지 않는다. [ERPNext 반품](https://docs.frappe.io/erpnext/sales-return), [크레딧 배부](https://docs.frappe.io/erpnext/allocating-credit-note-and-payment)


사원 과세 프로필, 지방소득세 특별징수, 급여 항목별 계정 매핑은 지원 범위와 근거를 [과세 프로필과 지방소득세](payroll/LOCAL_INCOME_TAX.md)에 둔다. 위 표의 해당 후속 표기보다 이 문서가 우선한다.
