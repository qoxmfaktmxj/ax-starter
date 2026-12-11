# 로컬 관리자 HR, ERP 업무 화면

로컬 포털에 가상 사원, 거래처, 품목을 등록한 뒤 웹에서 캡처했다.

| 업무 | 화면에서 확인할 내용 |
| --- | --- |
| [인사 기준/발령](hr-register.png) | 직급, 직책, 발령 사유와 발령 업무 |
| [복리후생](benefits.png) | 지원 정책과 신청 관리 |
| [급여](payroll.png) | E007의 10월 마감 근태를 기준으로 계산한 급여 검토본 |
| [재무회계](finance.png) | 원화 장부와 재무제표 |
| [생산/MES](manufacturing.png) | 품목, 작업지시, 공정 실적과 재고 |
| [영업](sales.png) | 완제품 4개 납품 후 300,000원 청구 |

조직별 필수교육에 가상조직A 재직자 11명을 배정한 뒤 E007의 수료 근거를 기록했다. [웹 관리자](training-web.png)에서는 1/11명, [Windows 앱](training-windows.png)과 [설치형 PWA](training-pwa.png)의 직원 계정에서는 본인 1/1명을 확인할 수 있다. PWA는 Windows Chrome 독립 창에서 390x844 터치 화면으로 확인했다.

[은행 대사 화면](bank-reconciliation.png)에서는 2025년 1월 1일 검사장비 취득 전표의 100,000원 출금과 1월 2일 은행 거래를 연결했다. 1월 말 미대사 순차이는 0원이다.

- [다단계 생산계획](multilevel-plan.png)에서 제어반 2대에 들어가는 제어 유닛 4개 중 보유 재고 1개를 차감했다. 유닛 3개 생산에 배선 하네스 9개가 필요하고 창고에 있는 5개를 제외한 부족량은 4개다.
- 재고 평가의 [웹](inventory-valuation.png), [Windows 앱](valuation-windows.png), [설치형 PWA](valuation-pwa.png) 화면은 기존 운영 자료와 분리한 가상 원가검증실의 장부다. 센서 기판 10개를 1,300원에 취득하고 모듈 2개에 520원을 배부했다. 한 개를 판매한 뒤 기판 780원과 남은 모듈 260원을 합한 장부가는 1,040원이다.
- 정기급여 간이세액의 지급일을 바꿔 각 버전의 금액과 공식 출처를 확인했다. [웹](withholding-web.png), [Windows 앱](withholding-windows.png), [설치형 PWA](withholding-pwa.png)

- E007의 선택근로 기간을 2025년 4월 28일부터 5월 4일까지 배정했다. 실제 근무는 4월 480분, 5월 480분이며 기간 확정 후 본인 계정에서 월을 전환했다. [웹](work-regime-web.png), [Windows 앱](work-regime-windows.png), [설치형 PWA](work-regime-pwa.png)
- 통신 기판 10개 중 6개를 사용해 통신 카드 3개를 생산하고 그중 2개를 납품했다. 양방향 추적에서 원료/완제품 로트와 납품 문서를 대조했다. [웹](lot-trace-web.png), [Windows 앱](lot-trace-windows.png), [설치형 PWA](lot-trace-pwa.png)
- [선택근로의 의무시간대 이탈](work-regime-reviewed.png)에서 직원은 11:17부터 11:18까지 발생한 실제 공백과 기간 확정 상태를 확인한다. 급여 검토 메모는 담당자 화면에서만 조회한다.

- E007의 2026-08-15 발생 연차 7,200분은 2027-08-14까지 유효하다. 다음 해 1월에 120분을 예약한 뒤 남은 7,080분을 확인했다. [웹](leave-entitlement-web.png), [Windows 앱](leave-entitlement-windows.png), [설치형 PWA](leave-entitlement-pwa.png)
- 2026년 9월 고지와 소급 환급을 반영한 E007의 급여 명세다. 총지급 3,070,000원, 순공제 74,340원, 실지급 2,995,660원이다. [웹](social-insurance-web.png), [Windows 앱](social-insurance-windows.png), [설치형 PWA](social-insurance-pwa.png)
- 장부가 55,000원인 가상 광학검사기를 순매각대금 70,000원과 별도 확인한 부가세 7,000원에 매각했다. 재무 담당자는 15,000원 이익과 원장 전표를 대조할 수 있다. [웹](asset-disposal-web.png), [Windows 앱](asset-disposal-windows.png), [설치형 PWA](asset-disposal-pwa.png)

- 가상 사원의 근속 1,080일과 평균임금 산정기간 92일을 대조해 일반 퇴직금 7,868,434원을 확정했다. [웹](severance-web.png), [Windows 앱](severance-windows.png), [설치형 PWA](severance-pwa.png)
- 제어카드 10개 수주를 4개와 3개로 나눠 납품했다. 청구는 각각 1개, 3개, 2개로 총 1,200원이며 미납 3개와 납품 후 미청구 1개가 남는다. [웹](partial-sales-web.png), [Windows 앱](partial-sales-windows.png), [설치형 PWA](partial-sales-pwa.png)
- 월 100,000원 도서비 한도에 60,000원 신청/40,000원 부분 승인 후 20,000원을 추가 신청했다. 직원 화면에는 심사 중 20,000원, 승인 누계 40,000원, 신청 가능 잔액 40,000원이 표시된다. [웹](benefit-budget-web.png), [Windows 앱](benefit-budget-windows.png), [설치형 PWA](benefit-budget-pwa.png)

- E007의 2027년 1월 기본급은 10일까지 3,070,000원, 11일부터 4,000,000원이다. 월중 안분 후보 3,700,000원과 추천 지급일 2027-02-26을 대조했다. [웹](pay-profile-web.png), [Windows 앱](pay-profile-windows.png), [설치형 PWA](pay-profile-pwa.png)
- 원가 합계 100원인 기판 3개를 출고하고 두 차례에 걸쳐 한 개씩 반품해 재고 2개/67원이 복귀했다. [웹](stock-return-web.png), [Windows 앱](stock-return-windows.png), [설치형 PWA](stock-return-pwa.png)
- 기청구 반품의 크레딧 100원에서 미수 50원을 반제하고 잔여 50원을 환불했다. 원래 수납한 150원은 별도 이력으로 유지된다. [웹](sales-credit-web.png), [Windows 앱](sales-credit-windows.png), [설치형 PWA](sales-credit-pwa.png)
