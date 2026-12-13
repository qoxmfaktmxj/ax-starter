# wave8 실제 화면 기록 (2026-12-11)

로컬 데모 포털 `http://localhost:3190`(Compose 프로젝트 `ax-platform-pilot`, migrations 0029-0033 적용)에서 가상 데이터로 신규 기능 4개를 세 환경에서 확인한 화면이다.

- 웹: Chrome 1440x900
- Windows: `ax-workspace.exe`(WebView2) 1152x736
- PWA: localhost:3190에서 설치한 독립 실행 창, 390x844 터치 에뮬레이션(실행 후 제거)

데이터는 웹 실행에서 한 번 만들고, Windows와 PWA는 같은 기록을 로그인 후 조회했다. 모든 화면은 `document.documentElement.scrollWidth <= innerWidth`(가로 페이지 스크롤 없음)를 확인했고, 표에 적은 숫자가 뷰포트와 스크롤 영역 안에 실제로 그려졌는지 확인한 뒤 뷰포트만 캡처했다. 스크립트는 `output/wave8/`(git 제외)에 있다.

## 1. 퇴직소득세와 퇴직금 지급 전표 (`/severance`)

기존 확정 건(QA-SEV-26, 2017-09-15 퇴직, 세전 7,868,434원)은 2023-01-01 전 퇴직이라 자동 산정 범위가 아니어서 지급 확정 버튼이 비활성이다. 그래서 같은 세전액이 나오도록 새 가상 퇴직 건을 API로 만들었다(입사 2023-03-02, 마지막 재직일 2026-01-15, 귀속 임금 1,220,000 / 2,440,000 / 2,425,019 / 1,220,000원, 상여 4,000,000원, 연차수당 300,000원). 지급 확정은 화면에서 했다.

| 환경 | 계정 | 데이터 | 화면의 숫자 | 이미지 |
| --- | --- | --- | --- | --- |
| 웹 | hr-admin | QA-SEV-26 / 가상퇴직정산사원 (2017 퇴직) | 퇴직소득금액 7,868,434, 검토 항목 "2023년 1월 1일 전 퇴직분은 퇴직소득세 자동 산정 범위가 아닙니다." | [web-severance-0-legacy-review](web-severance-0-legacy-review.png) |
| 웹 | hr-admin | QA-SEVTAX-W8 / 가상퇴직세검증사원, 지급일 2026-12-11, IRP 3,000,000, 증빙 "가상 IRP 계좌 이전 확인서 W8-001" | 전표 JV-00000030, 근속 35개월/3년, 환산급여 19,473,736, 공제 14,884,241, 과세표준 4,589,495, 산출세액 68,842, 지방소득세 6,884, 이연 26,247/2,624, 원천징수 42,590/4,250, 현금 4,821,594 | [web-severance-2-settled](web-severance-2-settled.png) |
| Windows | hr-admin | 같은 건 | 위와 같음 | [windows-severance-2-settled](windows-severance-2-settled.png) |
| PWA | hr-admin | 같은 건 | 위와 같음 | [pwa-severance-2-settled](pwa-severance-2-settled.png) |

전표 JV-00000030(2026-12-11): 5110 퇴직급여 차변 7,868,434 / 2300 예수금 대변 46,840 / 2210 미지급퇴직금 대변 4,821,594 / 2220 퇴직연금 이전 미지급금 대변 3,000,000. 금액은 [SEVERANCE_TAX.md](../../payroll/SEVERANCE_TAX.md)의 제품 가상 사례와 같다. 지급 확정 전 미리보기 화면은 재촬영 과정에서 파일을 지워 남아 있지 않다(같은 숫자가 확정 화면에 있다).

## 2. 매출 세금계산서 (`/sales-tax-invoices`)

가상 원가검증실(QA_COST_26)의 청구 SI-00000027(공급가액 200원, 2개 x 100원)과 반품 크레딧 JV-00000028(100원)을 사용했다. sales-manager는 조직 범위가 가상조직A라서 이 조직을 조회할 수 없어 admin으로 처리했다.

| 환경 | 계정 | 데이터 | 화면의 숫자 | 이미지 |
| --- | --- | --- | --- | --- |
| 웹 | admin | SI-00000027, 공급받는자 9990000001 / 가상 반품 거래처 / 가상 대표 / 가상시 검증로 8 | 작성 전 미발행, 공급가액 200 | [web-sales-1-create](web-sales-1-create.png) |
| 웹 | admin | 당초분 TI-00000001 발행 후 환입 수정 작성 | 불일치, 공급가액 차이 100 / 부가세 차이 10, 크레딧 2026-12-11 / 100 KRW | [web-sales-2-amend](web-sales-2-amend.png) |
| 웹 | admin | TI-00000001(당초), TI-00000002(환입) 모두 발행 | 기대 공급가액 100 / 기대 부가세 10, 대사 일치, 차이 0/0 | [web-sales-3-reconciled](web-sales-3-reconciled.png) |
| 웹 | admin | 같은 청구, 표를 오른쪽으로 스크롤 | 청구 행 발행 100/10 일치, 세금계산서 200/20/220, -100/-10/-110 | [web-sales-3b-amounts](web-sales-3b-amounts.png) |
| 웹 | admin | TI-00000002 상세 | 당초 작성일자 2026-12-11, 발행(전송 대기) | [web-sales-4-amend-detail](web-sales-4-amend-detail.png) |
| 웹 | admin | 미발행/불일치 청구만 보기 | SI-00000022/21/20/10 미발행 | [web-sales-5-mismatch-filter](web-sales-5-mismatch-filter.png) |
| Windows | admin | 같은 기록 | 일치, 20/220, -10/-110 | [3](windows-sales-3-reconciled.png), [3b](windows-sales-3b-amounts.png), [4](windows-sales-4-amend-detail.png), [5](windows-sales-5-mismatch-filter.png) |
| PWA | admin | 같은 기록 | 일치, 20/220, -10/-110 | [3](pwa-sales-3-reconciled.png), [3b](pwa-sales-3b-amounts.png), [4](pwa-sales-4-amend-detail.png), [5](pwa-sales-5-mismatch-filter.png) |

## 3. 조직개편안과 기준일 조직도 (`/org-master`)

개편안 "가상 검증팀 신설 개편안 W8", 효력일 2027-01-01, 발령 사유 "부서 이동", 변경 3건: 신설 QA-W8-VERIFY 가상 검증팀(상위 가상조직A), 가상 원가검증실 상위 이동(가상 검증팀 아래), 사원 이동 E013 가상사원13(가상조직B에서 가상 검증팀). 예약 확정 후 기준일 조직도를 확인했고 Worker 적용과 DB 날짜 변경은 하지 않았다. 마지막 PWA 실행에서 개편안을 취소해 현재 상태는 CANCELLED다.

| 환경 | 계정 | 데이터 | 화면의 숫자 | 이미지 |
| --- | --- | --- | --- | --- |
| 웹 | hr-admin | 작성 중 개편안 | 변경 3건 | [web-reorg-1-draft](web-reorg-1-draft.png) |
| 웹 | hr-admin | 임시저장 후 검토 | "검토 결과 예약할 수 있습니다.", 변경 전후 비교 3행 | [web-reorg-2-review](web-reorg-2-review.png) |
| 웹 | hr-admin | 효력일 전/후 조직도 | 후: 가상조직A 직접 12명 / 전체 14명, 가상 검증팀 직접 1명 / 전체 2명 | [web-reorg-2b-review-trees](web-reorg-2b-review-trees.png) |
| 웹 | hr-admin | 기준일 2026-12-31 | 가상조직A 12/12, 가상조직B 12/12, 가상 검증팀 없음 | [web-reorg-4-chart-before](web-reorg-4-chart-before.png) |
| 웹 | hr-admin | 기준일 2027-01-01(예약 상태) | 가상조직A 12/14, 가상 검증팀 1/2, 가상 원가검증실 1/1, 가상조직B 11/11 | [web-reorg-5-chart-after](web-reorg-5-chart-after.png) |
| 웹 | hr-admin | 취소 후 개편안 | 상태 취소, 변경 3건 | [web-reorg-6-cancelled](web-reorg-6-cancelled.png) |
| Windows | hr-admin | 예약 상태 | 2027-01-01 예약, 기준일 전후 조직도 같은 숫자 | [3](windows-reorg-3-confirmed.png), [4](windows-reorg-4-chart-before.png), [5](windows-reorg-5-chart-after.png) |
| PWA | hr-admin | 예약 상태 후 취소 | 같은 숫자, "조직개편안을 취소했습니다." | [3](pwa-reorg-3-confirmed.png), [4](pwa-reorg-4-chart-before.png), [5](pwa-reorg-5-chart-after.png), [6](pwa-reorg-6-cancelled.png) |

웹의 예약 상태 목록 화면은 취소 뒤 재실행에서 덮어써져 취소 화면(web-reorg-6)으로 이름을 바꿨고, web-reorg-4도 취소 뒤 다시 찍었다(2026-12-31 조직도는 예약 여부와 무관하게 같다). 예약 상태의 목록 화면은 Windows와 PWA의 3번 이미지에 있다.

## 4. MES 부적합 (`/nonconformance`, `/lot-trace`)

가상조직A(수량 조직, 평가 미개시)에 API로 품목 QA-NC8-R/P/F, 창고 QA-NC8-S/T, 격리 창고 QA-NC8-Q(부적합 격리 창고 표시), 완제품 로트 추적 개시, 소재 10/보수 자재 5 입고, BOM, 작업지시 QA-NC8-WO, 생산 10개(로트 W8-L1), 품질 기준 QA-NC8-QC, 외관 부적합 검사를 만들었다. 부적합 등록과 처리는 화면에서 했다.

| 환경 | 계정 | 데이터 | 화면의 숫자 | 이미지 |
| --- | --- | --- | --- | --- |
| 웹 | production-manager | 부적합 QA-NC8-001 등록(W8-L1, 완제품창고에서 격리창고로 4개) | 로트 W8-L1 / 10 | [web-nc-1-create](web-nc-1-create.png) |
| 웹 | production-manager | 재작업 2개(RW1, 보수 자재 1개 투입) | 미처리 수량 4 | [web-nc-2-rework](web-nc-2-rework.png) |
| 웹 | production-manager | 재작업, 폐기 1개, 재검사 합격 후 | 격리 4 / 미처리 1, 처리 대기 | [web-nc-3-detail](web-nc-3-detail.png) |
| 웹 | production-manager | 처리 이력 | 재작업 RW1 2개 재검사 합격 / W8-L1-RW1, 폐기 1개 완료 | [web-nc-4-history](web-nc-4-history.png) |
| 웹 | production-manager | 부적합 목록 | QA-NC8-001, 격리 4 | [web-nc-5-list](web-nc-5-list.png) |
| 웹 | production-manager | 로트 추적 W8-L1 품질 이력 | 부적합 격리 4, 재작업 2, 폐기 1, W8-L1-RW1 격리 해제 2, 재검사 합격 2 | [web-nc-6-lot-quality](web-nc-6-lot-quality.png) |
| Windows | production-manager | 같은 기록 | 위와 같음 | [3](windows-nc-3-detail.png), [4](windows-nc-4-history.png), [5](windows-nc-5-list.png), [6](windows-nc-6-lot-quality.png) |
| PWA | production-manager | 같은 기록 | 위와 같음(로트 번호는 말줄임) | [3](pwa-nc-3-detail.png), [4](pwa-nc-4-history.png), [5](pwa-nc-5-list.png), [6](pwa-nc-6-lot-quality.png) |

## 화면에서 발견한 문제

- 매출 세금계산서: `미발행/불일치 청구만 보기` 체크박스가 입력 칸 크기의 큰 사각형으로 그려지고 문구와 줄이 맞지 않는다. 1440px에서도 청구 대사 표의 반품 크레딧, 발행 공급가액, 대사 상태 열과 세금계산서 표의 금액 열이 패널 밖에 있어 가로 스크롤해야 보인다. 상태 열은 "발행(전송 ...", 구분 열은 "환입 / TI-..."로 잘린다. 수정분이 모두 연결된 뒤에도 환입 사유와 빈 작성일자 칸이 남아 있다.
- 퇴직금: 직접 증빙으로 계산한 건은 `확정 급여 근거`에 "조회 결과가 없습니다."가 표시된다. 2023 이전 퇴직 건은 확인 체크박스가 활성인데 확정 버튼만 비활성이어서 이유를 검토 항목에서 찾아야 한다.
- 조직개편안: 취소된 개편안에도 "효력일 전날까지 예약을 취소할 수 있습니다." 안내가 남는다. 기준일 조직도를 볼 때 조회 전용이라고 안내하지만 옆의 `부서 등록` 양식은 그대로 입력할 수 있다.
- 부적합 관리: `부적합 격리` 양식과 `부적합 상세` 항목이 패널 왼쪽 안쪽 여백 없이 테두리에 붙어 있고, 1440px에서 품목/창고 선택 값이 잘린다. 목록의 부적합 코드도 "QA-NC8-..."로 잘린다. 재작업 자재 행의 `제거` 버튼이 열 너비 전체로 늘어난다.
- 로트 추적: `로트 수불 이력`의 원천 문서 열이 문서 번호 대신 UUID로 표시된다. 390px에서 로트 번호가 "W8-L1-R..."로 잘린다.
