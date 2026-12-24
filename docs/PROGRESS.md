# 구현 진행 기록

기준일: 2026-09-24. 상태: 계획의 로컬 가상 데이터 MVP P0 기능과 제한된 검증 완료. P1과 실제 운영 연결은 아래에 별도로 남긴다. 이 기록은 실행한 명령과 결과를 기준으로 한다.

## 2026-12-24 MES 기준정보와 현장 실행

성공 기준은 작업지시를 배포해 현장 단말에서 시작부터 완료까지 기록하고 입고하는 흐름이 [구현 기준서](superpowers/specs/2026-12-24-mes.md)의 AC01부터 AC12까지를 만족하고, 기존 재고/생산, 로트 추적, 설비보전의 동작이 유지되는 것이다. 사용 방법은 [MES](manufacturing/MES.md)에 있다.

- 기준정보를 먼저 두는 방식이 지금도 맞는지 공개 MES 8종, ISA-95, UNS/MQTT 구성과 대조했다. 모두 품목, 공정, 설비 식별자를 전제로 한다. 전사 MDM은 따로 만들지 않고 실행이 읽는 공정, 작업표준, 설비 연결, 불량/정지 사유, 근무조, 로트 채번만 추가했다. 품목, BOM, 라우팅, 설비는 기존 원장을 쓴다. 참고한 프로젝트의 코드는 가져오지 않았다.
- 배포할 때 작업표준을 복사하므로 기준정보를 고쳐도 배포한 작업은 바뀌지 않는다. 현장 기록은 덧붙이기만 하고 DB 트리거가 수정과 삭제를 막는다. 입고는 기존 재고 전기와 로트 계보를 쓰고, 고장 사유로 정지하면 설비보전에 접수한다.
- 마이그레이션 `0040_mes`, 서버 모듈 [crates/ops/src/mes](../crates/ops/src/mes/mod.rs), API 5개 경로, 화면 `/mes-master`, `/mes`, `/mes-terminal`을 추가했다. 새 역할 `PRODUCTION_OPERATOR`는 작업 현장 화면만 연다. 권한 벡터, 시드, 경로 기준표도 함께 고쳤다.
- [API 시험](../tests/api/mes.test.ts) 11건은 배포부터 입고까지의 수량과 로트 연결, 두 로트로 나눈 투입, 권한과 조직 범위, 멱등성과 버전 충돌, 동시 시작, 기록 취소, 전량 불량 마감, 설비 효율 계산을 확인한다. [브라우저 시험](../tests/e2e/mes.spec.ts) 4건은 키보드와 바코드 입력만으로 진행하는 흐름, 좁은 화면과 라이트/다크, 다른 단말의 변경과 세션 만료, 목록 찾기를 확인한다.
- 서버, 인수 기준, 화면을 나눠 독립 검토했다. 화면에서 네 가지를 고쳤다. 다른 단말이 작업을 시작해 목록 순서가 바뀌면 열어 둔 입력 창이 닫혔고, 세션이 끝나면 적던 값이 남지 않았고, 더 필요한 자재가 없어도 투입 수량에 0이 들어 있었고, 정지 시간이 모두 0분이면 막대 폭을 계산하지 못했다. 열린 작업지시가 한 쪽을 넘으면 찾기 어려워 `목록에서 찾기`를 추가했다.
- 작업지시 5,010건, 현장 기록 92,244건을 넣은 일회용 DB에서 `node output/mes-261224/volume/measure.mjs`로 조회를 8번씩 쟀다. 단말 조회는 약 15ms, 30일 설비 효율은 약 60ms여서 인덱스를 더 만들지 않았다.
- 브랜드 4종, 라이트/다크, 320/390/1100/1440px, 한국어와 영어로 캡처해 가로 넘침과 콘솔 오류가 없음을 확인했다. [작업 현장](../output/mes-261224/shots/terminal-job-1440-light-isu-ko.png), [390px 다크](../output/mes-261224/shots/terminal-job-390-dark-isu-ko.png), [생산 현황](../output/mes-261224/shots/mes-progress-1440-light-isu-ko.png), [설비 효율](../output/mes-261224/shots/mes-performance-1440-light-isu-ko.png), [작업표준](../output/mes-261224/shots/master-standard-1440-light-isu-ko.png)
- Rust 도구 환경에서 [pnpm check](../output/mes-261224/checks/check.log), [pnpm check:security](../output/mes-261224/checks/security.log), [pnpm storybook:build](../output/mes-261224/checks/storybook.log), 포털 빌드가 종료 코드 0이다. 단위 시험 [116건](../output/mes-261224/checks/unit.log), 일회용 DB의 Rust 시험 573건이 통과했다.
- `pwsh -File output/mes-261224/regress.ps1 run`의 독립 스택에서 `pnpm test:api` 69개 파일 917건([127](../output/mes-261224/regress/api-1.log), [174](../output/mes-261224/regress/api-2.log), [616](../output/mes-261224/regress/api-3.log)), `pnpm exec playwright test` 197건([66](../output/mes-261224/regress/e2e-1.log), [66](../output/mes-261224/regress/e2e-2.log), [65](../output/mes-261224/regress/e2e-3.log))이 통과했다. 브라우저 시험은 아래 재무회계 화면을 고친 뒤 `run -only e2e`로 다시 실행한 결과다.
- 전용 컨테이너, 네트워크, 볼륨, 이미지는 0개다. 실제 바코드 입력기와 현장 태블릿, Devices 단계, P1은 실행하지 않았다. 시드에는 MES 기준정보가 없어 새 DB에서는 안내 문서의 순서대로 등록한다.

## 2026-12-24 가로 넘침 검사와 재무회계 좁은 화면

성공 기준은 좁은 화면 시험이 실제로 넘친 화면에서 실패하고, 드러난 넘침을 고친 뒤 다른 화면의 배치가 그대로인 것이다.

- 기존 브라우저 시험 31개 파일 43곳은 `document.documentElement.scrollWidth`로 넘침을 쟀다. 업무 셸이 `html`과 `body`를 `overflow-x: clip`으로 자르므로 이 값은 늘 창 폭이다. 390px 화면에 2000px 요소를 넣어도 390이 나왔다. `document.body.scrollWidth`로 바꾸고 [코딩 컨벤션](CONVENTIONS.md)에 적었다.
- 바꾼 시험이 재무회계의 매출 크레딧에서 [실패했다](../output/mes-261224/regress/second/e2e-3.log). 390px에서 표가 본문을 784px까지 밀어내고, 잘린 부분은 옆으로 밀어 볼 수 없었다. 원장/시산표 보기도 같았다. 매출 크레딧 보기에서는 뒤쪽 메뉴 버튼도 화면 밖에 있었다. [수정 전](../output/mes-261224/shots/finance-credit-390-before.png), [수정 후](../output/mes-261224/shots/finance-credit-390-after.png)
- 원인은 화면 본문의 공통 배치인 `page.css`의 `.purchaseWorkspace`가 열 폭을 정하지 않은 것이다. 열을 `minmax(0, 1fr)`로 정했다. `finance.spec.ts`에 원장/시산표를 더해 [수정 전 실패](../output/mes-261224/checks/finance-red.log)와 [수정 후 통과](../output/mes-261224/checks/finance-green.log)를 확인했다.
- 역할 5개로 업무 화면의 보기와 폭(1440/1100/390/320px) 조합 436개에서 이 규칙을 켜고 끈 배치를 비교했다. 달라진 것은 위 두 보기의 390/320px뿐이다. 나머지 차이는 표의 가로 스크롤 막대가 나타나는 시점이며, 규칙을 바꾸지 않은 대조 실행에서도 나왔다. [비교](../output/mes-261224/checks/column-compare.log), [대조](../output/mes-261224/checks/column-control.log)

## 2026-12-24 인계 작업 재검증

성공 기준은 `f64564d`와 `c31a7e9`를 이어받아 변경을 독립 검토하고, 새 환경에서 전체 회귀를 다시 통과하는 것이다. 확인한 결함이 있으면 재현 시험과 함께 고친다.

- 서버와 화면 변경을 나눠 독립 검토하고 지적 16건을 코드와 대조했다. 고칠 결함은 없었다.
- 아래 `전체 코드 점검과 리팩토링`에 남겨 뒀다고 적은 `scripts/route-baseline.mjs`, `session-handoff.spec.ts`, 로그인 장면 자산, `receipt-reader` 서비스, 쓰지 않는 Rust 의존성은 `f64564d`에서 정리했다. 권고가 걸렸던 `mailparser`도 빠져 `pnpm check:security`가 통과한다.
- `pwsh -File output/takeover-261224/regress.ps1 run`의 독립 스택 6개에서 `pnpm test:api` 68개 파일 906건([127](../output/takeover-261224/api-1.log), [174](../output/takeover-261224/api-2.log), [605](../output/takeover-261224/api-3.log)), `pnpm exec playwright test` 193건([66](../output/takeover-261224/e2e-1.log), [63](../output/takeover-261224/e2e-2.log), [64](../output/takeover-261224/e2e-3.log))이 통과했다. Rust 시험 567건, 단위 시험 116건, `pnpm check`의 각 항목과 `pnpm storybook:build`도 통과했다.
- 전용 컨테이너, 네트워크, 볼륨은 0개다. Devices 단계, P1, 실기기는 실행하지 않았다.

## 2026-12-24 추가 교차 점검

성공 기준은 기존 정리 작업을 유지하고, 독립 검토와 코드 대조에서 확인한 인증/파일 정책, 중복 저장, API 검사, 화면 상태 문제를 회귀 시험으로 검증하는 것이다. 현재 Rust 서버와 포털 기준으로 보안 검사, 빌드, 단위/통합 시험, 브라우저 검사를 다시 실행한다.

- `origin/main`의 `22a854b`와 진행 중이던 리팩터링, 잔여 파일 정리를 별도 작업 트리에서 대조했다. 최초 MVP 계획의 Next 기반 명령 대신 현재 Rust, Vite, Caddy 구성을 사용했다. 로그인 정적 화면 시험은 유지하고 사용하지 않는 3D 장면과 이관 전용 도구, 메일 시험의 MailParser 의존성을 정리한 상태에서 검증했다.
- 인증은 [OIDC 규격](https://openid.net/specs/openid-connect-core-1_0.html#UserInfoResponse)에 맞춰 검증한 ID 토큰의 계정만 사용한다. 가입 차단 시 계정 유무를 조회하지 않고, 기기 연결은 대기 중인 요청만 한 번 결정한다. 기기 세션 조회에서 원문 토큰을 제외하고 세션 삭제에 실패하면 로그아웃 실패로 응답한다.
- 첨부 다운로드는 현재 프로필과 시험용 면제 근거를 재검사한다. 출력물 다운로드는 대상 목록, 소유 작업, 검사 상태와 삭제 여부를 확인한다. 재시도 대기 중인 출력은 조회에서 대기로 표시한다. 사원 일괄 저장, 재작업 자재는 UUID 대소문자를 달리한 중복을 차단하고 야간 근무 정정은 실제 퇴직일 이후 타각을 거부한다.
- API 비교 기록에서 인증 정보를 저장 전에 가리고 발급값 일치, 세션 DB 대조는 유지했다. `node scripts/route-coverage.mjs`가 기준표에 없던 채팅 POST/PUT, OIDC 콜백 POST를 검출했다. 기준표 반영 후 129개 경로 누락 0건이다.
- 사원 재조회 오류 시 이전 편집 대상이 남지 않는다. 입사일은 서울 날짜로 정하고, 출력 상태 조회 401/403/404에서 반복을 멈춘다. 일시 장애에서 회복하면 해당 안내만 지운다. 그리드에 이름을 지정하고 행 선택 칸에서 이전 셀 복사/붙여넣기를 차단했다. 채팅은 방 전환 시 초대 대상을 보존하고 로그아웃과 전송 중 세션 만료에 초안을 보호한다. 로그인 서버 장애와 비밀번호 오류를 구분한다.
- 수정 전 사본에서 `cargo test`의 인증과 첨부 회귀 시험, `pnpm test:api`의 관련 사례 5건, `pnpm exec playwright test`의 관련 사례 10건이 실패했다. SQLx 오프라인 캐시 갱신 중 병렬 예비 컴파일이 실패해 `cargo sqlx prepare --workspace -- --all-targets`를 완료한 후 다시 검증했다. Windows에서도 잠금 키 시험의 여러 줄 비교를 재현하도록 Rust 파일 줄바꿈을 LF로 고정했다.
- 격리 DB에서 `cargo test --workspace --locked --no-fail-fast` [567건](../output/review-261224-1716/rust.log), `pnpm test` [116건](../output/review-261224-1716/test-final.log) 통과. [pnpm check](../output/review-261224-1716/check-end.log), [pnpm check:security](../output/review-261224-1716/security.log), [pnpm build](../output/review-261224-1716/build-final.log), [pnpm storybook:build](../output/review-261224-1716/storybook-end.log) 모두 종료 코드 0. 새 보안 예외는 추가하지 않았다.
- `pnpm storybook --host 127.0.0.1 --port 6187`에서 [32개 조합](../output/review-261224-1716/story/checks.json)을 확인했다. 브랜드 4종, 라이트/다크, 390/1440px에서 그리드 이름, 선택과 해제, 이전/다음 키보드 이동, 페이지 경계, 정렬과 넘침을 검사했다. [일괄편집](../output/review-261224-1716/story/grid-isu-dark-390.png), [쪽 이동](../output/review-261224-1716/story/pages-isu-green-light-390.png)
- 격리 스택에서 `pnpm exec playwright test`를 3개로 나눠 [66건](../output/review-261224-1716/e1.log), [63건](../output/review-261224-1716/e2.log), [64건](../output/review-261224-1716/e3.log) 총 193건 통과. 조직 담당자가 Worker의 Excel 파일을 내려받아 선택 사원 한 명과 급여 열 제외를 확인했다.
- `pnpm test:api`도 별도 3개 스택에서 [127건](../output/review-261224-1716/a1.log), [174건](../output/review-261224-1716/a2.log), [605건](../output/review-261224-1716/a3.log) 총 68개 파일 906건 통과. [수정 전 실패 목록](../output/review-261224-1716/before.log)의 사례도 통과했다. 인증 기록 101건에서 확인한 비밀번호, 토큰과 세션 쿠키 원문은 0건이었다.
- 이번 검증에 사용한 `ax-rv*` 중 `261224-1716` 전용 프로젝트를 확인하고 `docker compose -p <이름> --profile test down --volumes --remove-orphans`와 참조가 없는 전용 이미지 제거 후 컨테이너, 볼륨, 네트워크, 이미지가 0개임을 확인했다.
- 운영 IdP/NAS, 실기기, P1 전체와 침투 시험은 실행하지 않았다.

## 2026-12-24 전체 코드 점검과 리팩토링

성공 기준은 Rust 서버, 화면, 시험, 문서를 전부 점검해 확인한 결함은 수정 전에 실패하는 시험으로 고치고, 중복 정리는 변경 전후의 API 응답과 화면 캡처가 같음을 확인하는 것이다.

- 인사/조직, 퇴직 관리, 채용/입사, 인사 기준/발령, 휴가 화면은 세션이 끝나면 일반 오류만 보여 줬다. 저장 중에 끝나면 입력을 둔 채 로그인할지 묻고, 조회 중에 끝나면 로그인으로 보낸다. 사원 출력은 응답을 잃은 뒤 다시 누르면 새 요청 번호를 보내 작업이 두 번 생길 수 있었다. 접수될 때까지 같은 번호를 쓴다. `session-expiry.spec.ts` 5건과 `employee-export.spec.ts` 1건이 수정 전에 실패하고 수정 뒤 통과했다. [수정 전](../output/audit-261224/red-t1t2.log), [수정 후](../output/audit-261224/green-t1t2.log)
- 메일 서버가 받은편지함 조회 중에 다른 메일의 읽음 표시 변경을 끼워 보내면 빈 행이 생겼다. UID와 봉투가 없는 응답은 건너뛴다. `inbox_ignores_unsolicited_flag_updates`가 수정 전에 실패하고 수정 뒤 통과했다.
- `02bb9f1`에서 빠진 부적합 API 시험의 평가 조직 사례(격리, 폐기, 재작업, 재검사 금액을 재고와 전표에 한 번씩 반영)를 되살렸다. 변경 전 서버에서도 통과한다.
- Rust crate마다 반복하던 명령 권한과 본문 검사, 트랜잭션 마무리, 시각/금액 표기, 경로 식별자 해석, ERP 조직 권한 조회, 파일 내려받기를 한 곳으로 모았다. 화면은 이전/다음 버튼을 [Pages](../packages/ui/workspace/Pages.tsx)로 모으고, 로트 배부와 검사 측정값 폼은 `apps/web/app` 루트로, 여러 화면이 쓰는 CSS는 `forms.css`로 옮겼다. 쓰지 않는 상태와 export도 지웠다. 코드는 약 700줄 줄었다. 컨벤션 기준선은 37건에서 22건, ESLint 예외는 78건에서 57건이 됐다.
- 눈에 보이는 변화는 네 가지다. ERP와 근로시간제 화면의 쪽 번호 `1`이 `1쪽`으로 바뀌었다. 회계 마감 확정과 채팅 보관 기간 변경은 브라우저 창 대신 앱 확인 창으로 묻는다. 위 다섯 화면에 세션 만료 창이 생겼다. 이 화면들은 서버가 JSON이 아닌 오류를 보내면 `요청을 처리하지 못했습니다.`로 안내한다. 채팅 보관 기간은 시험이 없어 `shared-chat.spec.ts`에 추가했다.
- `node output/audit-261224/api-diff-all.mjs`로 변경 전후 API 시험의 요청과 응답 기록 73개 모듈을 대조했다. 69개 모듈 4,897건이 일치했다. `command-handoff` 13,350건은 상태와 오류 문구가 모두 같고 시험이 붙인 무작위 코드와 그 해시만 다르다. `org-master`는 동시 요청 두 건 중 먼저 끝난 쪽이, 급여 지급 2개 모듈은 되살린 시험만큼 밀린 전표 번호가 다르다. [대조 결과](../output/audit-261224/api-diff/report.txt)
- 7개 계정의 화면을 폭 4종과 버튼을 누른 상태까지 538장 캡처해 변경 전과 비교했다. 다른 것은 기록이 쌓이는 감사 화면과, 변경 전끼리 비교해도 다른 사원관리의 1픽셀뿐이다. 시험 자료가 한 쪽을 넘지 않아 보이지 않는 이전/다음 버튼은 응답의 `hasNext`를 바꿔 84곳의 위치와 크기를 비교했다. [화면 비교](../output/audit-261224/shots-after.log)
- 빌드가 화면별로 CSS를 나누므로 공용 CSS를 옮기자 일부 화면에서 규칙의 순서가 바뀌었다. 빌드 결과의 규칙을 경로별로 대조해 찾고 선택자로 막았다. 주의할 점은 [코딩 컨벤션](CONVENTIONS.md)에 적었다.
- Rust 도구 환경에서 `pnpm check`의 모든 항목이 통과했다. `cargo test`는 일회용 DB에서 562건, `npx vitest run tests/unit --exclude '.claude/**'`는 134건이 통과했다. `pnpm storybook:build`가 통과했고 Pages는 브랜드 4종과 라이트/다크에서 확인했다.
- `pwsh -File output/audit-261224/regress.ps1 run`의 독립 스택 6개에서 `pnpm test:api` 68개 파일 905건(127, 174, 604), `pnpm exec playwright test` 179건(60, 62, 57)이 통과했다. 실패 0건, 기본 설정대로 session-handoff.spec.ts 1건을 건너뛰었다. 회귀 뒤에 되돌린 퇴직금 화면의 버튼은 `severance`, `session-expiry`, `shared-chat` 9건으로 다시 확인했다. [API 1](../output/audit-261224/api-1.log), [API 2](../output/audit-261224/api-2.log), [API 3](../output/audit-261224/api-3.log), [브라우저 1](../output/audit-261224/e2e-1.log), [브라우저 2](../output/audit-261224/e2e-2.log), [브라우저 3](../output/audit-261224/e2e-3.log), [재검사](../output/audit-261224/green-severance.log)
- `pnpm check:security`는 실패한다. 의존성은 바꾸지 않았고, 새로 공개된 `domutils` 3.2.2 권고 6건(높음 2, 보통 4)이 원인이다. 메일 e2e 시험만 쓰는 `mailparser`에 딸린 패키지라 배포물에는 없다. Rust 권고 검사 2건은 통과했다.
- 이관 뒤 어긋난 문서의 파일 경로와 설명을 고쳤다. 삭제나 설정 변경이 필요한 잔여물(`scripts/route-baseline.mjs`, `session-handoff.spec.ts`, 로그인 장면 자산, `receipt-reader` 서비스, 쓰지 않는 Rust 의존성)은 지우지 않았다.
- 전용 컨테이너, 네트워크, 볼륨, 이미지는 0개다. Devices 단계, P1, 실기기는 실행하지 않았다.

## 2026-12-22 표 디자인 통일

성공 기준은 DataGrid와 일반 table의 머리글, 본문, 하단, 선택 행이 모든 업무 화면에서 같은 토큰을 쓰고, 표의 구역이 브랜드 색 없이 구분되며, 기존 화면 동작이 유지되는 것이다.

- 수정 전 29개 화면을 측정했다. 머리글 글자 10.5, 13, 14px과 본문 12.25, 14px가 섞여 있었고, 줄무늬와 마우스를 올린 행, 선택 행의 색이 같았다. 인사 기준 화면은 공통 표를 쓰지 않아 테두리가 겹치고 페이지 이동이 없었다.
- 머리글은 중립면과 진한 아래 선, 하단은 더 옅은 중립면, 열은 세로선으로 나눈다. 브랜드 강조색은 선택 행의 배경과 왼쪽 선에만 쓴다. 토큰은 `packages/ui/semantic.css`로 모았고 기준은 [DESIGN.md](../DESIGN.md)의 표 구역 기준에 적었다. Carbon, Ant Design, AG Grid, SAP Horizon, Atlassian의 표 지침을 참고했다.
- 인사 기준/발령과 설비보전은 공통 `Table`을 쓴다. 재무, 고정자산, 감사, 급여, 사원관리의 화면별 표 재정의를 지웠다. 고정자산의 390px 넘침과 로트 추적의 검색 조건과 머리글이 맞닿던 간격을 고쳤다.
- Rust 도구 환경의 `pnpm check`와 `pnpm storybook:build`가 통과했다. `npx vitest run tests/unit --exclude '.claude/**'`는 18개 파일 134건이 통과했다. 제외 옵션 없이 실행한 `pnpm test`는 145개 파일 1,081건 중 9건이 실패했다. 실패한 파일은 모두 `.claude/worktrees`에 남은 예전 사본의 lock-inventory.test.ts이고, 이 저장소의 18개 파일에서는 실패가 없다.
- `pwsh -File output/grid-261222/regress.ps1`의 독립 스택 4개에서 `pnpm exec playwright test` 173건 중 171건 통과, 1건 건너뜀, 1건 실패였다. 실패한 appearance.spec.ts는 라이트에서 다크로 바뀌는 중간색을 머리글 색으로 읽었다. 시험에서 전환을 끄고 `appearance.spec.ts --repeat-each=3` 6건이 통과했다. 회귀 뒤에 바꾼 로트 추적 간격은 `lot-trace` 1건으로 다시 확인했다. [브라우저 1](../output/grid-261222/e2e-1.log), [브라우저 2](../output/grid-261222/e2e-2.log), [브라우저 3](../output/grid-261222/e2e-3.log), [브라우저 4](../output/grid-261222/e2e-4.log), [재검사](../output/grid-261222/appearance.log)
- 이수 블루 라이트/다크, 골드 라이트(기본 밀도), 그린 다크, 블랙 다크와 390px 화면을 캡처했다. [사원관리](../output/grid-261222/shots/after/employees-isu.light.compact.png), [인사 기준](../output/grid-261222/shots/after/hr-register-isu.light.compact.png), [다크](../output/grid-261222/shots/looks/finance-isu.dark.compact.png)
- 전용 컨테이너, 네트워크, 볼륨, 이미지는 0개다. 휴가, 급여, 조직 기준관리처럼 시험 데이터가 없는 화면의 표는 눈으로 확인하지 못했다. `pnpm test:api`, Rust 단위 시험, Devices 단계, P1, 실기기는 실행하지 않았다.

## 2026-12-22 보안 점검과 수정

성공 기준은 인증, 업무 권한, 브라우저와 데스크톱, 배포 설정을 점검해 확인된 문제를 고치고, 로그인과 퇴직, 설정 규칙은 수정 전에 실패하는 시험으로, 프록시는 실제 Caddy로 확인하는 것이다.

- 비밀번호 해시(1회 약 32MB)의 동시 실행을 서버 프로세스당 4건으로 제한했다. 수정 전 시험에서는 16건이 동시에 실행됐다.
- 비밀번호가 없는 SSO 전용 계정도 아이디 로그인에서 해시를 한 번 계산한다. 수정 전 최솟값은 없는 아이디 56ms, SSO 계정 6ms로 구별됐다.
- 사설망 HTTPS의 portal은 gateway가 전달한 접속 IP를 쓴다(`AX_TRUSTED_PROXIES`). 기본값은 127.0.0.1만 믿는다. Caddy 2.10.2 임시 컨테이너에서 gateway를 거친 요청과 portal에 직접 보낸 요청 모두 위조한 X-Forwarded-For 대신 실제 접속 IP가 전달됐다.
- `APP_ORIGIN`이 https이면 local/test 프로필도 세션 서명 비밀값의 길이와 기본값을 검사한다.
- 퇴직을 확정하면 연결 계정의 세션을 지운다. 퇴직자의 기존 세션 요청은 403 대신 401을 받는다.
- portal에서 `/openapi.json` 공개 경로를 없애고 `/api/*` 응답에 CSP를 추가했다. 엑셀 수식 방지에 줄바꿈으로 시작하는 값을 포함했다.
- 인사, 급여, 근태, 결재, 재무, 그룹웨어, Worker의 권한과 조직 범위 점검에서는 고칠 문제를 찾지 못했다. 코드 점검이며 외부 침투 시험은 아니다.
- `cargo test --workspace --locked --jobs 2 --no-fail-fast`는 일회용 DB에서 102개 묶음 561건, 단위 시험은 134건이 통과했다. `pnpm check`와 `pnpm check:security`도 통과했다. `pwsh -File output/security-261222/regress.ps1`의 독립 스택 4개에서 `pnpm test:api` 904건(220, 684), Playwright 172건(89, 83)이 통과했다. 실패 0건, 건너뜀 1건이다. [Rust](../output/security-261222/rust-workspace.log), [API 1](../output/security-261222/api-1.log), [API 2](../output/security-261222/api-2.log), [브라우저 1](../output/security-261222/e2e-1.log), [브라우저 2](../output/security-261222/e2e-2.log)
- 전용 컨테이너, 네트워크, 볼륨, 이미지는 0개다. 사설망 HTTPS 전체 스택 기동, 로그인 부하, Devices 단계, P1, 실기기는 검사하지 않았다.
- 남은 확인: 아이디 로그인은 IP당 60초에 30회다. 전 직원이 공인 IP 하나를 함께 쓰는 배포라면 이 제한을 먼저 조정해야 한다. 계정별 시도 제한은 없다.

## 2026-12-22 TS 규칙 정리와 화면 셸 통일

성공 기준은 Rust로 옮긴 뒤 화면이 쓰지 않는 TS 업무 규칙을 지우면서 검사 사례를 잃지 않고, 업무 화면의 메뉴와 조회 범위 조립을 한 곳으로 모으면서 이동 보호, 권한 안내, 문구를 유지하는 것이다.

- `packages/core`에서 서버 전용 규칙 13개와 벡터 생성기 4개를 지웠다. 단위 시험 7개 파일은 Rust 시험과 중복되어 지웠고 계약 검사는 남겼다. `document-number.ts`는 API 시험만 쓰므로 `tests/api`로 옮겼다. 지우기 전에 TS 단위 시험의 입력을 Rust 벡터와 대조해 빠진 42건(연차 15, 사회보험 26, 퇴직금 1)을 벡터에 추가했다. 벡터는 이제 고정값이다.
- 화면이 쓰는 `severance-tax.ts`는 유지하고 Rust 벡터 15건과 계산이 일치하는지 단위 시험으로 확인한다. 공휴일 연도 목록도 Rust 벡터의 연도와 대조한다.
- 업무 화면 13개와 `PageShell`이 [UserShell](../apps/web/app/UserShell.tsx)로 메뉴와 조회 범위를 채운다. 이탈 보호와 본문은 화면별 구현을 유지했다. 홈, 디자인 시스템, 채팅은 대상이 아니다. 화면 간 import 위반이 12건 줄어 컨벤션 기준선을 49건에서 37건으로 낮췄다.
- `pnpm typecheck`, `pnpm lint`, `pnpm architecture`(소스 260개), `pnpm format:check`, `pnpm api:check`(129개 경로 누락 0건), `pnpm build`가 통과했다. Rust 도구 환경에서 `pnpm check:rust`와 `cargo test -p ax-rules --locked`가 통과했다. 기존 SQLx 미사용 가능 쿼리 경고는 남아 있다. `npx vitest run tests/unit --exclude '.claude/**'`는 18개 파일 134건이 통과했다.
- `pwsh -File output/refactor-261222/regress.ps1`로 `test-clients.ps1` Web 단계와 같은 Compose 구성을 독립 스택 3개로 나눠 실행했다. `pnpm test:api` 68개 파일 904건, `pnpm exec playwright test --shard=1/2` 89건, `--shard=2/2` 82건이 통과했다. 실패 0건, 기본 설정대로 session-handoff.spec.ts 1건을 건너뛰었다. [API](../output/refactor-261222/api.log), [브라우저 1](../output/refactor-261222/e2e-1.log), [브라우저 2](../output/refactor-261222/e2e-2.log)
- 전용 프로젝트 `ax-shell-{api,e1,e2}-261222-db753e`의 컨테이너, 네트워크, 볼륨, 이미지는 각각 0개다. Devices 단계(Windows, PWA), P1, 실기기는 검사하지 않았다.
- origin/main의 보안 업데이트를 합친 뒤 `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm build`, Rust 도구 환경의 `pnpm check`, 단위 134건, `pnpm check:security`가 통과했다. `pwsh -File output/merge-261222/regress.ps1`로 독립 스택 4개에서 `pnpm test:api --shard=1/2` 220건, `--shard=2/2` 684건, `pnpm exec playwright test --shard=1/2` 89건, `--shard=2/2` 83건이 통과했다. 실패 0건, 건너뜀 1건이며 전용 자원은 모두 0개다. [API 1](../output/merge-261222/api-1.log), [API 2](../output/merge-261222/api-2.log), [브라우저 1](../output/merge-261222/e2e-1.log), [브라우저 2](../output/merge-261222/e2e-2.log)

## 2026-12-21 main 포털 병합

성공 기준은 origin/main의 보안 업데이트 99f61c4와 포털 변경 52e4733을 모두 보존하고 병합본의 빌드, 단위 테스트, 로그인과 메뉴 이동을 확인하는 것이다.

- `git merge --ff-only origin/main`, `git merge --no-ff --no-commit 52e4733`로 main에 병합했다. 충돌이 없었고 기록을 추가하기 전 트리가 `git merge-tree --write-tree origin/main HEAD`로 미리 확인한 b11ca7c와 일치했다.
- `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm build`, `pnpm storybook:build`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm architecture` 통과. `pnpm test` 25개 파일 206건이 통과했다.
- 격리 Compose ax-main-ui-261221-a4d5에서 `pnpm exec playwright test password-login.spec.ts employee-layout.spec.ts portal-navigation.spec.ts home-access.spec.ts workspace-system.spec.ts:11` 16건이 통과했다. 전용 이름을 확인하고 `docker compose -p ax-main-ui-261221-a4d5 -f compose.yaml -f compose.override.yaml -f deploy/compose/portal-test.yaml --profile test down --volumes --remove-orphans`와 참조가 없는 전용 이미지의 `docker image rm`을 실행했다. 남은 전용 컨테이너, 네트워크, 볼륨, 이미지 0개를 확인했다. 병합본에서 API와 브라우저 전체, Windows, 설치형 PWA, P1은 다시 실행하지 않았다.

## 2026-12-21 포털 UI 통합 검증

성공 기준은 이번 변경에 대해 정적 검사, 포털과 Storybook 빌드, 단위, API, 웹과 클라이언트 회귀를 확인하고 현재 작업 브랜치의 변경만 원격에 반영하는 것이다. 기존 인수인계 파일과 다른 작업 트리는 제외한다.

- `git fetch origin --prune` 후 작업 브랜치와 원격 추적 브랜치, origin/main의 시작 커밋은 모두 `2e3eee6`이다. `pnpm test --dir tests/unit`으로 현재 작업 트리 25개 파일 206건이 통과했다. `pnpm storybook:build`, Rust 도구 환경을 적용한 `pnpm check` 종료 0.
- 별도 Compose `ax-push-rust-261221-b7a94`의 test-db를 127.0.0.1 임의 포트에 열고 해당 DATABASE_URL, SQLX_OFFLINE=true, RUST_TEST_THREADS=4로 `cargo test --workspace --locked --jobs 2 --no-fail-fast`를 실행해 102개 묶음 556건이 통과했다. 전용 이름을 확인하고 `docker compose -p ax-push-rust-261221-b7a94 -f compose.yaml -f output/portal-push-261221/rust-db.yaml --profile test down --volumes --remove-orphans`로 정리했다. [Rust 결과](../output/portal-push-261221/rust.log)
- `./scripts/test-clients.ps1 -Stage All`의 `ax-check-web-da2b1a4917`에서 API 68개 파일 904건이 통과했다. 첫 Chromium 실행은 169건 통과, 1건 건너뜀, 사원관리 모바일 상세 이동 2건 실패로 종료했다. 앵커만 바뀔 때도 라우터의 이력 키가 바뀌어 본문이 다시 만들어졌다. 업무 본문과 미저장 확인이 같은 경로와 검색 조건을 기준으로 판단하도록 통일했다. 채팅은 방을 바꿔도 초안을 유지한다. [첫 실행](../output/portal-push-261221/all.log)
- `pnpm build` 후 격리 Compose `ax-nav-recheck-261221-87`에서 `pnpm exec playwright test employee-layout.spec.ts portal-navigation.spec.ts home-access.spec.ts` 8건이 통과했다. 상세 이동 후 원래 목록, 검색 결과와 체크 상태가 유지되는 검사도 추가했다. 수정 빌드로 `pnpm e2e --output=/app/output/full-browser` 전체를 재실행해 171건 통과, 실패 0건이다. 별도 Next/Rust 전환 환경이 필요한 session-handoff.spec.ts 1건은 기본 설정대로 건너뛰었다. 전용 자원 이름을 확인한 뒤 `docker compose -p ax-nav-recheck-261221-87 -f compose.yaml -f compose.override.yaml -f deploy/compose/portal-test.yaml --profile test down --volumes --remove-orphans`와 참조가 없는 전용 이미지의 `docker image rm`을 실행했다. [최종 브라우저 결과](../output/portal-push-261221/browser-final.log)
- `./scripts/test-clients.ps1 -Stage Devices`에서 Chrome 설치 정보 조회 실패가 두 번 발생했다. 설치 가능 여부를 검사한 로그인 페이지에서 설치 정보도 읽도록 시험을 맞추고 매니페스트 ID와 시작 URL이 모두 /인지 확인하는 검사를 추가했다. 제품 매니페스트는 유지했다. 최종 실행에서 WebView2 기기 코드 SSO, Windows 사원 저장과 알림, 모바일 터치, 오프라인과 재접속, 설치형 PWA 독립 창 390px의 사원 수정과 재조회가 통과했다. [클라이언트 결과](../output/portal-push-261221/devices-final.log)
- `docker ps -a`, `docker network ls`, `docker volume ls`, `docker image ls`로 위 3개 프로젝트와 기기 검사 프로젝트 ax-check-devices-6d74b74f20, ax-check-devices-61adea04b2, ax-check-devices-ad984610d3의 전용 자원이 각각 0개임을 확인했다. 실제 모바일 기기와 운영 계정은 사용하지 않았다.
- 두 수정 후 `pnpm test --dir tests/unit` 206건과 `pnpm check`가 다시 통과했다. API 경로 129개 누락 0건, 기존 컨벤션 기준선 49건, SQLx의 미사용 가능 쿼리 경고가 남아 있다. `git fetch origin`에서 origin/main의 별도 보안 업데이트 `99f61c4`를 확인했다. 이번 검증의 기준 커밋은 `2e3eee6`이다. [최종 코드 검사](../output/portal-push-261221/check-final.log)

## 2026-12-21 B안 메뉴와 입력창 포커스 적용

성공 기준은 메뉴와 컴포넌트 목록을 선택하면 테두리 없이 중립 배경과 굵은 글자로 표시하고, 키보드로 이동하면 배경과 글자의 명암을 반전하는 것이다. 입력, 선택, 여러 줄 입력에는 포커스 선과 옅은 배경, 3px 그림자를 적용한다. 오류, 읽기 전용, 비활성, 고대비, 표 편집 상태를 구별하고 브랜드 4종과 라이트/다크에서 검증한다.

- 이수 블루 라이트는 B안의 메뉴 배경 #006DA6과 입력 선 #0073AF를 사용한다. 다크는 흰 글자와 선택 배경 모두 구별되도록 키보드 포커스 배경을 #007DB8로 조정했다. 그리드 내부 편집과 강제 색상 모드는 기존 포커스 표시를 유지한다.
- `pnpm build`, Rust 도구 환경을 적용한 `pnpm check`, `pnpm storybook:build`가 통과했다. 기존 컨벤션 위반 49건을 유지했고 API 129개 경로의 누락은 0건이다. 기존 SQLx 미사용 가능 쿼리 경고는 남아 있다. `pnpm test --dir tests/unit`은 25개 파일 206건이 통과했다. 최종 테스트 수정 후 ESLint와 `pnpm typecheck`를 다시 통과했다.
- `pnpm storybook --port 6017 --host 127.0.0.1 --exact-port`의 첫 화면 대기가 시간 초과된 뒤 `node output/focus-b-261221/sb-recheck.cjs`로 4개 브랜드와 라이트/다크 8조합이 통과했다. 포커스 글자 대비는 최저 4.54:1, 입력 선 대비는 최저 4.38:1이다. [측정값](../output/focus-b-261221/sb-recheck.log)
- `node output/focus-b-261221/focus.cjs`와 `node output/focus-b-261221/show.cjs`에서 로컬 포털의 가상 권한을 사용해 메뉴, 컴포넌트, 입력, 선택, 320px, 강제 색상, 로그인과 대화상자 입력을 확인했다. [메뉴](../output/focus-b-261221/menu.png), [컴포넌트](../output/focus-b-261221/catalog.png), [입력](../output/focus-b-261221/input.png)
- 격리 Compose `ax-focus-261221-87`의 `pnpm exec playwright test`로 감사, 그리드, 상단과 모바일 메뉴, 로그인, 입력, 업무 탐색, 컴포넌트 관련 20건 중 19건이 처음에 통과했다. 나머지 1건은 0px 테두리의 보이지 않는 색까지 비교했고, 재검사에서 색상 전환 중간값을 읽었다. 테두리 두께 0px를 확인하고 색상 전환 완료 후 비교하도록 수정해 `pnpm exec playwright test workspace-system.spec.ts:11 --repeat-each=2`가 두 번 모두 통과했다. [첫 검사](../output/focus-b-261221/e2e.log), [반복 검사](../output/focus-b-261221/focus-check.log)
- 전용 자원을 확인하고 `docker compose -p ax-focus-261221-87 -f compose.yaml -f compose.override.yaml -f deploy/compose/portal-test.yaml --profile test down --volumes --remove-orphans`와 참조가 없는 전용 이미지의 `docker image rm`을 실행했다. 남은 전용 컨테이너, 네트워크, 볼륨, 이미지는 각각 0개다. 전체 E2E, P1, 실기기는 검사하지 않았다.

## 2026-12-21 메뉴와 입력 포커스 시안 검토

성공 기준은 현재 선택과 키보드 포커스가 겹치는 조건을 재현하고 외부 디자인 시스템의 사례와 비교할 수 있는 시안을 남기는 것이다. 제품 스타일은 변경하지 않는다.

- `node output/focus-study-261221/probe.cjs`로 로컬 포털의 가상 계정 메뉴와 입력 필드를 확인했다. 선택 테두리 1px에 키보드 포커스의 검정 외곽선 2px와 3px 그림자가 겹친다.
- [shadcn/ui](https://ui.shadcn.com/blocks/sidebar), [Atlassian](https://atlassian.design/components/focus-ring/examples), [W3C](https://www.w3.org/WAI/WCAG22/Understanding/focus-appearance), [Adobe Spectrum](https://spectrum.adobe.com/web/rsp/components/button)을 참고해 라이트 모드 시안을 비교했다. `node output/focus-study-261221/create.cjs`로 B안에 남은 기본 외곽선을 제거하고 클릭, Tab, Shift+Tab, Enter와 320px, 768px, 1144px 가로 넘침을 검사했다. [비교 이미지](../output/focus-study-261221/focus.png), [직접 조작](../output/focus-study-261221/focus.html)

## 2026-12-21 디자인 시스템 컴포넌트 목록

성공 기준은 화면 템플릿과 컴포넌트 탭에서 제목과 메뉴의 색상, 위치, 크기를 유지하고 컴포넌트 목록에도 현재 업무 링크와 같은 1px 테두리를 적용하는 것이다. PC와 모바일의 강조 띠를 없애고 예시 조작, 키보드, 브랜드와 명암별 대비를 확인한다.

- Rust 도구 환경을 적용한 `pnpm check` 종료 0. 컨벤션 기준선 49건 유지, API 129개 경로 누락 0건이다. 기존 SQLx 미사용 가능 쿼리 경고가 남아 있다.
- `node output/catalog-menu-261221/before.cjs`로 컴포넌트 탭에서만 공통 업무 스타일이 꺼지고 선택 항목에 3px 안쪽 그림자가 나타나는 것을 확인했다. 두 탭의 업무 스타일을 통일하고 목록의 한쪽 띠와 둥근 외곽 상자를 제거했다. 권한 확인 예시도 다른 예시와 같은 제목과 컴포넌트 이름을 표시한다.
- `pnpm build` 후 `node output/catalog-menu-261221/catalog.cjs`에서 4개 브랜드와 라이트/다크, 1440px와 320px의 예시 5개를 검사했다. 80개 조합에서 선택 항목과 업무 메뉴의 테두리, 글자색, 배경색, 굵기와 높이가 같았고 가로 넘침은 없었다. 두 탭의 제목 좌표도 일치했다. 로컬 포털에서 가상 권한 응답을 사용했다. [변경 전](../output/catalog-menu-261221/before.png), [라이트](../output/catalog-menu-261221/catalog-light.png), [다크](../output/catalog-menu-261221/catalog-dark.png), [320px](../output/catalog-menu-261221/mobile-light.png)
- 격리 Compose `ax-catalog-261221-83`에서 `pnpm exec playwright test workspace-system.spec.ts text-field.spec.ts status-badge.spec.ts` 13건이 통과했다. `pnpm test --dir tests/unit` 25개 파일 206건이 통과했다. 좁은 화면 안내 문구의 줄바꿈 보정 후 CSS Prettier 검사와 빌드, 80개 조합 검사를 다시 실행했다. `Invoke-WebRequest http://127.0.0.1:3190/`으로 현재 빌드가 제공되는 것을 확인했다. [브라우저 검사](../output/catalog-menu-261221/e2e.log)
- 전용 자원을 확인하고 `docker compose -p ax-catalog-261221-83 -f compose.yaml -f compose.override.yaml -f deploy/compose/portal-test.yaml --profile test down --volumes --remove-orphans`와 참조가 없는 전용 이미지의 `docker image rm`을 실행했다. 남은 전용 컨테이너, 네트워크, 볼륨, 이미지는 각각 0개다. 전체 E2E, P1과 실기기는 검사하지 않았다.

## 2026-12-21 업무 메뉴 본문 전환

성공 기준은 로그인한 포털에서 업무 메뉴와 홈을 이동할 때 문서를 다시 요청하지 않고 메뉴, 상단 바와 스크롤 위치를 유지하는 것이다. 본문은 경로마다 권한을 다시 확인하고 대기 중에는 이전 본문을 제거한다. 미저장 입력, 브라우저 이력, 새 탭, 로그인 만료와 접근 거부를 검증한다.

- 업무 메뉴, ISU 홈, 홈 바로가기, 교육 신청과 결재 간 이동을 포털 라우터에 연결했다. 첫 진입에는 권한 확인 전 메뉴를 가린다. 내부 이동에는 이미 표시된 메뉴와 상단 바를 유지하고 새 업무 응답으로 교체한다. 로그인, 로그아웃, 새 탭은 문서 이동을 유지한다.
- `pnpm build`, Rust 도구 환경을 적용한 `pnpm check` 종료 0. 소스 경계 274개, 컨벤션 2,551개 파일(기존 위반 49건), API 129개 경로 누락 0건이다. 기존 SQLx 미사용 가능 쿼리 경고가 남아 있다. `pnpm test --dir tests/unit` 25개 파일 206건이 통과했다. [검사 기록](../output/portal-nav-261221/check.log)
- 격리 Compose `ax-nav-261221-78`에서 `pnpm exec playwright test`로 메뉴와 홈 6건, 사원/신청/메일/구매 편집 보호 17건, 홈/채팅/인사정보/업무 탐색 등 22건이 통과했다. 교육 상신과 결재 이동까지 연결한 뒤 재빌드해 연속 선택, 뒤로/앞으로 이동, 403, 모바일, 키보드와 기존 메뉴 회귀를 포함한 14건이 통과했다. 실행 간 중복이 있다. [편집 보호](../output/portal-nav-261221/guard.log), [업무 화면](../output/portal-nav-261221/pages.log), [최종 재검사](../output/portal-nav-261221/final.log)
- `node /app/output/tour.cjs` 첫 실행이 초기 자리 표시를 읽어 실제 링크가 나타나도록 기다린 뒤 재검사했다. `node /app/output/roles.cjs`를 포함해 가상 계정 5개에서 서로 다른 메뉴 42개를 총 58회 열었다. 메뉴와 상단 바의 DOM 연결이 유지됐고 새 문서 요청과 페이지 오류는 0건이었다. `node /app/output/cold.cjs`에서 Ctrl 클릭 새 탭, 새로고침 시 권한 응답 전 메뉴 비노출, 401 로그인 복귀도 통과했다. [인사](../output/portal-nav-261221/tour.log), [재무, 생산, 구매, 판매](../output/portal-nav-261221/roles.log), [첫 진입](../output/portal-nav-261221/cold.log)
- `pnpm storybook --port 6017 --host 127.0.0.1 --exact-port`와 `node output/portal-nav-261221/verify.cjs`로 본문전환 예시에서 4개 브랜드와 라이트/다크 8조합의 클릭, Enter, 메뉴와 상단 바 유지를 확인했다. 예시 추가 후 ESLint, `pnpm typecheck`, `pnpm storybook:build`가 성공했다. `Invoke-WebRequest http://127.0.0.1:3190/`에서 현재 빌드의 진입 파일이 제공되는 것을 확인했다.
- 전용 자원을 확인하고 `docker compose -p ax-nav-261221-78 -f compose.yaml -f compose.override.yaml -f deploy/compose/portal-test.yaml --profile test down --volumes --remove-orphans`와 참조가 없는 전용 이미지의 `docker image rm`을 실행했다. 남은 전용 컨테이너, 네트워크, 볼륨, 이미지는 각각 0개다. 전체 E2E, P1, 실기기는 검사하지 않았다.

## 2026-12-21 현재 업무 메뉴 테두리

성공 기준은 현재 업무 링크에만 네 방향 1px 테두리를 표시하고 굵은 왼쪽 선을 없애는 것이다. 왼쪽, 상단 펼침, 모바일 메뉴에서 아이콘과 글자 정렬, 포커스와 호버 구분을 확인한다.

- 공통 업무 메뉴에서 4px 왼쪽 선을 제거했다. 모든 업무 링크가 같은 공간을 쓰고 현재 페이지만 브랜드 색 테두리를 보인다. 이수 블루는 원색을 유지하고 나머지 브랜드는 배경과 구분되도록 명암별 행동색을 쓴다. 그리드 선택 행 표시는 유지했다.
- `pnpm storybook --port 6017 --host 127.0.0.1 --exact-port`로 실행했다. `node output/menu-border-261221/verify.cjs`의 첫 로딩이 20초를 넘겨 대기 시간을 늘린 후 브랜드 4종, 라이트/다크의 왼쪽, 상단, 320px 메뉴 24조합이 통과했다. 선택 전후 아이콘과 글자 정렬, 호버와 포커스를 검사했다. 왼쪽 메뉴 테두리 대비는 최저 3.36:1이다. [측정 결과](../output/menu-border-261221/verify.log)
- 격리 Compose `ax-menu-261221-69`에서 `pnpm exec playwright test groupware-entry.spec.ts:5 audit-layout.spec.ts:5 workspace-navigation.spec.ts` 6건이 통과했다. `node /app/output/menu.cjs`로 인사/조직 링크의 선택 전후 아이콘 x=24px, 글자 x=49px, 높이 44px가 같고 320px에서 메뉴가 넘치지 않음을 확인했다. [실제 메뉴](../output/menu-border-261221/portal.png), [브라우저 검사](../output/menu-border-261221/e2e.log)
- 전용 자원 이름을 확인하고 `docker compose -p ax-menu-261221-69 -f compose.yaml -f compose.override.yaml -f deploy/compose/portal-test.yaml --profile test down --volumes --remove-orphans`와 참조가 없는 전용 이미지의 `docker image rm`을 실행했다. 남은 전용 컨테이너, 네트워크, 볼륨, 이미지는 각각 0개다.
- `pnpm build`, `pnpm storybook:build`, Rust 도구 환경을 적용한 `pnpm check`가 성공했다. API 129개 경로 누락 0건이며 기존 SQLx 미사용 가능 쿼리 경고가 남아 있다. `pnpm test --dir tests/unit` 25개 파일 206건이 통과했다. 전체 E2E, P1, 실기기 검사는 실행하지 않았다.

## 2026-12-21 ISU 홈 이동과 권한 확인

성공 기준은 ISU 로고로 홈에 진입할 때 코드와 권한 응답을 기다리는 동안 같은 로고 위치와 메뉴 배치를 유지하는 것이다. 권한 확인 전에는 업무 데이터와 메뉴를 표시하지 않는다. 느린 성공, 거부, 모션 감소, 작은 화면과 메뉴 두 배치를 확인한다.

- `pnpm storybook --port 6017 --host 127.0.0.1 --exact-port`와 `node output/home-access-261221/verify.cjs`로 브랜드 4종의 라이트/다크, 1280px/320px, 모션 허용/감소, 접근 거부를 확인했다. 블랙 다크에서도 방패를 구분하도록 명암별 공통 행동색을 적용했다. [왼쪽 메뉴](../output/home-access-261221/side-1280.png), [상단 메뉴](../output/home-access-261221/top-1280.png), [모바일](../output/home-access-261221/top-320.png)
- `pnpm build`, `pnpm storybook:build`, Rust 도구 환경을 적용한 `pnpm check` 종료 0. API 129개 경로 누락 0건이다. `pnpm test --dir tests/unit`은 25개 파일 206건이 통과했다. 최종 수정분은 `pnpm exec prettier --check --end-of-line auto`, `pnpm exec eslint`, `pnpm typecheck`, `pnpm conventions`로 재검사했다. 기존 컨벤션 위반 49건은 그대로다.
- 격리 Compose `ax-home-261221-57`에서 `pnpm exec playwright test home-access.spec.ts groupware-entry.spec.ts:5 home.spec.ts:34 home.spec.ts:290 workspace-system.spec.ts:11` 첫 실행은 상단 메뉴의 접힌 HR 그룹에서 사원관리 링크를 찾던 준비 단계 1건이 실패했다. 로그인 후 사원관리 경로에서 검사를 시작하도록 수정하고 다시 빌드해 7건이 통과했다. ISU 로고의 키보드 이동과 클릭, 지연 중 로고 좌표, 업무 링크 비노출, 403, 메뉴와 홈 모드 복원을 확인했다. [재검사](../output/home-access-261221/recheck.log)
- `node output/home-access-261221/preview.cjs`의 스타일 경로를 보정해 빌드한 홈 코드 지연과 API 지연 단계의 마크업과 로고 좌표 일치, 403 전환을 확인했다. [애니메이션 미리보기](../output/home-access-261221/preview.html)는 로컬 로고와 글꼴을 사용하며 업무 요청을 보내지 않는다.
- 전용 자원을 확인하고 `docker compose -p ax-home-261221-57 -f compose.yaml -f compose.override.yaml -f deploy/compose/portal-test.yaml --profile test down --volumes --remove-orphans`와 참조가 없는 전용 이미지의 `docker image rm`을 실행했다. 남은 컨테이너, 네트워크, 볼륨, 전용 이미지는 각각 0개다. 전체 E2E, P1과 실기기는 검사하지 않았다.

## 2026-12-21 파란 업무 버튼 글자색

성공 기준은 이수 블루의 주요 버튼, 조회, 선택 버튼에 흰 글자를 쓰고 라이트/다크에서 기본과 마우스 오버의 대비를 4.5:1 이상으로 유지하는 것이다. 표 머리글, 다른 브랜드, 비활성 색은 보존한다. 공통 UI와 업무 화면을 검사하고 저장소 검사, 단위 테스트, 빌드 결과를 기록한다.

- `pnpm storybook --port 6017 --host 127.0.0.1 --exact-port`로 현재 작업 트리를 실행했다. `node output/blue-button-261221/before.cjs`로 장부의 파란 배경에 검정 글자를 재현했다. 원색에 흰 글자의 대비는 3.57:1이라 버튼에 기존 공통 파랑을 적용했다. [변경 전](../output/blue-button-261221/before-light.png), [변경 후](../output/blue-button-261221/after-light.png)
- `node output/blue-button-261221/verify.cjs`에서 숨겨진 메뉴와 미리보기 밖의 표를 읽던 선택자를 수정한 뒤 브랜드 4종과 라이트/다크 8조합이 통과했다. 조회 버튼의 기본/마우스 오버/누름, Tab과 Enter, 320px 너비, 주요 버튼, 표 머리글과 진행 중/비활성 상태를 확인했다. 파란 버튼의 흰 글자 대비는 라이트 5.27:1, 다크 4.73:1이다. [측정값](../output/blue-button-261221/verify.log)
- `pnpm build`, `pnpm storybook:build`가 성공했다. 로컬 `pnpm test`는 다른 작업 트리까지 152개 파일을 수집해 현재 브랜치에 없는 lock-inventory 스크립트를 찾는 테스트 9건이 실패했다. `pnpm test --dir tests/unit`과 격리 Compose의 `docker compose run --no-deps --rm test pnpm test`에서 현재 브랜치의 25개 파일 206건이 각각 통과했다.
- `. ./output/migration-261203/tool-env.ps1; pnpm check` 종료 0. 경계 검사 271개 소스, 컨벤션 2,545개 파일(기존 위반 49건), API 129개 경로 누락 0건이다. Rust 의존성 중복 경고 35건과 SQLx의 미사용 가능 쿼리 경고가 있다. 추가 수정한 테스트에 `pnpm exec prettier --check --end-of-line auto`, `pnpm exec eslint`, `pnpm typecheck`를 실행해 통과했다. [검사 기록](../output/blue-button-261221/check.log)
- 격리 Compose `ax-btn-261221-42`에서 `pnpm exec playwright test`로 외관, 밀도, 재무, 메일, 화면 템플릿, 감사, 홈 관련 19건 중 17건이 처음에 통과했다. 투명한 컨테이너 대신 머리글 배경을 그리는 행의 ::after를 검사하도록 수정했다. 외관 재검사와 결과 경로가 겹쳐 다크 밀도 검사에서 trace 파일이 유실됐다. `--output=/app/output/final-traces`로 분리하고 사원 추가 대화상자와 홈 선택 버튼 검사도 넣어 외관, 밀도, 홈 7건이 모두 통과했다. 대상 19건은 재검사 포함 모두 통과했고 전체 E2E, P1, 실기기 검사는 실행하지 않았다. [첫 검사](../output/blue-button-261221/e2e.log), [재검사](../output/blue-button-261221/final.log)
- 전용 자원 이름을 확인하고 `docker compose -p ax-btn-261221-42 -f compose.yaml -f compose.override.yaml -f deploy/compose/portal-test.yaml --profile test down --volumes --remove-orphans`와 참조 컨테이너가 없는 전용 이미지의 `docker image rm`을 실행했다. 남은 전용 컨테이너, 네트워크, 볼륨, 이미지는 각각 0개다.

## 2026-12-17 웹 업무 화면 공통 밀도 확대

성공 기준은 이수 블루 #008FD4와 검정 #000000, 웹 그리드 행 28px, 입력/콤보/버튼 32px를 공통 업무 화면에 적용하는 것이다. 기존 브랜드와 밀도 선택을 유지하고 달력, 조직도, 메일, 채팅은 업무별 배치와 조작을 유지한다. 대표 업무 화면에서 좁은 화면, 키보드 이동, 대비를 확인한다.

- `git fetch origin main`, `git switch main`, `git merge --ff-only codex/storybook-ui`로 검증한 세 업무 화면의 고밀도 장부 커밋 `30f36a3`을 main에 반영했다. `git push origin refs/heads/main:refs/heads/main`으로 올린 뒤 `git ls-remote origin refs/heads/main`에서 `30f36a3bb9bbcc7ba33892bf92c924d4ac7dc678`을 확인했다. `git switch -c codex/workspace-ledger`로 확대 작업을 구분했다.
- 격리 Compose 프로젝트 `ax-ws-261217-sol`에서 `compose.yaml`, `compose.override.yaml`, `deploy/compose/portal-test.yaml`, `output/workspace-ledger/compose.test.yaml`을 사용했다. `docker compose build test-setup-e2e test-web test receipt-api`와 `docker compose up -d --no-build --wait portal test-worker`로 검사 환경을 준비했다.
- 포털의 `node /app/output/workspace-ledger/screens.cjs` 첫 실행에서 구매 계정이 내 신청함 대신 구매요청으로 이동해 해당 화면의 검사 계정을 `hr-admin`으로 정정했다. 로트 추적은 목록 높이 계산에 필요한 행 수의 기본값을 페이지 크기 10에 맞추어 머리글과 데이터 행이 보이게 했다. 인사 기준 구분 레이블, 재무 전표 폼 여백, 모바일 채팅 행 높이도 보정했다.
- 다시 실행한 화면 검사에서 1440px의 42개 경로, 대표 7개 경로의 390px와 320px, 제한 계정의 감사 접근 거부를 합쳐 57건을 확인했다. 추가 확인이 필요한 항목은 0건이었다. `node output/workspace-ledger/gallery.cjs`로 PNG 56장을 연결했다. [화면 모음](../output/workspace-ledger/gallery.html), [측정 결과](../output/workspace-ledger/summary.md)
- `pnpm build`, 보정 후 `pnpm exec vite build --config apps/web-portal/vite.config.ts --emptyOutDir false`, `pnpm storybook:build`가 성공했다. `pnpm check`는 경계 531개 소스, 컨벤션 1,194개 파일을 통과했고 기준선은 기존 위반 49건이다. `node node_modules/vitest/vitest.mjs run tests/unit` 34개 파일 249건이 통과했다.
- 전용 포털에서 `docker compose run --no-deps --rm test pnpm exec playwright test`를 실행했다. 총 165건 중 164건이 통과했고 홈 링크 색상 1건이 실패했다. 실행 중 46~48번째 검사 구간에 포털을 갱신했다. 홈 검사는 현재 셸의 링크 토큰을 사용하도록 수정하고 검정 글자와 밑줄을 확인했다. 재무에는 한 줄 계정코드 버튼 24px와 행 28px 검사를 추가했다. [전체 실행 결과](../output/workspace-ledger/e2e.log)
- 최종 `pnpm check`, `pnpm build` 후 `pnpm exec playwright test`로 `home.spec.ts:289`, `finance.spec.ts`, `hr-register.spec.ts`, `lot-trace.spec.ts`, `chat-live.spec.ts`, `group-chat.spec.ts`, `groupware-mail.spec.ts`, `audit-layout.spec.ts`를 재검사해 12건이 통과했다. P1 전체와 실기기 검사는 실행하지 않았다. [재검사 결과](../output/workspace-ledger/recheck.log)
- 추가 화면 검토에서 1440px 판매 표의 겹침 스크롤바가 공급가액 끝자리를 가리는 문제를 재현했다. 겹침 시 오른쪽 여백을 16px 확보하고 판매 필터 버튼을 정렬했다. 감사 표는 발생 시각과 처리 주체를 한 줄에 표시하고 변경 항목에는 최소 16rem과 줄바꿈을 적용했다. `pnpm build` 후 `node /app/output/workspace-ledger/inspect-sales.cjs`에서 1440px와 1280px 금액 셀 36개가 모두 보였다. 감사 기록 100행의 시각과 ID는 한 줄에 표시됐고, 1440px에서 온전히 보이는 행은 24개였으며 320px에서 페이지 가로 넘침은 없었다. `pnpm exec playwright test sales.spec.ts audit-layout.spec.ts` 3건이 통과했다. [수정 전](../output/workspace-ledger/inspect-before.log), [수정 후](../output/workspace-ledger/inspect-final.log), [판매/감사 E2E](../output/workspace-ledger/sales-audit.log)
- 최종 화면 검사도 57건에서 추가 확인이 필요한 항목이 0건이었다. 최종 PNG 56장으로 갤러리를 다시 생성했고 `pnpm check`도 통과했다. 검사 자원의 소유 프로젝트를 확인하고 `docker compose -p ax-ws-261217-sol`에 같은 네 Compose 파일과 `--profile test down --volumes --remove-orphans`를 지정했다. 참조 컨테이너가 없는 전용 이미지 4개를 `docker image rm`으로 제거했다. 검사 전용 컨테이너, 네트워크, 볼륨, 이미지는 0건이고 기존 `ax-platform-pilot` 컨테이너 7개와 `cliproxy` 컨테이너 1개가 유지됐다.

## 2026-12-17 이수 블루 고밀도 장부를 사원관리, 급여, 제조에 적용

성공 기준은 표 머리글과 주요 버튼에 혼합 없이 이수 블루 원색과 검정 글자를 쓰고, 웹 28px 행에서 내용, 셀 편집, 선택, 오류와 검토 기능을 유지하는 것이다. 제품의 기존 설정과 권한, 요청 형식은 유지한다.

- [공통 장부 스타일](../packages/ui/workspace/ledger.css)을 세 화면과 디자인 시스템 템플릿, Storybook 02안에 적용했다. 이수 블루 #008FD4와 검정의 글자 대비는 5.88:1이다. 기존 머리글 #0D4968에 검정을 올리면 2.17:1이다. 마우스가 올라가도 원색을 유지한다. 혼합색 전환은 제거했다. 웹 버튼과 폼 입력, 기본 선택 상자는 32px에 맞추고 보조 행동은 중립 테두리를 쓴다. 기존 블랙 설정에는 흰 글자를 유지한다.
- [사원관리](../output/ledger-261217/employees.png)는 1440x900에서 완전히 보이는 행이 [기존 13개](../output/ledger-261217/before-employees.png)에서 20개로 늘었다. 최초 변경은 19개였고 1280px에서 월급 끝이 잘려 조회 전용 열 너비와 고정 이름 열의 초기 폭을 조정했다. [1280x800 상세](../output/ledger-261217/detail-laptop.png)에서 월급 끝까지 표시한다. 나머지 이메일 열은 표 내부에서 가로 이동한다.
- [월 급여대장](../output/ledger-261217/payroll-reviewed.png)은 지급 합계, 공제 합계, 실지급액과 근태 마감을 펼치기 전에 표시한다. 계산되지 않은 금액은 하이픈, 0원은 0으로 구분한다. 상세에서 검토해야 확정할 수 있다. [제조](../output/ledger-261217/manufacturing.png)는 재고 수량을 오른쪽에 맞추고 현재 행 수에 맞춰 표 높이를 줄였다.
- 격리 Compose 프로젝트 `ax-ledger-261217-web`의 test-web, test-worker에서 실행했다. 테스트 서버에 임시 포털 문서를 주입한 첫 캡처는 브라우저의 로컬 네트워크 요청 차단으로 실패했다. 서버가 제공하는 업무 화면을 직접 열고 캡처 스크립트의 실행기를 Node로 바꿨다. `node --experimental-strip-types /app/output/ledger-261217/screens.ts`에서 테스트 계정으로 로그인하고 실제 API로 두 사원의 급여를 계산하고 재고 입고 6건을 등록했다. [측정 결과](../output/ledger-261217/screens.log), [적용 전후 비교](../output/ledger-261217/AX-Ledger.html). `System.Drawing.Bitmap.GetPixel`로 세 화면의 머리글 픽셀이 #008FD4임을 확인했다. `node output/ledger-261217/gallery.cjs`로 비교 파일의 화면 14장을 확인했다.
- Prettier 검사에서 급여 CSS와 비교 story의 줄바꿈을 지적해 수정했다. 최종 `pnpm check` 통과(경계 531개 소스, 컨벤션 1,194개 파일, 기준선 49건 유지). `node node_modules/vitest/vitest.mjs run tests/unit` 34개 파일 249건 통과. `pnpm build`, `pnpm storybook:build` 성공.
- `docker compose -p ax-ledger-261217-web` 전용 프로젝트에서 `pnpm exec playwright test`로 밀도, 오류, 포커스, 배치 입력을 포함한 선행 7건 통과 후 최종 빌드로 DB를 다시 준비했다. 사원관리, 급여, 제조, 재고, 화면 템플릿 등 [15개 파일 41건](../output/ledger-261217/e2e.log)이 모두 통과했다. 기존 34px 단언을 28px로 갱신하고 16행 이상 노출, 조회 버튼 호버, 상세를 연 1280px와 1440px의 월급 셀 노출을 확인했다. `node output/storybook-ui/themes-ledger.cjs`는 개발 서버에서 CSS 요청이 404로 실패했다가 서버를 다시 시작한 뒤 [브랜드와 명암 8개 조합](../output/ledger-261217/themes.log)을 통과했다.
- 격리 프로젝트 소유를 확인하고 `down --volumes --remove-orphans` 후 참조가 없는 전용 이미지 5개를 제거했다. 검사 전용 자원은 남지 않았다. 기존 ax-platform-pilot, cliproxy와 별도 이관 작업은 유지했다. Windows 실창, 설치형 PWA, P1은 실행하지 않았다.

## 2026-12-17 이수 CI 대조와 웹 고밀도 장부

성공 기준은 공식 RGB와 02안의 실측 색 차이를 설명하고, 제품 변경 없이 Storybook에서 CI 원색과 기존 혼합색을 비교하며 1440x900에서 기존 6행, 6열보다 많은 데이터를 표시하는 것이다.

- [이수그룹 CI 자료실](https://www.isu.co.kr/kor/prcenter/ci.jsp), [매뉴얼 BS 16](https://www.isusystem.co.kr/files/ISU_CI.pdf#page=17)과 `pdftoppm`으로 렌더링한 로컬 CI PDF의 RGB 표기를 대조했다. 토큰은 블루 #008FD4, 그린 #99CA3C로 같다. 심볼 SVG의 #008FD5, #9ACA3C는 각 한 채널이 1만큼 다르고 이번 작업에서 변경하지 않았다.
- `node output/storybook-ui/colors-before.cjs` 캡처 후 System.Drawing.Bitmap.GetPixel로 02안 머리글이 블루 #0D4968, 그린 #445E32임을 확인했다. 원색 36%와 #14222C 64%의 혼합이다. 02안의 머리글과 저장 버튼에 원색을 우선 표시하고 기존 혼합색으로 전환할 수 있게 했다. 짙은 글자와의 대비는 블루 5.20:1, 그린 9.62:1이다.
- 02안의 촘촘한 행 높이를 34px에서 28px로 줄이고 상단 여백을 줄였다. 가상 사원 24명 중 12명씩 입사일, 이메일을 포함한 데이터 8열을 표시한다. `node output/storybook-ui/colors-web.cjs`로 8개 테마의 [실측값](../output/storybook-ui/colors-web.log), 1440x900 가로 넘침 없음과 페이지 이동을 확인했다. [블루](../output/storybook-ui/web-isu-light.png), [그린](../output/storybook-ui/web-isu-green-light.png)
- `pnpm check`, `node node_modules/vitest/vitest.mjs run tests/unit` 249건, `pnpm build`, `pnpm storybook:build` 통과. `node output/storybook-ui/verify-ledger.cjs`로 [7개 너비와 조작](../output/storybook-ui/verify-ledger.log), `node output/storybook-ui/themes-ledger.cjs`로 [브랜드, 명암과 입력 상태](../output/storybook-ui/themes-ledger.log)를 확인했다. 실제 업무 E2E와 P1은 실행하지 않았다.

## 2026-12-17 Storybook 업무 컴포넌트 5안

성공 기준은 검증한 기반 작업만 GitHub main에 반영한 뒤 별도 브랜치에서 같은 가상 데이터로 버튼, 조직 콤보, 직책 입력, 그리드 5안을 비교하고 현행 기준과 대조하는 것이다. 실제 업무 화면과 API는 변경하지 않는다.

- `git fetch origin main`으로 기준을 확인하고 `git switch main`, `git merge --ff-only feat/design-system`으로 로컬 main을 `fba8aa0`에서 `23d4f9d`로 이동했다. `git switch -c codex/storybook-ui`로 작업을 분리했다. 사용자 승인 뒤 `git push origin refs/heads/main:refs/heads/main`, `git ls-remote origin refs/heads/main`으로 원격 main도 같은 커밋임을 확인했다.
- [비교 story](../packages/grid/comparison/Comparison.stories.tsx)에서 공통 ActionButton, TextField, DataGrid와 기존 Base UI의 검색 콤보를 조합했다. 현행 기준은 SelectField를 쓴다. [시안별 조건](HANDOFF-design-system.md#storybook-디자인-비교), [한눈에 보기](../output/storybook-ui/all.png), [검색형 콤보](../output/storybook-ui/combo.png), [영어 다크](../output/storybook-ui/dark.png), [320px 상세](../output/storybook-ui/detail320.png).
- Claude Code와 Codex 디자인 담당이 구상과 렌더링을 검토했다. 표의 저장된 값과 입력 중인 값을 구별하고, 조직은 경로와 대상자 소속만 강조하며 변경 검토는 이전 값과 변경 항목 수를 보여준다. 직책 오류에서는 미입력 값을 저장할 수 있는 것처럼 보이지 않도록 기존 직책만 표시한다. 5안은 후보이며 사용자 선택 전이다.
- `pnpm check` 통과(경계 531개 소스, 컨벤션 1,193개 파일, 기존 위반 49건). `node node_modules/vitest/vitest.mjs run tests/unit` 34개 파일 249건 통과. `pnpm build`, `pnpm storybook:build` 성공. 정적 인덱스에 총 77개, 비교 7개 story가 있다.
- `pnpm storybook --host 127.0.0.1 --exact-port`로 실행했다. `node output/storybook-ui/capture.cjs`로 캡처했다. [비교 동작 검사](../output/storybook-ui/verify.log)는 `node output/storybook-ui/verify.cjs`로 수행했다. 정적 빌드가 유발한 개발 서버 새로고침으로 한 차례 중단됐고 빌드 완료 후 통과했다. 1440, 1280, 1100, 970, 750, 390, 320px에서 페이지 가로 넘침과 둘째 행 잘림이 없다. 검색 결과 없음, 방향키/Enter, 모의 저장과 취소, 오류, 저장 중, 비활성, 시안 전환, 행 선택과 다음 페이지 이동을 확인했다. 좁은 표는 표 안에서 가로 이동한다.
- `node output/storybook-ui/themes.cjs`로 [브랜드 4종과 라이트/다크](../output/storybook-ui/themes.log)에서 4개 상태의 주요 문구와 표본 셀 글자 대비를 측정했다. 최솟값은 4.53:1이다. `node output/storybook-ui/probe.cjs`로 월급 오름차순과 내림차순, Storybook 접근성 패널을 확인했다. 비교 화면에서 확정 위반 0건, 통과 30종, 자동 판정 보류 2종이다. 보류는 기존 DataGrid 외곽 div의 aria-label과 색 대비다. 표본 대비 측정으로 전체 접근성을 판정하지 않았다. 단독 iframe의 기본 favicon.ico 요청은 404다. 실제 제품 E2E와 P1은 이번 시안에서 실행하지 않았다.

## 2026-12-16 사원, 급여, 제조 기준 화면 분리 검증

성공 기준은 WIP `4bba848`의 권한, 저장 본문, requestId와 rowVersion을 유지하며 기준선을 늘리지 않고 세 화면의 공통 입력과 편집 흐름을 확인하는 것이다. [인수인계와 다음 디자인 결정](HANDOFF-design-system.md)

- 사원 상세/첨부, 출력을 각각 hook으로 분리하고 직접 fetch 5곳에 requestJson을 적용했다. 상태 코드와 일괄 저장 오류 본문을 함께 사용하는 기존 jsonPost는 유지했다. 진행 중이던 조회는 대상이 바뀌면 중지한다. 사원 추가는 필수 입력 2개를 한 창에서 받고, 삭제 예정과 입력 폐기는 ConfirmDialog를 쓴다. 중첩된 아래 창만 어둡게 하고 확인 문구 영어 번역과 Storybook, 컴포넌트 탭 예시를 추가했다.
- [수정 전 검사](../output/ds-261216/draft-before-e2e.log)에서 첨부 응답을 모의한 후 이름 초안과 실행 취소 기록이 사라졌다. 첨부 변경은 일괄편집 목록을 초기화하지 않고 상세를 갱신한다. 빈 사원 추가, 수정 충돌에서 Esc 취소 시 입력과 초점 유지, 재조회도 확인했다.
- 급여대장 조직의 빈 항목은 ‘선택’이다. [320px 수정 전](../output/ds-261216/payroll-before-320.png) 귀속월 외부 폭 39px, 내부 폭 37px로 [검사 실패](../output/ds-261216/pay-before.log). 월과 조직을 각각 한 줄로 배치해 [320px](../output/ds-261216/payroll-320.png)에서 262px, [390px](../output/ds-261216/payroll-390.png)에서 332px로 넓혔다. [제조 창고 등록](../output/ds-261216/manufacturing-390.png)의 체크박스는 16px와 레이블 한 줄이다. `docker compose run`으로 실행한 [screens.cjs](../output/ds-261216/screens.cjs)에서 1440, 390, 320px 모두 페이지 가로 넘침이 없었다. [사원 추가](../output/ds-261216/add-320.png), [확인 창](../output/ds-261216/catalog-320.png)
- `node node_modules/eslint/bin/eslint.js apps packages scripts tests --prune-suppressions`로 억제 93건에서 78건으로 감소. `pnpm exec tsx scripts/check-conventions.ts --update` 후 제조 import 1건의 위치만 변경, 총 49건 유지. [pnpm check](../output/ds-261216/check-final.log) 통과(경계 529개 소스, 컨벤션 1,190개 파일). `node node_modules/vitest/vitest.mjs run tests/unit` 34개 파일 249건 통과. `pnpm build`, `pnpm storybook:build` 성공.
- `bash output/ds-261216/run-e2e.sh final`에 [24개 spec](../output/ds-261216/final-specs.txt)을 전달했다. [첫 결과](../output/ds-261216/final-e2e.log)는 69건 중 67건 통과. 교육 신청의 저장 직후 상세 GET과 테스트의 요청 가로채기 해제가 겹쳐 시간 초과가 발생했다. [모바일 수정 후 재검사](../output/ds-261216/narrow-e2e.log)는 20건 중 19건 통과로 교육 신청 실패는 재현되지 않았다. 테스트의 해제 시점을 상세가 열린 뒤로 옮겼고 동일 요청 ID, 중복 저장 방지와 충돌 검사는 유지했다.
- 두 검사에서 비활성 저장 버튼의 글자 대비가 4.16:1이었다. 글자 혼합 비율을 55%에서 64%로 바꾸고 Storybook 대비 표에 추가했다. `node output/ds-261216/stories.cjs`로 [브랜드 4종과 명암 2종](../output/ds-261216/stories.log)에서 11개 항목이 모두 4.5:1 이상이고 비활성은 라이트 5.87:1, 다크 5.39:1이다. 중첩 확인의 취소 초점, Esc 복귀, 한글/영어 문구와 세 위치의 체크박스 크기를 확인했다.
- 최종 빌드에서 `bash output/ds-261216/run-e2e.sh verified workspace-system.spec.ts my-requests.spec.ts employee-detail-edit.spec.ts grid-interactions.spec.ts payroll.spec.ts employee-layout.spec.ts`로 [6개 파일 22건](../output/ds-261216/verified-e2e.log)이 모두 통과했다.
- 전용 test 컨테이너에서 `node /app/output/ds-261216/employee-files.cjs`를 실행했다. 첫 시도에서 검사 코드가 행 ID를 잘못된 요소에서 읽어 수정했다. [재검사](../output/ds-261216/employee-files.log)에서 고정 fixture 업로드와 다운로드 200, 삭제 후 다운로드 403, 선택 Excel과 목록 PDF의 요청 202, 다운로드 200과 파일 서명을 확인했다.
- 같은 최종 빌드에서 `docker compose -p ax-ds-261216 -f compose.yaml -f output/ds-261216/compose.test.yaml --profile test run --no-deps --rm test pnpm exec playwright test`에 [나머지 18개 spec](../output/ds-261216/remaining-specs.txt)을 전달해 [49건](../output/ds-261216/remaining-e2e.log)이 통과했다. 두 묶음 총 24개 파일 71건 통과. 전체 제품 E2E, Windows 실창, 설치형 PWA, P1은 실행하지 않았다.
- `ax-ds-261216`, `ax-ds-narrow-261216` 전용 자원을 확인하고 각 프로젝트에서 `down --volumes --remove-orphans` 후 참조 컨테이너가 없는 전용 이미지 3개씩을 제거했다. 두 프로젝트의 잔여 자원은 없으며 `ax-platform-pilot` 7개와 `cliproxy` 1개가 실행 중이다.

## 2026-12-16 코딩 컨벤션 검사, 토큰 정리, Storybook 도입

브랜치 `feat/design-system`(main `fba8aa0` 기준, 워크트리 `.claude/worktrees/design-system`). Rust 이관 브랜치와 같은 체크아웃을 쓰지 않으려고 분리했다.

성공 기준은 네 가지다. 새 위반은 `pnpm check`에서 실패하고 기존 위반은 기준선에 고정된다. 공통 컴포넌트가 업무 셸 없이 그려진다. Storybook이 서버 없이 열리고 외부 요청을 보내지 않는다. 셸이 있는 기존 화면의 토큰 값은 비활성 색과 블랙/다크의 링크색 말고는 바뀌지 않는다.

- 컨벤션: [docs/CONVENTIONS.md](CONVENTIONS.md)를 추가했다. ESLint에 `no-alert`, `react-hooks` 2종, `max-lines` 400, 깊은 상대 경로 금지를 넣고 기존 위반 52개 파일을 `eslint-suppressions.json`에 고정했다. [컨벤션 검사](../scripts/check-conventions.ts)는 금지 문자, 화면 간 import, CSS 색 리터럴, z-index, media query 폭을 보고 기존 위반 223건(화면 간 import 202건, 폭 21건)을 `scripts/conventions-baseline.json`에 고정했다. `pnpm architecture`가 함께 실행한다.
- 검사 시험: `apps/web/app/zz-probe`에 `window.confirm`, 다른 화면 CSS import, `#123456`, `z-index: 50`, `max-width: 777px`를 넣었을 때 ESLint와 컨벤션 검사가 모두 종료 코드 1로 실패했고 지운 뒤 통과했다. 검사 함수의 단위 테스트는 15건이다.
- 경로: 화면 코드의 `../../packages/...` 50곳(20개 파일)을 `@/packages/...`로 바꿨다. 이관 브랜치가 고치는 `home`, `my-profile`, `desktop-link`, `login`과 앱 루트의 3개 파일은 충돌을 피하려고 남겼다(9건, 기준선).
- 토큰: 컨트롤 높이, 페이지 여백, 업무 상태색, 선택색을 셸 범위에서 `:root`로 옮겼다. 값은 같다. 업무 화면 값은 `html[data-surface="workspace"]`로도 켤 수 있다. `--z-*` 7개와 `--shadow-menu`를 만들고 공통 CSS의 숫자를 바꿨다. 값은 같다.
- 바뀐 값: 비활성 버튼과 입력이 `--color-text-disabled`, `--color-surface-disabled`를 쓴다. 전에는 밝은 업무 화면에서 일반 상태와 같은 검정 글자, 흰 면이었다. 블랙/다크의 `--color-action`을 `#c4cbd1`로 바꿨다. 전에는 링크 4.30:1, 선택한 메뉴 3.67:1로 기준 4.5:1에 못 미쳤다. 공통 CSS의 `max-width: 600px` 2곳은 660px로 맞췄다.
- Storybook 11.0.5(`@storybook/react-vite`, `@storybook/addon-a11y`)를 넣었다. `pnpm storybook`, `pnpm storybook:build`. story 50개: 토큰 5종(색, 대비, 글자, 간격과 크기, 쌓임 순서), ActionButton, SaveButton, TextField, SearchPanel, EmployeeStatusBadge, ExportActions, DirtyDialog, AppearanceSettings, DataGrid, GridLayout, WorkspaceShell.
- 확인: Storybook을 띄워 요청 143건이 모두 localhost이고 콘솔 오류가 없음을 봤다. 대비 표는 브랜드 4종과 라이트/다크 8개 조합에서 위 수정 뒤 10개 항목이 모두 4.5:1 이상이다. 셸 없는 페이지의 CSS는 옮긴 토큰을 쓰지 않는다(`login`, `desktop-link`, `web-portal` 확인).
- 실행 결과: `pnpm check` 통과(아키텍처 490개 소스, 컨벤션 1,147개 파일), 단위 32개 파일 236건 통과, `pnpm build`와 `pnpm storybook:build` 성공. 시작 시점 기준선은 단위 31개 파일 221건이었다.
- 하지 않은 것: 통합 테스트와 e2e는 돌리지 않았다. 로그인한 실제 포털에서 비활성 색을 확인하지 않았다. Storybook의 WorkspaceShell story로만 봤다.
- DESIGN.md의 Windows 그룹웨어 절이 없어진 `apps/approval-desktop`을 가리키고 있어 링크를 `apps/desktop`으로 고치고 재확인이 필요하다고 적었다.

## 2026-12-16 기본 컴포넌트 추가: 확인 대화상자, 체크박스, 알림

성공 기준은 세 가지다. 기준 화면(사원, 급여, 제조)이 직접 만든 컨트롤 중 공통 컴포넌트가 없던 것을 채운다. 새 컴포넌트는 조회 조건과 PageShell 본문 어디에 두어도 같은 모양이다. 기존 화면의 CSS 우선순위는 바뀌지 않는다.

- 조사: 화면 82개 tsx에서 직접 쓴 `<select>` 123개, 체크박스 33개, `role="alert"` 120개, `window.confirm/prompt` 6곳을 셌다. 탭 role과 직접 만든 대화상자는 없어 Tabs와 Pagination은 만들지 않았다.
- 추가: [ConfirmDialog](../packages/ui/ConfirmDialog.tsx)(확인과 값 입력), [CheckboxField](../packages/ui/workspace/CheckboxField.tsx), [Notice](../packages/ui/workspace/Notice.tsx). story는 SelectField와 Table을 더해 19개가 늘어 모두 69개다.
- 화면 CSS의 `label`, `input` 기본값 6곳에 `:where(:not([data-ui]))`를 붙였다. `:where`라 기존 요소에 대한 우선순위는 같고 새 컴포넌트만 빠진다.
- 바뀐 값: PageShell 본문의 입력과 선택 상자, 상세의 textarea 테두리를 `--color-border`(흰 바탕에서 약 1.3:1)에서 `--color-control-border`로 바꿨다. 조회 조건의 입력은 이미 이 토큰이었다.
- 확인(Storybook): ConfirmDialog는 열면 취소에 포커스가 가고 Esc로 닫으면 연 버튼으로 돌아온다. 입력이 있으면 첫 입력에 포커스가 가고 빈 값으로 확인하면 required 검증이 막는다. CheckboxField는 SearchPanel과 PageShell 본문에서 모두 16px이다. 콘솔 오류는 없다.
- 단위 테스트 7건(체크박스 마크업, Notice의 role, SelectField의 레이블 연결과 빈 선택)을 먼저 쓰고 실패를 본 뒤 구현했다.
- 하지 않은 것: SelectField와 TextField의 테두리와 배치는 아직 담는 곳(SearchPanel, PageShell 본문)의 CSS가 정한다. 컴포넌트가 자기 모양을 갖게 하려면 화면 26개를 눈으로 확인해야 해서 남겼다.

성공 기준은 세 가지다. 화면 폴더가 다른 화면 폴더를 가져오는 곳이 줄고 기준선이 그만큼 낮아진다. 빌드된 CSS 규칙이 이동 전과 같다. 타입 검사, 린트, 단위 테스트, 포털 빌드가 통과한다.

- 이동: `approvals/client.ts`는 `packages/ui/request.ts`, `purchasing/Workspace.tsx`는 `apps/web/app/PageShell.tsx`, `purchasing/PurchaseNavigation.tsx`는 `apps/web/app/NavigationGuard.tsx`, `manufacturing/Fields.tsx`는 `packages/grid/Table.tsx`(Table, column)와 `packages/ui/workspace/SelectField.tsx`로 옮겼다. CSS는 `my-requests/inbox.css`가 `panels.css`, `purchasing/purchase.css`가 `page.css`, `manufacturing/manufacturing.css`가 `forms.css`(모두 `packages/ui/workspace`)가 됐다. 구매 화면만 쓰는 `.purchaseLine`은 구매 폴더에 남겼다.
- 이름: 구매 화면 밖의 25개 화면이 쓰던 `PurchaseShell`, `PurchaseNavigation`, `usePurchaseNavigation`, `usePurchaseExpiry`, `usePurchaseDraft`를 `PageShell`, `NavigationGuard`, `useGuardedNavigation`, `useSessionExpiry`, `useDraftGuard`로 바꿨다. CSS 클래스 이름은 바꾸지 않았다.
- 결과: 72개 파일의 import 194곳을 고쳤다. 화면 간 import는 202건에서 28건이 됐다. 남은 것은 `home/navigation` 14건(Rust 이관 10.2가 `home`을 고치므로 그 뒤에 옮긴다)과 한 업무 영역의 두세 화면이 같이 쓰는 폼, CSS 14건이다.
- CSS 확인: 이동 전후의 포털 빌드에서 규칙 1,060개가 모두 같고, CSS chunk 40개 중 39개가 바이트 단위로 같다. 달라진 1개는 PageShell chunk에서 `.purchaseLine` 198바이트가 구매 화면 chunk로 나간 것이다.
- 요청: `packages/ui/request.ts`의 현재 동작(성공, 실패 문구와 상태, JSON이 아닌 실패, 401 처리기, 취소한 요청)을 단위 테스트 6건으로 고정했다. 화면의 직접 `fetch` 호출을 ESLint로 막고 기존 28곳(16개 파일)을 기준선에 고정했다.
- e2e: 이동 직후의 작업 폴더로 격리 프로젝트 `ax-ds-261216`(이미지 `ax-ds-261216-runtime:test`, 공유 태그는 건드리지 않음)를 빌드해 사원 3개, 급여 3개, 제조 2개, 구매 2개, 이동 보호, 내 신청함, 교육 결재, 재무 2개, 로그인의 17개 파일을 돌렸다. 50건 통과(3.3분). [기록](../output/ds-261216/baseline-e2e.log)
- 하지 않은 것: 통합 테스트와 나머지 e2e 파일은 돌리지 않았다.

성공 기준은 원격 main과의 동기화 여부, 미병합 작업과 PR 유무를 확인하는 것이다.

- `git pull --ff-only` 결과 main은 `6c7a7a2`에서 이미 최신이었고 `origin/codex/employee-workspace`를 새로 가져왔다.
- `git rev-list --left-right --count main...origin/codex/employee-workspace` 결과는 `0 1`이다. 원격 브랜치의 추가 커밋은 `00a7c46`이며 `gh pr list --state all --head codex/employee-workspace` 조회 결과는 비어 있었다.

## 작업 결과

| 단계 | 구현                                                                                          | 대표 경로                                                                          |
| ---- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| T0   | Node 24, pnpm lock, 정확한 패키지와 이미지 digest, 직접 라이선스 기록                         | `package.json`, `pnpm-lock.yaml`, `Dockerfile`, [DEPENDENCIES.md](DEPENDENCIES.md) |
| T1   | local/test Compose, Web/Worker 동일 runtime 이미지, health와 경계 검사                        | `compose.yaml`, `apps`, `scripts/check-boundaries.ts`                              |
| T2   | Better Auth CLI 생성 schema, migration, 가상 사원 24명, OIDC와 기능/행/필드 정책              | `packages/server/auth`, `packages/server/db`, `packages/core/authz.ts`             |
| T3   | 권한 결합 조회, rowVersion, 원자적 batch, 멱등 결과와 감사                                    | `packages/contracts/employees.ts`, `packages/server/employees/service.ts`          |
| T4   | 조회형/일괄편집 Grid, Base UI 미저장 Dialog, 로그인/사원/감사 화면                            | `packages/ui`, `packages/grid`, `apps/web/app`                                     |
| T5   | marker와 symlink 경계 fs, PNG/PDF 업로드, 고정 fixture만 면제, 일반 파일 격리, 즉시 삭제 차단 | `packages/server/storage`, `packages/server/files`                                 |
| T6   | pg-boss dispatcher/Worker, 고정 snapshot, 200행 단위 Excel stream, 실제 PDF, 결과 재인가      | `packages/server/jobs`, `packages/server/exports`, `packages/server/reports`       |
| T7   | 실행 안내, 버전/글꼴/복구 문서, 실제 코드 경로 기반 new-module Skill                          | `README.md`, `docs`, `.agents/skills/new-module`                                   |

## P0 검사 증거

| 범위             | 실제 확인                                                                                                                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC01, AC02       | 두 사용자 OIDC 왕복, 관리자 24명과 조직 담당자 A 12명. 미등록 및 비활성 subject는 업무 API 403. 조직 담당자에게 급여 열/DTO/정렬/필터/Excel/PDF 없음                                                                                                                     |
| AC03, AC04, AC05 | 급여 쓰기와 타 조직 혼합 batch 거부, DB 행 불변. 두 요청의 같은 rowVersion 경쟁은 하나만 성공. 같은 requestId 동시 insert는 idMap 하나. 실패 입력 보존, 새 requestId 재저장, 편집 중 마지막 값 저장 확인                                                                 |
| AC06             | 미저장 상태에서 모드 이동 확인창의 취소와 Escape가 입력을 보존하고 포커스를 돌림. 성공 후 dirty 0 확인                                                                                                                                                                   |
| AC07, AC08       | Linux fs 본문 왕복, 없는 키, 중복 키, 삭제 반복, 경로 탈출, symlink, marker 유실 차단. fixture WAIVED만 다운로드, 일반 파일 QUARANTINED, 면제 만료와 삭제 뒤 다운로드 거부, 늦은 CLEAN 결과 부활 방지                                                                    |
| AC09, AC10       | 같은 Job 순차 재실행과 PENDING 최종 파일의 재공개에서 산출물 하나. 실제 화면 요청이 Worker에서 완료. Job 생성 후 권한 회수는 DENIED, 완료 뒤 권한 버전 또는 대상 조직 범위 변경은 다운로드 403                                                                           |
| AC11             | 실제 xlsx에서 24명, 큰 급여 문자열 타입 확인. 관리자 PDF는 A4 가로 3페이지에서 한글, 첫/마지막 행, 큰 급여 원문 확인. 담당자 Excel/PDF에 급여 없음. 첫/마지막 페이지 PNG 직접 확인                                                                                       |
| AC12             | 성공 변경과 실패/거부/민감 조회 감사. PostgreSQL 감사 행 UPDATE/DELETE 거부. 담당자의 감사 API 403. 입력 오류 응답과 실패 감사의 correlationId 일치                                                                                                                      |
| AC13             | 경계 검사 50개 소스 통과, lockfile에서 AG Grid Enterprise 의존성 없음                                                                                                                                                                                                    |
| AC14             | 데스크톱 정상/입력 오류/충돌 화면, Tab/Enter/Escape, 1366 및 1440 캡처. 390 기본 화면에서 문서 가로 넘침 없음. reduced motion 미디어 조건과 0.01ms 모션 제한 확인. 리소스 요청 origin은 로컬 Web 하나. 본문/주요 버튼 4.5:1 이상, 흰 면의 컨트롤 경계 3:1 이상 계산 확인 |
| AC15             | Node 24 컨테이너의 check/unit/integration/e2e/build exit 0. local Web와 Worker는 동일 이미지 ID `sha256:60799e40ef7d90e67a77ad46fa48225dcfb783525d1bf7a2a4efb4ceb8bb4937`, 실제 UID/GID 10001. Web pool 5, Worker pool 5, queue pool 5로 설정 합산 15                    |

실행한 명령의 마지막 결과:

- `docker compose --profile local build`: exit 0.
- `docker compose --profile local run --rm migrate`와 `seed`: 초기 DB에서 두 번씩 exit 0. 이후 추가 감사 trigger migration도 반복 적용 시 exit 0.
- `docker compose --profile local run --rm tools pnpm check`: exit 0, architecture 50개 소스.
- `docker compose --profile local run --rm tools pnpm test`: exit 0, unit 8개.
- `docker compose --profile test run --rm --build test pnpm test:integration`: exit 0, 실제 PostgreSQL/Linux fs 및 파일 parser 15개.
- `docker compose --profile test run --rm --build test pnpm e2e`: exit 0, 실제 OIDC 브라우저 흐름 8개.
- `docker compose --profile local run --rm tools pnpm build`: exit 0.
- `python -X utf8 C:\Users\sp20171217yw\.codex\skills\.system\skill-creator\scripts\quick_validate.py .agents/skills/new-module`: `Skill is valid!`.

시각 증거는 로컬 [1366 화면](../output/playwright/admin-1366.png), [1440 화면](../output/playwright/admin-1440.png), [390 기본 화면](../output/playwright/admin-mobile-390.png), [입력 오류](../output/playwright/validation-error-1366.png), [충돌](../output/playwright/conflict-1366.png), [PDF 첫 페이지](../output/pdf/admin-first-65111e5f-a08b-4119-9882-2169fdef4c77.png), [PDF 마지막 페이지](../output/pdf/admin-last-65111e5f-a08b-4119-9882-2169fdef4c77.png)에 있다. `output/`은 로컬 검사 산출물이며 Git ignore 대상이다.

## ISU 로그인 교체 (2026-09-25)

설계: [ISU 로그인 설계](superpowers/specs/2026-09-24-isu-login-design.md). 계획: [구현 계획](superpowers/plans/2026-09-24-isu-login.md).

| 범위 | 실제 확인 |
| --- | --- |
| 비밀번호 로그인 | hr-admin 24명, org-manager 12명, 틀린 비밀번호와 없는 아이디 같은 문구, inactive-user 업무 거부, 공개 가입 거부 |
| SSO | 기존 OIDC e2e가 "SSO로 로그인" 버튼으로 통과 |
| 3D 장면 | 텍스처 지연 중 로그인, WebGL 실패와 모션 감소 시 정지 이미지, 등장 완료 PASS |
| 연출 | 입력 중 calm, 성공 시 share와 1.2초 내 이동, 슬로건 두 줄 상태 PASS |
| 대비 | 슬로건 3:1 이상(e2e 단언 통과), 정확한 값 미기록. 패널 보조 글자 5.4:1(계산) |
| 스크롤바 | 임의 스크롤 영역과 Grid 세로 스크롤 영역 12px |
| 성능 | 텍스처 데스크톱 약 8MB, 모바일 약 1.5MB. SwiftShader 기준 1440x900 1.4fps, 1366x768 1.2fps, 390x844 2.8fps. 실제 GPU 기준은 미측정 |

실행한 명령의 마지막 결과:

- `pnpm check`: exit 0, format/lint/typecheck 통과, architecture 59개 소스 통과.
- `pnpm test`: exit 0, 6개 파일 25개 테스트 통과.
- `pnpm test:integration`: exit 0, 4개 파일 20개 테스트 통과.
- `pnpm e2e`: exit 0, 32개 테스트 통과, skip 0.
- `pnpm build`: exit 0. 기존에 알려진 fs 경로 동적 접근 Turbopack trace 경고 9건은 그대로다(신규 아님).

첫 `pnpm e2e` 실행에서 `grid-interactions.spec.ts` 5개가 로그인 버튼을 찾지 못해 타임아웃으로 실패했다. Docker Desktop의 빌드 컨텍스트 동기화 지연으로 테스트 이미지에 병합 전 코드가 남아 있었던 것이 원인이었다. `docker compose --profile local build --no-cache tools`와 `docker compose --profile test build --no-cache`로 재빌드한 뒤 컨테이너를 다시 만들어 전체 검사를 재실행했고, 위에 기록한 결과는 이 재실행의 최종 값이다. 애플리케이션 코드, 테스트, 타임아웃은 바꾸지 않았다.

캡처: `output/playwright-test/login/login-1440x900.png`, `login-1366x768.png`, `login-390x844.png`.

## 구현 중 확인해 해결한 문제

- 계획 후보 OIDC 이미지 `3.1.4`가 registry에 없어 실제 게시된 3.x `3.0.3`으로 고정했다.
- Docker의 Debian HTTP 패키지 요청이 400을 반환해 CA를 설치하고 apt 소스를 HTTPS로 전환했다.
- fixture hostname이 컨테이너 IP로 해석되어 8090 연결이 거부됐다. 내부와 호스트 포트를 모두 8090으로 맞춰 같은 issuer의 discovery HTTP 200을 확인했다.
- fixture userinfo가 이메일을 주지 않아 Better Auth가 callback을 거부했다. 검증된 subject에서 로컬 placeholder 이메일을 만들고 OIDC 로그인을 확인했다.
- 로컬 HTTP 페이지의 `crypto.randomUUID()` 사용 불가를 `getRandomValues` 기반 UUID로 고쳤다. 화면에서 실제 Excel/PDF Job 완료와 다운로드를 확인했다.
- Next standalone Web에 Worker PDF 렌더러를 함께 import해 Playwright 내부 파일이 빠지던 500을 요청 서비스와 생성 Worker 모듈 분리로 해결했다.
- 테스트 컨테이너 IP가 같아 네 번째 로그인에 429가 났다. trace로 확인하고 local/test fixture의 social sign-in 한도만 늘려 rate limit을 유지했다.
- 첫 PDF에서 큰 급여가 잘려 열 너비와 행 배치를 수정했다. parser와 페이지 이미지로 확인했다.
- 열린 Grid 편집기를 저장 버튼이 닫지 않아 마지막 값이 누락됐다. Grid의 `stopEditing()`을 연결하고 브라우저 회귀 검사를 통과했다.

## P1과 운영 전 조건

P1 미검증 항목은 AC07의 abort/rename 전체 fault matrix, AC09의 모든 crash 지점 주입, AC11의 자동 PDF 이미지 회귀, AC13의 위반 fixture와 전이 의존성 deny 자동화, AC14의 axe 및 모바일 전수 검사, AC15의 SIGTERM/연결 수 실측, AC16의 DB와 파일 공동 백업 script와 새 volume 복원 리허설이다. [복구 절차](RECOVERY.md)는 작성했으며 리허설 통과로 표시하지 않는다.

Next build는 통과했지만 fs 경로의 동적 접근으로 Turbopack trace 경고 9건이 남았다. 로컬 이미지에 파일을 포함해 동작은 검증했으며, standalone 추적 범위 정리는 후속이다. 최종 이미지와 모든 납품물의 전이 라이선스 심사도 후속이다. 실제 NAS/IdP/악성코드 검사기/S3, 외부 AI, 전체 Skill 목록과 두 번째 모듈은 연결하지 않았다.

## 2026-09-25 검사 자원 정리와 안내 갱신

성공 기준은 일회성 검사 프로젝트의 컨테이너, 네트워크, 전용 volume과 이미지가 남지 않고 기본 `ax-starter` 실행 환경이 유지되는 것이다. README는 현재 `feat/isu-login` 브랜치의 로그인 코드와 Compose 실행 방식을 설명해야 한다.

- `docker compose ls --all`에서 `ax-starter-grid`는 종료 상태, `ax-starter`는 실행 중임을 확인했다.
- `docker volume inspect ax-starter-grid_test-db ax-starter-grid_test-files`에서 두 volume의 프로젝트 레이블을 확인하고, 두 volume을 참조하는 컨테이너가 없음을 확인했다.
- `docker volume rm ax-starter-grid_test-db ax-starter-grid_test-files`: exit 0.
- 참조 컨테이너가 없는 전용 이미지 `ax-starter-grid-test:latest`와 `ax-starter-grid-test-setup-e2e:latest`를 `docker image rm`으로 제거했다: exit 0.
- 다시 실행한 `docker compose ls --all`에 `ax-starter-grid`는 없고 `ax-starter`의 실행 컨테이너 5개가 남아 있었다. 다른 프로젝트와 공유 이미지, 기본 데이터 volume은 건드리지 않았다.
- `docker compose --profile test config --services`에서 test-db, test-init-files, test-oidc, test-setup-e2e, test-web, test-worker, test 서비스를 확인했다.

## 2026-09-25 공용 SDD 스펙 스킬

성공 기준은 Codex와 Claude Code가 한 스펙 설계 절차를 사용할 수 있게 하고, 공통 작업 규칙은 기존 `AGENTS.md` 하나로 유지하는 것이다. 자연어 요청으로 스킬을 선택할 수 있도록 기능과 적용 범위를 설명에 적고, 첫 실행은 설계와 계획까지만 진행하게 한다.

- `.agents/skills/sdd-spec/SKILL.md`에 스펙 설계 절차를 작성했다. `.claude/skills/sdd-spec/SKILL.md`는 이를 읽는 연결 파일이며 프로젝트 `CLAUDE.md`는 만들지 않았다.
- 두 스킬 폴더에 `python -X utf8`로 `skill-creator/scripts/quick_validate.py`를 실행했다: 각각 `Skill is valid!`.
- `claude --version`: 2.1.281. 자연어 호출 확인을 위해 `claude -p --permission-mode plan --max-turns 3`을 실행했으나 OAuth 세션 만료로 인증에 실패했다. Claude의 실제 자동 선택은 미검증이다.
- Claude Code의 기본 설정에서는 상위 디렉터리에 `CLAUDE.md`가 있으면 프로젝트 `AGENTS.md`가 자동으로 선택되지 않을 수 있다. 이 스킬의 Claude 연결 파일은 `AGENTS.md`를 명시적으로 읽도록 한다. 일반 Claude 작업의 프로젝트 규칙 로드는 별도 확인이 필요하다.
- 이 컴퓨터의 `~/.claude/settings.json`에 `agents-md@builtin`의 `instructionFiles: claude-md-and-agents-md`를 설정했다. JSON 파싱과 Claude Code 2.1.281 버전은 확인했지만 인증 만료로 새 세션에서 실제 규칙 로드는 확인하지 못했다. 이 사용자 설정은 저장소에 포함되지 않는다.

## 2026-09-25 Grid 후속 확장

성공 기준은 일괄편집의 최대 100행에서 범위 선택, TSV 복사와 붙여넣기, 자동 채우기, 저장 전 실행 취소와 다시 실행을 제공하고, 편집 불가 셀이 섞인 붙여넣기는 초안 전체를 유지하는 것이다. 조회형은 현재 불러온 셀의 복사만 허용한다. 저장 성공 때 이력을 비우고 실패나 충돌 때는 초안을 유지한다. 업무 Service의 최종 권한과 rowVersion 판정은 그대로 적용한다.

DataGrid가 범위와 클립보드 이벤트를 처리하고 사원 화면이 불변 초안과 최대 30단계 이력을 관리한다. 변경되지 않은 행 객체는 재사용하고 범위 표시 갱신은 프레임당 한 번으로 묶는다. Vibe HR 코드를 복사하지 않고 동작을 참고해 새로 작성했다.

실행 결과:

- `pnpm check`: exit 0, 경계 검사 53개 소스. Windows worktree의 CRLF 파일도 검사할 수 있도록 Prettier의 줄바꿈 판정을 `auto`로 지정했다.
- `pnpm test`: exit 0, 단위 테스트 17개. TSV 따옴표와 빈 셀, 날짜 윤일과 큰 금액 문자열의 자동 채우기를 포함한다.
- `docker compose -p ax-starter-grid --profile test build test-web test`: exit 0. 기존 fs 경로의 Turbopack trace 경고 9건은 그대로다.
- `docker compose -p ax-starter-grid --profile test run --rm test pnpm check`와 `pnpm test`: exit 0, 경계 검사 53개 소스와 단위 테스트 17개.
- `docker compose -p ax-starter-grid --profile test run --rm test pnpm test:integration`: exit 0, 15개.
- `docker compose -p ax-starter-grid --profile test run --rm test pnpm e2e`: exit 0, 13개. 새 브라우저 검사 5개는 붙여넣기와 실행 취소, 잠긴 셀의 전체 거부, 범위 복사, 드래그 채우기, 새 행 추가의 실행 취소와 다시 실행을 확인했다.

별도 Docker 프로젝트 이름을 써서 기존 로그인 작업의 컨테이너와 데이터를 변경하지 않았다. 대량 데이터 성능 수치와 모바일 범위 편집은 측정하거나 검증하지 않았다.

## 2026-09-25 로그인과 Grid 통합 검증

성공 기준은 ISU 로그인 브랜치와 `main`의 Grid 확장을 합친 상태에서 정적 검사, 단위 검사, 실제 PostgreSQL 통합 검사, 브라우저 흐름, 빌드가 모두 통과하는 것이다. 미검증 P1과 Claude Code OAuth 인증 상태를 통과로 표시하지 않는다.

- `git merge --no-ff main`에서 `PRODUCT.md`와 이 진행 기록에 충돌이 나 두 브랜치의 후속 결정을 보존해 해결했다. Grid 브라우저 검사는 현재 비밀번호 로그인 도우미를 사용하도록 수정했다.
- `pnpm check`: exit 0, 경계 검사 59개 소스. `pnpm test`: exit 0, 단위 검사 25개.
- `docker compose -p ax-starter-ship-20260925 --profile test build test-web test`: exit 0.
- `docker compose -p ax-starter-ship-20260925 --profile test run --rm test pnpm check`: exit 0, 경계 검사 59개 소스.
- 같은 테스트 프로젝트에서 `pnpm test:integration`: exit 0, PostgreSQL 통합 검사 20개.
- 같은 테스트 프로젝트에서 `pnpm e2e`: exit 0, Chromium 브라우저 검사 32개. WebGL 장면과 슬로건 대비 검사도 실행돼 통과했다.
- SDD 스킬 두 폴더의 `quick_validate.py`: 각각 `Skill is valid!`. Claude Code 자연어 자동 선택은 OAuth 인증 만료로 미검증이다.
- `docker compose -p ax-starter-ship-20260925 --profile test down --volumes --remove-orphans`: exit 0. 전용 컨테이너, 네트워크, DB/파일 volume을 제거했다. 참조 컨테이너가 없는 작업 전용 이미지 두 개도 `docker image rm`으로 제거했다. 기본 `ax-starter` 프로젝트는 유지했다.

## 2026-09-26 ISU 수면 배경 선택 시안

성공 기준은 기존 ISU 블록 모델을 사용하는 수면 배경 PNG 10개와 번호별 비교 화면을 만들고, 실제 이미지와 화면 전환을 확인하는 것이다. 사용자 결정 전 배경 탐색이며 로그인 구현 완료를 뜻하지 않는다.

- GPT-6 Sol 작업자가 기존 GLB를 Blender에 불러와 1200x750 PNG 10개, 비교 시트, 재현 스크립트와 장면 파일을 생성했다. 주 세션이 비교 시트와 원본을 직접 확인하고 흰 조명 반사 및 06번의 벽처럼 보이는 지형을 제거하도록 검토했다.
- 산출물: `C:/Users/sp20171217yw/.gstack/projects/ax-starter/designs/isu-water-20260926/`. `index.html`은 로그인 폼 표시와 배경 단독 보기를 지원하고 `contact-sheet.jpg`는 전체 비교 이미지다.
- 작업자 실행: `& 'C:\Program Files\Blender Foundation\Blender 5.2\blender.exe' -b --factory-startup --python 'C:\Users\sp20171217yw\.gstack\projects\ax-starter\designs\isu-water-20260926\render\render_variants.py' -- --all`. 최종 `render/final.log`에서 10개 저장과 Blender 종료를 확인했다. 렌더 합산 147.5초.
- 주 세션 실행: `python -m http.server 8765 --bind 127.0.0.1 --directory C:\Users\sp20171217yw\.gstack\projects\ax-starter\designs\isu-water-20260926`. 브라우저에서 이미지 10개 로딩과 1200x750 해상도, 시안 전환 및 배경 단독 보기 상태를 확인했다.
- 기존 미커밋 로그인 코드와 다른 작업 파일은 수정하지 않았다. 이번 변경은 이 기록뿐이다. 실시간 물결, ISU 상호작용 연결, 실제 GPU 성능, 전체 앱 검사는 이번 시안 작업에서 실행하지 않았다.

## 2026-09-26 ISU 수면 분위기 순환 미리보기

성공 기준은 선택한 04, 05, 06, 08, 09, 10 중 하나로 무작위 시작하고, 같은 3D 장면에서 정해진 순서로 자연스럽게 전환하며 수면과 블록의 포인터 반응을 확인하는 것이다. 유지 45초와 전환 15초를 초기값으로 사용한다.

- GPT-6 Sol이 별도 미리보기를 구현했다. 10 -> 06 -> 05 -> 04 -> 09 -> 08 -> 10 순서이며, 마지막 연결은 라벤더색을 경유한다. 기본 순환은 6분이다.
- 위치: `C:/Users/sp20171217yw/.gstack/projects/ax-starter/designs/isu-water-live-20260926/`. 기존 GLB, 로컬 Three.js와 Draco를 사용한다. `BRIEF.md`, `REVIEW.md`, `report.md`에 범위와 검토 기록을 남겼다.
- 작업자 `node build.cjs`: 번들 생성 완료. 주 세션 `node C:\Users\sp20171217yw\.gstack\projects\ax-starter\designs\isu-water-live-20260926\timeline.test.mjs`: exit 0, `timeline tests passed`.
- 주 세션 `python -m http.server 8766 --bind 127.0.0.1 --directory C:\Users\sp20171217yw\.gstack\projects\ax-starter\designs\isu-water-live-20260926`: 로컬 미리보기 제공. 브라우저에서 무작위 시작 04, 08, 10, 분위기 전환, 포인터 파문, 블록 반응, 일시정지와 재개를 확인했다.
- 1280x720, 1505x1278, 390x844 화면을 확인했다. 모바일 및 세로형 데스크톱의 글자 잘림과 패널 겹침, 전환 버튼 재시작 문제를 수정한 뒤 해당 화면과 버튼 동작을 다시 확인했다.
- 본 로그인 앱에는 아직 반영하지 않았다. 기존 미커밋 로그인 수정과 다른 작업 파일을 보존했다. 전체 앱 검사, 인증 회귀 검사, 실제 GPU 성능 검사 및 모션 감소 설정의 운영 체제 런타임 검사는 미실행이다.

## 2026-09-26 수면 장면과 상호작용 슬로건 실제 로그인 적용

성공 기준은 [수면 로그인 기준](superpowers/specs/2026-09-26-isu-water-login.md)에 따른 실제 로그인 화면의 분위기 순환, 물결, 블록과 글자 반응, 모바일 배치, 인증 회귀 검사다. GPT-6 Sol 구현과 주 세션의 코드 및 실제 화면 검토로 진행했다.

- `LoginScene.tsx`가 새 수면 모듈을 사용한다. 여섯 분위기 무작위 시작, 45초 유지와 15초 전환, 흑요석에서 화이트로 돌아올 때의 라벤더 연결을 적용했다. 미리보기의 고정 발광판을 제거해 블록 접촉 시 흰 막대가 노출되는 원인을 없앴다.
- 슬로건은 로컬 Geist 글리프를 사용하는 실제 3D 객체다. 사각 배경 없이 수면에 반사되고, 포인터 주변 글자가 파문을 따라 움직인 뒤 복귀한다. Share의 기본 세기 0.35와 로그인 성공 시 1을 유지한다. 밝은 장면을 위한 글자 윤곽과 정지 DOM 대체 표시도 제공한다.
- 실제 캡처에서 큰 글자와 모바일 폼 겹침을 발견해 슬로건 크기와 위치, 모바일 상단 장면 영역을 조정했다. 최종 1440x900과 390x844 화면에서 전체 로고, 슬로건과 폼의 분리를 확인했다. 초기 브라우저 검사에서 포인터 파문, 슬로건 접촉 횟수 증가와 콘솔 오류 0건을 확인했다.
- Blender로 생성한 수면 대체 이미지 두 장을 갱신했다. 데스크톱 1920x1080, 모바일 780x1688이며 슬로건을 이미지에 굽지 않아 DOM 대체 글자와 중복되지 않는다. 출처는 `apps/web/public/images/login/provenance.json`과 [재현 기록](../output/water-production/test-plan.md)에 남겼다.
- `pnpm check`: 첫 실행은 새 `isu-water-scene.ts`의 포맷 경고로 실패했다. 해당 파일만 정리한 뒤 최종 exit 0, format/lint/typecheck와 architecture 67개 소스 통과. [로그](../output/water-production/check-final.log).
- `pnpm test`: exit 0, 9개 파일 35개 검사 통과. 순환 경계, 무작위 시작 후보와 반복 글자 산개 후 복귀를 포함한다. [로그](../output/water-production/unit.log).
- Docker 명령 공통 접두사는 `docker compose -p ax-water-20260926 -f compose.yaml -f output/water-production/compose.test.yaml --profile test`다. `build test-web test`: exit 0, Next 빌드 완료. 빌드 시 기존 fs trace 경고 9건과 빌드 환경의 기본 auth secret 경고가 남았으며 실행 환경에서는 Compose의 local/test secret을 사용한다. [최종 빌드 로그](../output/water-production/build-final.log).
- 같은 접두사에서 `run --rm test pnpm test:integration`: exit 0, 4개 파일 20개 검사 통과. [로그](../output/water-production/integration.log).
- 같은 접두사에서 `run --rm test pnpm e2e`: exit 0, 36개 모두 통과, 실패와 건너뜀 0개, 3.7분. SSO, 비밀번호 로그인, 권한, 로딩 중 로그인, 실패 및 모션 감소 대체 화면, 물/블록/슬로건 반응과 복귀를 포함한다. 흰색과 흑요석 장면의 Challenge 및 성공 Share는 실제 글리프와 주변 윤곽 픽셀을 사용한 국소 대비 3:1 이상 검사에 통과했다. [로그](../output/water-production/e2e.log).
- Windows 예약 포트 범위에 걸린 3106 바인딩은 실패했다. 시스템 설정 변경 없이 검사 서버를 18766으로 옮겼다.
- 확인용 실제 앱은 별도 `ax-water-demo-20260926` 프로젝트의 가상 데이터로 `http://127.0.0.1:18700/login`에 실행 중이다. 기본 local volume과 기존 `isu-visual`, `jarvis` 자원은 사용하거나 변경하지 않았다. 실행 방법은 [로컬 실행 기록](../output/water-production/README.md)에 있다.
- 로컬 앱의 OIDC 연결은 외부 18790과 컨테이너 내부 8090의 불일치로 처음 실패했다. 별도 실행 설정에서 둘 다 18790으로 맞춘 뒤 호스트와 Web 컨테이너의 discovery HTTP 200, SSO 시작 HTTP 200을 확인했다. 실제 브라우저에서 SSO 로그인 후 전체 24건 조회와 로그아웃을 확인했다. 비밀번호 로그인과 인증된 `/api/me`도 HTTP 200이었다. 인증 코드는 변경하지 않았다.
- 검사 프로젝트의 컨테이너, 네트워크, volume 소유 라벨을 확인하고 같은 접두사의 `down --volumes --remove-orphans`를 실행해 정리했다. 테스트 이미지 태그도 제거했다. 초기 이미지 두 개는 삭제 조회 때 이미 존재하지 않았다. 실행 중인 확인용 앱의 이미지와 volume, `output/` 증거는 유지했다. [정리 로그](../output/water-production/cleanup.log).
- 작업 전후 SHA-256 비교로 기존 미커밋 `isu-scene.ts`, `isu-blocks.ts`, `isu-glow.ts`, `login-motion.ts`, `next-env.d.ts`, Grid 단위 테스트 두 파일이 바뀌지 않았음을 확인했다. 커밋과 병합은 하지 않았다.
- 실제 GPU의 50fps 기준은 이번에 측정하지 않았으므로 성능 합격으로 표시하지 않는다. 최종 확인용 앱은 가상 계정을 사용하는 로컬 환경이다.

## 2026-09-26 작업 저장과 브랜치 푸시 준비

사용자는 여기까지 작업을 저장하고 푸시하도록 요청했다. 성공 기준은 로그인 관련 변경을 커밋하고 현재 `feat/isu-login-visual` 브랜치의 로컬 HEAD와 원격 HEAD가 일치하는지 확인하는 것이다. `main` 병합과 PR 생성은 이번 요청 범위에 포함하지 않는다.

- `git fetch origin`과 `git ls-remote --heads origin main feat/isu-login-visual`: exit 0. 원격 main은 `a03a6ed6c671afbbcc555eecd24ccc8f08f2ba08`이고 현재 작업 브랜치는 아직 원격에 없었다.
- 인계된 기존 빛 효과 초안 세 파일은 이력 보존용 커밋으로 구분한다. 실제 로그인 적용과 해당 검사, 문서는 별도 커밋으로 묶는다.
- 다른 작업의 `apps/web/next-env.d.ts`, Grid 단위 테스트 두 파일과 `.claude/launch.json`, 내용 차이가 없는 `login-motion.ts`는 커밋 대상에서 제외한다. 로컬 실행 환경과 `output/` 검증 증거는 그대로 유지한다.
- 실행 이미지와 SHA-256을 비교해 앱 소스가 검증 당시와 같음을 확인했다. 새 수면 e2e 파일에 검사 종료 무렵 추가된 `hasWebGL2` 및 선택적 skip 두 곳은 작성자 확인 후 제외하고, 실제 36개 검사를 통과한 이미지 안의 테스트 원본으로 저장했다. 앱 구현을 추가 변경하지 않았다.
- `git diff --cached --check`와 명시한 파일 목록 확인은 통과했다. 다른 작업 파일 및 로컬 전용 실행 자료는 스테이징하지 않았다.

## 2026-09-26 main 병합

사용자가 작업 브랜치의 main 병합을 승인했다. 성공 기준은 검증된 작업 브랜치를 main에 반영하고 원격 main과 로컬 main이 일치하며 기존 미커밋 파일이 보존되는 것이다.

- `git fetch origin` 후 `git rev-list --left-right --count origin/main...origin/feat/isu-login-visual`: `0 31`. main의 새 변경은 없었다.
- GitHub check-runs는 빈 목록, commit status의 total_count는 0이었다. 등록된 원격 CI가 없으므로 원격 CI 통과로 표시하지 않는다.
- 기존 작업 폴더를 유지하고 임시 worktree에서 `git merge --ff-only origin/feat/isu-login-visual`: exit 0. main을 `097eda44b9e8510e61a1d4eb006b12d96744e9ef`로 fast-forward했다.
- `git diff --exit-code origin/feat/isu-login-visual HEAD`: exit 0. 병합 결과가 직전 검증한 브랜치와 같으므로 앱 검사를 다시 실행하지 않았다. 단위 35개, 통합 20개, e2e 36개와 빌드 통과 증거는 앞 절에 있다. 이 병합 기록만 추가한다.

## 2026-09-27 슬로건을 로그인 카드 위의 일반 텍스트로 전환

사용자가 3D 슬로건과 수면 반사를 제외하고, 로그인 카드 바깥 위쪽의 일반 텍스트 배치를 선택했다. 성공 기준은 다음과 같다.

1. 슬로건 두 줄을 로그인 카드와 같은 왼쪽 선에 맞추고 24~32px 간격으로 배치한다. 모바일에서도 카드 위에 표시한다.
2. 3D 글자와 반사, 사각 배경 판, 두꺼운 글자 외곽선을 제거한다. 기존 수면과 ISU의 움직임은 유지한다.
3. 포인터나 터치 주변의 HTML 글자만 작은 파문처럼 움직였다 복귀한다. 반복 동작에도 위치가 누적되지 않으며 모션 감소 설정에서는 움직이지 않는다.
4. 글자가 WebGL 상태와 무관하게 읽히고, Challenge와 Share의 기존 문구 및 로그인 성공 상태를 유지한다. 키보드 로그인과 SSO를 보존한다.

`codex/dom-login-slogan` 브랜치에서 작업한다. 실제 명령과 검사 결과는 완료 후 이 절에 추가한다.

작업 중 사용자가 밝은 배경과 어두운 배경 전환에 맞춘 글자 대비 변경을 요청했다. 초록과 파랑 계열 및 Share 상태는 유지하면서 실제 텍스트 배경에 맞게 명도를 조절하고, 전환 중 가독성도 검사한다. 모바일 정지 대체 이미지의 상단 로고가 잘리는 문제도 함께 확인해 수정 대상으로 기록했다.

- `LoginSlogan.tsx`의 일반 HTML 글자를 로그인 카드 위 28px에 배치했다. 가까운 글자만 최대 약 8px 이동하고 약 0.8초 뒤 복귀한다. 완전한 문장을 접근성 트리에 보존하고, 모션 감소 설정과 페이지 숨김 및 해제 시 애니메이션을 취소한다. 기존 3D 슬로건 모듈과 전용 단위 테스트는 제거했다.
- 밝은 장면과 어두운 장면에 각각 짙은 색과 밝은 색의 초록/파랑 토큰을 사용한다. 데스크톱은 보간된 하늘과 수평선 및 노출의 휘도 추정값으로 색을 고르고, 약 180ms로 전환한다. 모바일의 고정 어두운 바탕과 정지 대체 화면은 밝은 기본색을 사용한다. WebGL 문맥 상실 및 해제 시 기본색을 복원한다. 색 원값은 palette, 역할은 semantic 토큰에 분리했다.
- 모바일 정지 이미지에 `background-position: center top`을 적용해 위쪽 ISU 로고가 잘리지 않게 했다. 최종 캡처에서 초록 큐브와 I/S/U 전체를 확인했다.
- Docker 엔진이 꺼져 있어 `docker desktop start`로 시작했다. 검사 프로젝트는 `ax-dom-slogan-20260927`, 설정은 `compose.yaml`과 `output/dom-slogan-20260927/compose.test.yaml`이다.
- 최종 `pnpm check`: exit 0, format/lint/typecheck 및 architecture 68개 소스 통과. 최종 `pnpm test`: exit 0, 9개 파일 36개 통과. 색상 전환 경계와 여섯 분위기 보간 구간의 추정 배경 대비를 포함한다. [정적 검사](../output/dom-slogan-20260927/check-adaptive.log), [단위 검사](../output/dom-slogan-20260927/unit-adaptive.log).
- 검사 프로젝트의 `run --rm test pnpm test:integration`: exit 0, 4개 파일 20개 통과. [로그](../output/dom-slogan-20260927/integration.log).
- 첫 전체 `run --rm test pnpm e2e`: 41개 중 37개 통과, 4개 실패. 성공 직후 이동으로 인한 관측 실패, 짧은 애니메이션 활성 상태를 늦게 검사한 실패, 밝은 장면의 그림자 대비 부족 두 건을 확인했다. 이동 관측을 gate로 보호하고 애니메이션 상태 변화를 먼저 관측하며 작은 글자 그림자를 보완했다. [첫 실행](../output/dom-slogan-20260927/e2e.log), [보존한 실패 증거](../output/dom-slogan-20260927/first-run-results).
- 위 수정 뒤 `run --rm test pnpm exec playwright test tests/e2e/login-scene.spec.ts tests/e2e/login-water.spec.ts`: 16개 모두 통과, 2.4분. 이후 사용자 요청인 배경별 글자색과 모바일 정지 이미지 수정을 반영한 최종 동일 명령도 16개 모두 통과, 3.2분. 두 번째 결과를 전체 41개 재실행으로 표시하지 않는다. [첫 재검사](../output/dom-slogan-20260927/e2e-retest.log), [최종 재검사](../output/dom-slogan-20260927/e2e-adaptive.log).
- 최종 브라우저 검사는 카드 간격과 정렬, 모바일 겹침/가로 넘침, 반복 마우스 및 터치 반응과 복귀, 실행 중 모션 감소, 정지/로딩 중 텍스트, 로그인 성공 Share 변화, 밝고 어두운 장면의 실제 DOM 색 및 국소 픽셀 대비 3:1 이상을 확인했다. 단위 검사의 보간 휘도는 추정값이며 모든 실제 전환 프레임의 픽셀 검사를 뜻하지 않는다.
- 검사 프로젝트의 최종 `build test-web test`: exit 0. 기존 fs trace 경고 9건과 빌드 시 auth 기본 secret 경고는 남았고, 실행 환경에는 기존 local/test secret이 적용된다. [빌드 로그](../output/dom-slogan-20260927/build-adaptive.log).
- [밝은 장면](../output/dom-slogan-20260927/login-desktop.png), [어두운 장면](../output/dom-slogan-20260927/login-desktop-dark.png), [모바일 정지 화면](../output/dom-slogan-20260927/login-mobile.png)을 저장하고 직접 열어 확인했다. 슬로건에 입체감이나 수면 반사가 없고 로그인 카드 위에 표시된다.
- 검증한 이미지를 기존 `ax-water-demo-20260926`의 `ax-starter-water:local`과 tools 태그로 갱신하고 `up -d --no-build --force-recreate web worker`로 적용했다. 기존 DB와 파일 volume을 유지했으며 migrate/seed를 다시 실행하지 않았다. `http://127.0.0.1:18700/login` HTTP 200 확인.
- 검사 전용 volume과 network의 프로젝트 라벨을 확인한 뒤 `down --volumes --remove-orphans`로 정리했다. 검사 이미지 태그와 참조가 없는 이번 작업 중간 이미지도 정리했다. 실행용 이미지와 데이터, 캡처 및 로그는 보존했다. [정리 로그](../output/dom-slogan-20260927/cleanup.log).
- 원래 남아 있던 미커밋 파일 다섯 개의 SHA-256이 같고, 최종 실행 전후 테스트 파일 해시가 같음을 확인했다. 커밋과 푸시는 하지 않았다. 실제 GPU 성능은 이번에 측정하지 않았다.

## 2026-09-27 슬로건 글자 발광

성공 기준은 `Challenge the Future`와 `Share the Future`의 포인터 및 터치 반응에 가까운 글자만 잠시 빛나게 하고, 반응 후 위치와 그림자가 돌아오며, 모션 감소 설정에서는 효과를 취소하는 것이다. 일반 HTML 글자와 기존 배치, Share 기본 불투명도 0.35를 유지한다.

- [Unseen Studio](https://unseen.co/)의 실제 화면과 공개 클라이언트 스크립트를 확인했다. 중심 제목은 글자 텍스처를 유체 값으로 변형하고 해당 위치의 색과 밝기를 바꾼다. 현재 로그인은 기존 글자별 이동에 브랜드 녹색 및 파랑 그림자를 더해 비슷한 국소 반응을 구현했다. WebGL 글자 셰이더를 복제한 것은 아니다.
- 실행 중인 개발 화면에서 글자를 누를 때 해당 글자의 `transform`과 녹색 그림자가 변하고 복귀하는 것을 확인했다. 사용자 문구, 카드 배치, 인증 코드는 바꾸지 않았다.
- `pnpm check`: exit 0, format/lint/typecheck와 architecture 68개 소스 통과. `pnpm test`: exit 0, 9개 파일 36개 통과.
- 로컬 `pnpm exec playwright test`는 이 PC에 Playwright Chromium 실행 파일이 없어 브라우저 시작 전에 실패했다. `docker compose -p ax-glow-20260927 -f compose.yaml -f output/dom-slogan-20260927/compose.test.yaml --profile test build test-web test`: exit 0. 기존 fs trace 경고 9건과 빌드 시 auth 기본 secret 경고는 남았다.
- 첫 Docker 관련 e2e 실행은 test-web을 시작하지 않아 주소 해석에 실패했다. `up -d test-web` 후 마우스 반복 반응과 모션 감소 검사는 통과했다. 터치 검사는 짧은 활성 상태를 뒤늦게 확인해 실패했다. 상태 변화를 검사 중 기록하도록 수정하고 터치 검사 재실행에서 1개 통과했다. 처음 실행을 전체 통과로 표시하지 않는다.
- 검사 이미지를 기존 `ax-water-demo-20260926`의 로컬 Web와 Worker에 적용했다. DB와 파일 volume은 유지했고 migrate/seed를 다시 실행하지 않았다. Web 컨테이너 이미지 ID와 새 빌드 이미지 ID가 일치하고 `/login` HTTP 200을 확인했다.
- 검사 전용 프로젝트의 컨테이너, 네트워크 및 두 volume의 소유 라벨을 확인한 뒤 `down --volumes --remove-orphans`: exit 0. 실행용 이미지와 데이터는 보존했다. Impeccable detector가 기존 오류 표시의 `border-left`를 경고했으나 이번 변경과 무관해 수정하지 않았다.

## 2026-09-27 방향성 수면과 노을 장면

성공 기준은 수면의 동심원 고리를 없애고 포인터 이동 방향을 따라 반사가 흔들리게 하며, 05 분위기에 실시간 노을을 넣는 것이다. 기존 여섯 분위기 순환, ISU 반응, 로그인 폼과 대체 이미지는 유지한다. 사용자가 촌스럽다고 지적한 슬로건 글자 이동과 바깥 발광은 제거하고 글자 안쪽의 작은 광택으로 바꾼다.

- [Unseen Studio](https://unseen.co/)의 실제 화면과 공개 클라이언트 스크립트를 다시 확인했다. 반사 좌표에 노이즈와 유체 속도 텍스처를 적용하는 방식이다. 현재 앱은 새 렌더 패스 없이 방향성이 있는 포인터 자취로 반사를 변형한다. 동심원 수식과 밝은 고리를 제거했다. 동일한 유체 시뮬레이션을 복제한 것은 아니다.
- 다운로드 폴더의 주황색 노을 이미지는 조명 참고로 사용했다. 이미지 안에 이미 그려진 문구와 로그인 폼은 가져오지 않았다. 05 분위기에 주황색 하늘과 수면, 수평선의 태양을 적용하고 45초 유지와 15초 전환은 유지했다. 실제 데스크톱과 390px 모바일에서 ISU와 폼의 배치를 확인했다.
- `LoginSlogan.tsx`의 글자별 이동과 바깥 색 그림자를 제거했다. 일반 텍스트는 움직이지 않으며 마우스가 있는 글자 안쪽에만 흰 광택을 표시한다. 터치와 모션 감소 상태에서는 광택을 표시하지 않는다. Share 기본 불투명도 0.35와 성공 시 1을 유지한다.
- `pnpm check`: exit 0, format/lint/typecheck와 architecture 68개 소스 통과. `pnpm test`: exit 0, 9개 파일 36개 통과.
- `docker compose -p ax-flow-sunset-20260927 -f compose.yaml -f output/flow-sunset-20260927/compose.test.yaml --profile test build test-web test`: exit 0. 기존 fs trace 경고 9건과 빌드 환경 auth 기본 secret 경고는 남았다. 같은 프로젝트에서 `up -d test-web` 후 로그인 관련 두 파일의 Playwright e2e: 16개 통과, 실패와 skip 0, 3.0분. [검사 로그](../output/flow-sunset-20260927/e2e.log).
- 검증한 runtime 이미지를 `ax-water-demo-20260926`의 Web와 Worker에 적용했다. 기존 DB와 파일 volume을 유지하고 migrate/seed를 다시 실행하지 않았다. Web 컨테이너 이미지 ID는 `sha256:e309f9a961b2f6acc8944682ade3ac103af39bf41309c640077c709a82ad1e97`이며 `/login` HTTP 200을 확인했다.
- 임시 프로젝트 `ax-flow-sunset-20260927`의 전용 컨테이너, 네트워크와 두 volume은 프로젝트 라벨을 확인한 뒤 `down --volumes --remove-orphans`로 정리했다. 참조 컨테이너가 없는 tools 이미지 태그를 제거했고 실행 중인 확인용 앱이 사용하는 runtime 이미지는 보존했다.
- Impeccable detector는 기존 오류 표시의 `border-left` 한 곳을 경고했다. 이번 변경과 관계없어 수정하지 않았다. 실제 GPU의 50fps 기준은 아직 측정하지 않았고, 전체 e2e 41개와 실제 전환 프레임 전수 검사도 이번에 실행하지 않았다.

## 2026-09-27 S 연결부 세 블록과 서리 낀 블록 질감

성공 기준은 S 위아래를 잇는 사선 단을 네 블록에서 세 블록으로 바꾸고 실제 GLB와 정지 대체 이미지까지 일치시키는 것이다. 사용자가 요청한 대로 수면의 기본 일렁임과 포인터 자취를 조금 줄이고, 여러 블록 재질을 비교한 뒤 선택한 서리 낀 푸른색 반투명 질감을 적용한다. 로그인과 모션 감소 대체 동작은 유지한다.

- `isu-layout.ts`의 S 사선 경계 다섯 줄을 네 줄로 줄였다. 전체 블록은 27개에서 26개, S는 10개에서 9개가 됐다. `pnpm exec tsx scripts/export-isu-layout.ts`: exit 0. 배치 및 Blender 입력 단위 검사 두 파일 8개 통과.
- Blender 5.2.1로 `tools/blender/build_isu_blocks.py`를 실행해 GLB와 데스크톱 및 모바일 normal/detail 지도를 다시 만들었다: exit 0, 26개 블록, inward 및 degenerate 0, 고해상도 굽기 합계 230.3초. [전체 미리보기](../output/flow-sunset-20260927/isu-three-preview.png)와 [S 클로즈업](../output/flow-sunset-20260927/isu-three-closeup.png)을 직접 확인했다. 기존 모델과 정지 이미지는 `output/flow-sunset-20260927/before-s-three-blocks/`에 보존했다.
- 같은 새 GLB로 [현재 광택](../output/flow-sunset-20260927/material-opaque.png), [서리 낀 반투명](../output/flow-sunset-20260927/material-frosted.png), [크리스탈](../output/flow-sunset-20260927/material-crystal.png) 세 가지 Blender 비교 렌더를 만들었다. 사용자는 서리 낀 반투명을 선택하고 별도의 푸른 유리 참고 이미지를 제공했다. 실제 WebGL 화면에서는 과한 투과가 블록을 어둡게 만들어 투과율과 파란색 흡수를 낮추고 약한 투명도 및 모서리 광택을 적용했다. 초록 큐브는 선명한 기존 재질을 유지했다. Blender 비교 렌더는 실제 앱의 픽셀과 동일하다고 주장하지 않는다.
- 여섯 분위기의 기본 wave 값을 대략 10~20% 낮추고 포인터 자취 세기를 0.42에서 0.3으로 줄였다. 자취의 폭과 반사 좌표 변형도 줄였다. 동심원 고리는 다시 도입하지 않았다.
- 26블록 실시간 장면의 08 분위기에서 데스크톱 1920x1080 및 모바일 780x910 PNG를 캡처하고 WebP 정지 대체 이미지로 변환했다. 실제 로그인 폼과 슬로건은 캡처 중 숨겨 이미지 안에 들어 있지 않다. [완성 노을 데스크톱](../output/three-block-20260927/final-desktop-sunset.png) 및 [모바일](../output/three-block-20260927/final-mobile-sunset.png) 화면도 직접 확인했다.
- 최종 `pnpm check`: exit 0, format/lint/typecheck 및 architecture 68개 소스 통과. `pnpm test`: exit 0, 9개 파일 36개 통과. 최종 Docker production 빌드: exit 0. 기존 fs trace 경고 9건과 빌드 환경 auth 기본 secret 경고는 남았다.
- 첫 전체 로그인 관련 e2e 16개 중 14개 통과, 2개 실패였다. 블록 선택 검사에서 수면 반사 픽셀을 집은 문제와 새 모바일 정지 이미지의 색 판정값을 확인했다. 포인터 반응 검사는 선택 영역 수정 후 통과했고, 모바일 검사는 실제 초록과 파랑 픽셀 범위를 새 재질에 맞춰 조정한 뒤 통과했다. 최종 이미지에서 `docker compose -p ax-three-block-20260927 -f compose.yaml -f output/three-block-20260927/compose.test.yaml --profile test run --rm test pnpm exec playwright test tests/e2e/login-scene.spec.ts tests/e2e/login-water.spec.ts`: 16개 모두 통과, 실패 및 skip 0, 3.2분. [최종 로그](../output/three-block-20260927/e2e-final-all.log).
- 확인용 `ax-water-demo-20260926`의 Web와 Worker를 최종 이미지 `sha256:b6da9944f35c004b959c460bfbd58f55fce2122e6b81dfe8e037129a69c47141`로 재생성했다. DB와 파일 volume은 유지했고 migrate/seed를 다시 실행하지 않았다. `/login` HTTP 200 및 Web 컨테이너 이미지 ID 일치를 확인했다.
- 일회성 검사 프로젝트 `ax-three-block-20260927`의 컨테이너, 네트워크와 두 volume의 소유 라벨을 확인하고 `down --volumes --remove-orphans`: exit 0. 참조 컨테이너가 없는 tools 검사 이미지 태그를 제거했다. 실행 중인 데모의 runtime 이미지는 보존했다. 실제 GPU 50fps 기준과 전체 e2e 41개는 이번에 실행하지 않았다.

## 2026-09-27 슬로건 초록과 파랑 고정

성공 기준은 Challenge를 한 가지 초록색, Share를 한 가지 파란색으로 모든 분위기에서 표시하고, Share를 로그인 전부터 완전히 보이게 하며 성공 시 문구의 색과 불투명도 변화를 없애는 것이다. 마우스 호버의 글자 안쪽 광택은 각각 밝은 연두와 하늘색으로 표시한다. 인증 결과와 ISU 블록의 기존 성공 반응은 유지한다.

- `LoginSlogan.tsx`의 두 줄은 그대로 두고 색 역할을 고정된 초록 `#4f8b2f` 및 파랑 `#087eb6`으로 설정했다. 호버 광택은 각 색상과 같은 계열의 밝은 색으로 나누었다. Share의 기본 불투명도 0.35, 성공 시 1로 바뀌는 CSS와 페이지의 `data-shared` 상태를 제거했다. 장면의 색 추정 및 슬로건 색 교체 코드와 더 이상 필요 없는 `slogan-contrast.ts` 및 단위 검사도 제거했다.
- 실제 개발 화면에서 10 화이트, 08 흑요석, 05 노을의 두 글자색과 Share 불투명도 1을 확인했다. 밝은 테두리도 시도했으나 노을 화면에서 네온처럼 보여 제거했다. 최종 화면은 고정색과 기존 얇은 그림자만 사용한다.
- `pnpm check`: exit 0, format/lint/typecheck 및 architecture 67개 소스 통과. `pnpm test`: exit 0, 8개 파일 34개 통과. 새 소스의 Docker production 빌드: exit 0. 기존 fs trace 경고 9건과 빌드 환경 auth 기본 secret 경고는 남았다.
- 첫 로그인 관련 e2e 16개 중 15개 통과, 1개 실패였다. 10 화이트 장면에서 고정 초록 글자 내부의 국소 대비가 1.64:1로 이전 3:1 기준에 못 미쳤다. 한 가지 글자색으로 밝은 장면과 어두운 장면 모두에서 같은 내부 대비를 보장할 수 없고, 사용자는 장면별 색 교체를 원하지 않는다. 이 제한을 통과로 표기하지 않는다. 최종 기준인 고정색, Share 성공 전후 상태와 호버 광택 관련 네 검사는 같은 Docker 프로젝트에서 4개 모두 통과, 2.1분. [첫 검사](../output/fixed-slogan-20260927/e2e.log), [재검사](../output/fixed-slogan-20260927/e2e-retest.log). 전체 16개를 이 마지막 CSS 상태에서 다시 실행한 것으로 표시하지 않는다.
- 확인용 `ax-water-demo-20260926`의 Web와 Worker를 이미지 `sha256:fd9dacbd2601bf4dd97e3d60f09242afa6ca472edbc568439a2db71721ecbec0`으로 재생성했다. 기존 DB와 파일 volume은 유지하고 migrate/seed는 다시 실행하지 않았다. `/login` HTTP 200 및 이미지 ID 일치를 확인했다.
- 임시 프로젝트 `ax-fixed-slogan-20260927`의 컨테이너, 네트워크와 두 volume의 소유 라벨을 확인한 뒤 `down --volumes --remove-orphans`: exit 0. 참조 컨테이너가 없는 tools 이미지 태그를 제거하고 실행 중인 runtime 이미지는 보존했다.
## 2026-09-27 공식 ISU CI 색상 대조

성공 기준은 공식 CI 원본의 RGB 값을 확인하고, 로그인 화면의 ISU 블록과 슬로건 기본색을 해당 파랑과 초록으로 일치시키는 것이다. 버튼과 호버 광택은 같은 원색을 기준으로 만들고 실제 화면, 정지 대체 이미지, 관련 검사를 확인한다. 금색, 은색, 연회색은 공식 팔레트로 기록하되 로그인 장면에 필요 없는 장식은 추가하지 않는다.

- 공식 [ISU CI 페이지](https://www.isu.co.kr/kor/prcenter/ci.jsp)와 사용자가 다운로드한 `Downloads/isu_ci_pdf/isu_ci_pdf.pdf`의 RGB 표기를 대조했다. Blue `#008FD4`, Green `#99CA3C`, Gold `#B4985A`, Silver `#A7A9AC`, Light Gray `#E5E4E0`이다.
- 블록 재질의 기본색과 흡수색, 고정된 두 슬로건 색을 공식 파랑과 초록으로 바꿨다. 두 슬로건의 호버 광택은 각각의 CI 색에서 밝힌 색이다. 버튼은 흰 글자 대비를 위해 공식 파랑에 검정을 20% 혼합하고, 호버 시 35% 혼합한다. 계산한 흰 글자 대비는 기본 약 5.27:1, 호버 약 7.16:1이다.
- 패널 배경은 공식 Light Gray를 86% 불투명도로, 테두리는 Silver를 45% 불투명도로 쓴다. Gold는 공식 팔레트에만 기록한다. 수면과 하늘의 여섯 분위기 조명은 브랜드 색상과 별도 연출이며 이번에 바꾸지 않았다.
- 패널색 수정 후 최종 `pnpm check`: exit 0, format/lint/typecheck 및 architecture 67개 소스 통과. `pnpm test`: exit 0, 8개 파일 34개 통과. 단위 검사는 패널색 수정 전에 실행했고 색 변화와 무관한 기존 검사를 다시 실행하지 않았다.
- `docker desktop start` 후 `docker compose -p ax-isu-ci-20260927 -f compose.yaml -f output/isu-ci-20260927/compose.test.yaml --profile test build test-web test`: exit 0. 새 CI 색의 실시간 08 장면에서 1920x1080 및 780x910 PNG를 캡처하고 WebP 정지 대체 이미지로 변환했다. 로그인 폼과 HTML 문구는 이미지에 굽지 않았다.
- 새 정지 이미지로 test-web을 다시 빌드한 뒤 로그인 관련 Playwright 16개 중 15개 통과, 1개 실패. 모바일 검사에서 초록 큐브 윗모서리의 파란 픽셀 하나를 파란 블록 시작점으로 잘못 센 판정 오류였다. 파란 블록 영역으로 판정을 제한한 뒤 해당 모바일 검사 1개 통과. 전체 16개를 판정 수정 뒤 재실행했다고 표기하지 않는다. [첫 로그](../output/isu-ci-20260927/e2e.log), [재검사](../output/isu-ci-20260927/e2e-mobile-retest.log).
- [화이트 화면](../output/isu-ci-20260927/before-glass-login-desktop.png), [흑요석 화면](../output/isu-ci-20260927/before-glass-login-desktop-dark.png), [모바일](../output/isu-ci-20260927/before-glass-login-mobile.png)을 직접 확인했다. 공식 초록의 흰색 대비는 계산상 약 1.93:1이다. 분위기별 문구색을 고정하라는 이전 사용자 요청에 따라 밝은 화면에서 낮은 대비가 남으며 이를 접근성 통과로 표시하지 않는다.
- 패널의 공식 연회색 및 은색 적용 후 최종 Docker production 이미지 빌드: exit 0. 기존 fs trace 경고와 빌드용 기본 auth secret 경고는 남았다. 최종 이미지의 모바일 배치 및 화이트와 흑요석 로그인 관련 Playwright 3개: 모두 통과, [로그](../output/isu-ci-20260927/e2e-final-panel.log). 전체 로그인 16개를 마지막 패널색 변경 뒤 재실행했다고 표기하지 않는다.
- `ax-water-demo-20260926`의 Web와 Worker에 최종 이미지 `sha256:523dbfc4bf4091d39a656e64cbaea01ecae62de88a86bcc1df00d6ed9e79574d`를 적용했다. 두 컨테이너 이미지 ID가 일치하고 `http://127.0.0.1:18700/login` HTTP 200을 확인했다. 기존 DB와 파일 volume을 유지하고 migrate/seed는 다시 실행하지 않았다.
- 검사 전용 프로젝트 `ax-isu-ci-20260927`의 컨테이너, 네트워크 및 두 volume의 소유 라벨을 확인한 뒤 `down --volumes --remove-orphans`: exit 0. 전용 자원이 남지 않았음을 확인하고 참조 컨테이너가 없는 검사 tools 태그를 제거했다. 실행용 runtime 이미지, 로컬 데이터, 캡처 및 로그는 보존했다.
- 기존 다른 작업 파일 다섯 개의 SHA-256이 이전 기록과 같고 `git diff --check`가 통과했다. 이번 변경은 미커밋이며 푸시하지 않았다.

## 2026-09-27 Blender MCP 푸른 반투명 재질 시안

성공 기준은 Blender MCP로 기존 26개 블록을 불러와 매끄러운 푸른 투명 재질을 여러 수준으로 렌더하고, 가장 읽기 좋은 시안을 실제 로그인 WebGL 화면과 정지 대체 이미지에 일치시키는 것이다. 공식 ISU 파랑과 초록의 기준색, S 연결부 세 블록, 로그인 폼의 여백과 인증 동작을 유지한다. MCP 재질 값과 브라우저 픽셀의 차이를 실제 캡처로 확인하고 실행한 검사만 기록한다.

- 현재 Codex 세션에는 Blender MCP 도구가 없었다. Blender Lab의 [공식 MCP 서버](https://www.blender.org/lab/mcp-server/) 소스를 `output/blender-mcp-20260927/vendor`에 격리해 가져오고 Python 환경 및 Blender 5.2 확장도 같은 출력 폴더에 설치했다. 원본 commit은 `ff54e4d8f6b09502f2f466189cca0e52b4a91643`이다. 프로젝트 전역 MCP 설정은 바꾸지 않았다.
- MCP의 `execute_blender_code`로 Blender 5.2.1과 Principled BSDF 입력을 확인하고 기존 GLB의 26개 블록을 불러와 재질과 스튜디오 장면을 만들었다. [아크릴](../output/blender-mcp-20260927/study-acrylic.png), [유리](../output/blender-mcp-20260927/study-glass.png), [프롬프트 수치 그대로](../output/blender-mcp-20260927/study-literal-prompt.png), [균형안](../output/blender-mcp-20260927/study-balanced.png)을 같은 조명에서 비교했다. Transmission 1.0은 내부가 비어 보이고 윤곽이 약해져 균형안의 0.60을 선택했다. Blender 시안의 Roughness는 0.11, IOR 1.46, Coat Weight 0.50, Subsurface Weight 0.06이다.
- MCP가 실행 중인 Blender의 백그라운드 컨텍스트에서 glTF 내보내기는 `active_object` 부재로 실패했다. MCP가 저장한 `.blend`를 Blender CLI로 열어 GLB를 내보냈다. 결과는 26개 노드와 파랑/초록 재질 2개이며 `KHR_materials_transmission`, `KHR_materials_ior`, `KHR_materials_clearcoat`, Draco 압축을 확인했다. Blender SSS는 glTF에 전달되지 않아 브라우저에서 같은 산란을 주장하지 않는다.
- 실제 로그인은 GLB의 물리 재질을 읽고 장면 조명에 맞게 푸른 블록의 투과를 0.68로 조절했다. 초록 점은 공식 CI 색이 유지되도록 불투명하게 두었다. 초반의 과한 스튜디오 반사와 거의 보이지 않는 단일 광원을 비교한 뒤 넓게 흐린 스튜디오 반사를 파란 블록에만 적용했다. [브라우저 화이트 비교](../output/blender-mcp-20260927/login-white-blurred-env.png)와 [08 분위기 정지 장면](../output/blender-mcp-20260927/still-desktop.png)을 직접 확인했다.
- 원본 모델을 출력 폴더에 백업하고 재질 포함 GLB로 교체했다. `tools/blender/build_isu_blocks.py`에도 동일한 재질 내보내기를 반영했다. 제한된 재현 검사 `blender --background --factory-startup --python tools/blender/build_isu_blocks.py -- --layout tools/blender/isu-layout.json --out output/blender-mcp-20260927/generator-check/isu-blocks.glb --limit 1`: exit 0. 26개 노드와 2개 재질 및 glTF 확장을 확인했다. 전체 고해상도 굽기를 다시 실행했다고 표기하지 않는다.
- [데스크톱](../output/blender-mcp-20260927/still-desktop.png)과 [모바일](../output/blender-mcp-20260927/still-mobile.png)의 08 실시간 장면을 다시 캡처했다. 로그인 폼과 HTML 문구를 숨긴 캡처를 WebP 정지 대체 이미지로 변환했다.
- 최종 소스의 `pnpm check`: exit 0, format/lint/typecheck 및 architecture 67개 소스 통과. `pnpm test`: exit 0, 8개 파일 34개 통과. 최종 정지 이미지가 포함된 Docker production 빌드: exit 0.
- 최종 이미지의 로그인 관련 Playwright 첫 실행은 16개 중 15개 통과, 흑요석의 로그인 후 Share 대비 검사 1개 실패였다. 소프트웨어 렌더링에서 픽셀 캡처가 길어져 최초 150초 제한에 걸렸다. 전체 화면 캡처는 별도 시안에 이미 있으므로 테스트에서 제거했고, 다시 실행하자 검사 완료 시점에 배경이 08 흑요석에서 10 화이트로 넘어간 상태를 여전히 어두운 배경으로 판정해 국소 대비 2.22:1이 검출됐다. 문구의 DOM 색은 고정돼 있었다. 실제 측정 후 배경이 08 유지 상태일 때만 3:1을 요구하도록 수정했고, 소프트웨어 렌더링의 제한 시간을 180초로 조정했다. 해당 흑요석 검사 최종 재실행은 1개 통과, [첫 전체 로그](../output/blender-mcp-20260927/e2e-final.log), [재검사 전 오류](../output/blender-mcp-20260927/e2e-obsidian-retest.log), [최종 재검사](../output/blender-mcp-20260927/e2e-obsidian-final.log). 수정 후 전체 16개를 다시 실행했다고 표기하지 않는다.
- 테스트 수정 뒤 `pnpm check`: exit 0, architecture 67개 소스 통과. 미리 실행한 단위 검사 34개 통과 결과는 유지했다. 소프트웨어 SwiftShader에서 5초간 프레임 증가량을 전후 각각 27과 24로 관측했으며 이는 사용자 GPU의 실측 fps를 뜻하지 않는다. 실제 GPU의 50fps 기준은 이번에 검증하지 않았다.
- 확인용 `ax-water-demo-20260926`의 Web와 Worker에 최종 이미지 `sha256:3ef696a50ebe63aa22d9f546baf4584fa7fe2dab1770fbbebaae5a6fab6f5ff5`를 적용했다. 두 컨테이너 이미지 ID가 일치하고 `http://127.0.0.1:18700/login` HTTP 200을 확인했다. 기존 DB와 파일 volume을 유지했고 migrate/seed는 다시 실행하지 않았다.
- 검사 프로젝트 `ax-glass-mcp-20260927`의 전용 컨테이너, 네트워크와 두 volume은 소유 라벨을 확인한 뒤 `down --volumes --remove-orphans`: exit 0. 전용 자원이 남지 않은 것을 확인하고 참조 컨테이너가 없는 tools 이미지 태그를 제거했다. 데모가 참조하는 runtime 이미지와 데이터 및 검증 캡처는 보존했다. 격리한 Blender MCP 백그라운드 프로세스도 명령줄과 포트 9879를 확인한 뒤 종료했다.
- 기존 다른 작업 소유의 로컬 파일 다섯 개는 SHA-256이 모두 같고 `git diff --check`가 통과했다. 변경은 현재 브랜치의 미커밋 작업이며 푸시하지 않았다.

## 2026-09-27 수면 반사와 블록 빛 반응, 빠른 분위기 순환

성공 기준은 사용자가 확인한 대로 각 분위기를 15초 유지하고 5초에 걸쳐 다음 분위기로 부드럽게 바꾸는 것이다. 수면의 블록 반사에서 반복되는 밝은 사각 면을 줄이고, 포인터가 블록 위에 있을 때만 작은 조명 반응이 나타나며 떠나면 복귀하게 한다. 장면은 청록 일출, 푸른 낮, 노을 일몰, 라벤더 잔광, 비 오는 저녁, 흑요석 밤 순서로 돌린다. 해가 지평선 아래에서 올라와 블록의 빛과 수면의 빛길에 영향을 주고, 노을에서 다시 수면 아래로 내려가며 어두워진다. 터치와 모션 감소 설정에서도 로그인 사용성을 유지하고, 실제 화면과 관련 검사를 확인한다.

1. 분위기 시간 변경 후 단위 검사에서 15초 유지와 5초 전환 경계를 확인한다.
2. 추가 렌더 단계 없이 기존 수면 셰이더의 반사 왜곡과 밝기만 조정하고 데스크톱 및 모바일 캡처에서 반사를 확인한다.
3. 기존 블록 선택 판정에 조명 하나를 연결해 호버와 터치 반응, 복귀를 검사한다.
4. 정지 대체 이미지와 실행 중인 로컬 로그인 화면을 새 장면에 맞추고 실제 실행한 검사를 기록한다.
5. 참고 사진은 수면 반사의 깊이, 잘게 부서진 태양광, 수평선의 명암 기준으로만 사용한다. 사진 안의 숲, 배와 워터마크는 가져오지 않는다.

- 사용자 확인에 따라 `HOLD_SECONDS=15`, `TRANSITION_SECONDS=5`로 바꿨다. 순서는 06 청록 일출, 10 푸른 낮, 05 노을, 04 라벤더 잔광, 09 비 오는 저녁, 08 흑요석 밤으로 재배열하고 밤에서 일출로 직접 이어지게 했다. `sunArc`는 06에서 수평선 아래부터 올라와 10에서 높아지고 05에서 내려가 04 전에 사라진다. 지평선의 얇은 빛, 블록에 닿는 방향광과 수면 위의 끊어진 빛길이 같은 위치를 따른다.
- `isu-water.ts`는 반사 샘플을 전경으로 갈수록 넓게 번지게 하고 밝은 사각 면의 피크를 낮췄다. 포인터 자취는 기존 방향성 왜곡을 유지하고 동심원 고리는 다시 넣지 않았다. `isu-water-scene.ts`에 블록 선택 위치를 따라오는 작은 조명 하나를 추가했다. 마우스가 떠나면 감쇠한다. 터치 시작에는 즉시 한 프레임을 그려 짧은 탭이 다음 렌더 프레임 전에 끝나도 빛 반응이 보이게 했다.
- `Downloads/참고이미지`의 `물비치는질감.png`, `물의질감및 해 표현.PNG`, `지평선끝표현.jpg`를 직접 열었다. 첫 사진의 깊이에 따른 반사 흐림, 두 번째 사진의 잘게 부서진 햇빛, 세 번째 사진의 수평선 명암만 참고했다. 사진 픽셀과 워터마크는 제품 파일에 넣지 않았다.
- [일출](../output/water-light-20260927/sunrise.png), [푸른 낮](../output/water-light-20260927/day.png), [노을](../output/water-light-20260927/sunset.png), [모바일 노을](../output/water-light-20260927/mobile-sunset.png), [블록 호버](../output/water-light-20260927/hover-glint.png)를 같은 WebGL 장면에서 캡처해 직접 확인했다. 소프트웨어 렌더링이 느려 최초 캡처에서는 06 유지 시간을 지나 10이 찍혀 가상 RAF 시간으로 사진 시점을 고정했다. 두 번째 시각 확인에서 가까운 반사를 더 흐리게 하고 낮 팔레트를 청록빛으로 수정했다. 일부 캡처는 지속 렌더링 중 스크린샷 대기 시간에 걸려 작은 시간 간격으로 계속 렌더하도록 고친 뒤 성공했다.
- 08 장면의 [데스크톱 정지 이미지](../output/water-light-20260927/still-desktop.png)와 [모바일](../output/water-light-20260927/still-mobile.png)을 다시 캡처했다. 모바일 첫 페이지 캡처는 화면 아래의 빈 공간까지 포함해 부적절했으므로 캔버스 영역만 잘라 780x908 PNG로 다시 저장했다. 폼과 HTML 문구를 숨긴 채 두 PNG를 WebP 대체 이미지로 변환했다. 최종 WebP는 데스크톱 1920x1080 54264바이트, 모바일 780x908 21956바이트다.
- 최종 `pnpm check`: exit 0, format/lint/typecheck 및 architecture 67개 소스 통과. `pnpm test`: exit 0, 8개 파일 35개 통과. 제한된 분위기 경계 단위 검사에서 새 순서, 15초와 5초, 일출 및 일몰 높이를 확인했다. Docker production 이미지 빌드 exit 0. Impeccable detector의 변경 UI 검사 결과는 빈 목록이었다.
- 첫 로그인 관련 포인터, 터치 및 모바일 e2e 세 개 중 두 개 통과, 빠른 터치 하나 실패. 느린 브라우저에서 탭 명령이 관측 3초보다 오래 걸려 빛 반응이 기록되지 않았다. 터치 시작 즉시 한 프레임을 그리게 하고 관측 시간을 늘린 뒤 해당 검사 1개 통과, [첫 로그](../output/water-light-20260927/e2e-interaction.log), [재검사](../output/water-light-20260927/e2e-touch-retest.log).
- 낮과 밤의 로그인 전후 문구색 검사 첫 실행은 낮 장면에서 180초 제한에 걸렸다. 소프트웨어 렌더러의 텍스트 픽셀 캡처가 로그인 검사 전후에 중복으로 오래 걸렸다. 두 장면의 로그인 검사는 DOM 색과 불투명도 유지에 집중하고, 두 문구의 픽셀 대비는 정지 대체 화면 검사에 남겼다. 최종 세 검사 모두 통과, [첫 실행](../output/water-light-20260927/e2e-mood-signin.log), [최종](../output/water-light-20260927/e2e-mood-signin-retest.log). 마지막 상태에서 로그인 e2e 전체를 다시 실행했다고 표기하지 않는다.
- 최종 이미지 `sha256:304fb0e9d06931221e78698c2ed244b41b414a794927f7250989eafdc10810d3`를 `ax-water-demo-20260926`의 Web와 Worker에 적용했다. `/login` HTTP 200과 두 컨테이너의 이미지 ID 일치를 확인했다. 서버의 모바일 정지 WebP SHA-256도 작업 파일과 일치했다. 기존 DB와 파일 volume을 유지하고 migrate/seed는 다시 실행하지 않았다.
- 전용 프로젝트 `ax-water-light-20260927`의 컨테이너, 네트워크, 두 volume은 프로젝트 라벨 확인 후 `down --volumes --remove-orphans`로 정리했다. 참조 컨테이너가 없는 tools 이미지 태그를 제거하고 데모의 runtime 이미지는 보존했다. 실제 사용자 GPU의 fps는 측정하지 않았다.
- 작업 전부터 있던 다른 작업 소유 파일 다섯 개의 SHA-256은 모두 같았다. `git diff --check`와 문서, 코드의 금지 문자 검사도 통과했다. 이 브랜치의 로그인 작업은 아직 커밋하거나 푸시하지 않았다.

## 2026-09-27 현재 로그인 작업 main 반영

사용자가 현재 로그인 시안을 main에 푸시하도록 요청했다. 성공 기준은 로그인 관련 파일만 커밋하고 원격 main을 fast-forward로 갱신한 뒤 원격 SHA가 최종 커밋과 일치하는 것이다. 기존 다른 작업 파일 다섯 개와 로컬 실행 데이터는 보존한다.

- `git fetch origin`: exit 0. `git rev-list --left-right --count origin/main...HEAD`: `0 0`. 작업 시작 시 원격 main, 로컬 main, 현재 브랜치 HEAD는 모두 `3f29260236b8954dcf9bb6bf145a26da28b1eebd`였다.
- 다른 작업 파일 다섯 개의 SHA-256은 `output/dom-slogan-20260927/preserved-files.json`과 모두 일치했다. 로그인 소스, 자산, 검사와 문서만 스테이징한다.
- 로그인 관련 31개 경로만 명시적으로 `git add`했다. `git diff --cached --check`: exit 0. 스테이징 목록에서 `login-motion.ts`, `next-env.d.ts`, Grid 단위 검사 두 파일과 `.claude/launch.json`을 제외했다. 금지 문자 검사와 기존 다섯 파일 SHA-256 확인도 통과했다.
- `git commit -m "feat(login): refine ISU water scene and branding"`: exit 0, `26b73c8e13b01716583d1d2e8ea90f6fbc4b0588`, 31개 파일. `git push origin HEAD:main`: exit 0, 원격 main은 `3f29260`에서 `26b73c8`로 fast-forward됐다. `git ls-remote origin refs/heads/main`은 해당 전체 SHA와 일치했고 `origin/main...HEAD`은 `0 0`이었다.
- 첫 푸시 뒤 남은 작업 트리 변경은 원래 제외한 네 tracked 파일과 `.claude/launch.json`뿐이다. 다른 작업 파일 다섯 개의 SHA-256은 다시 확인해 모두 같았다.

## 2026-09-27 로그인 시각 작업 인계

사용자가 다른 작업 공간에서 현재 시안의 마음에 들지 않는 부분을 수정하려고 인계를 요청했다. 성공 기준은 현재 main 기준, 화면과 코드 구조, 재현 경로, 검증 범위, 남은 제약과 별도 로컬 변경을 한 파일로 정확히 정리해 다른 체크아웃에서도 읽을 수 있게 하는 것이다.

- 인계 작성 전 `HEAD`, 로컬 main과 원격 main은 `3bad3832977c53ab694449fcf959a85cee8fe5d6`으로 일치했다. 확인용 `/login`은 HTTP 200이고 Web 이미지는 `sha256:304fb0e9d06931221e78698c2ed244b41b414a794927f7250989eafdc10810d3`였다. 다른 작업 소유 파일 다섯 개의 해시도 이전 기록과 같았다.
- `docs/LOGIN_VISUAL_HANDOFF_2026-09-27.md`를 작성했다. 현재 동작과 파일 경계, 검증 결과, 시각 캡처의 로컬 경로, 사용자 불만이 아직 특정되지 않았다는 점을 구분했다. 인계 파일에서 참조한 다섯 PNG가 현재 PC에 존재함을 확인했다. `git diff --check`와 문서의 금지 문자 검사는 통과했다. 앱 소스는 이 인계 작업에서 수정하지 않았다.

## 2026-09-27 연속 하루와 수면 질감

성공 기준은 고정 장면 여섯 개를 해 위치로 계산하는 2분 연속 하루로 바꾸고(밤 약 15초, 새벽과 노을 각각 약 11.5초, 해는 카메라 뒤 동쪽에서 떠서 정면 서쪽으로 짐), 대기 산란 하늘, 구운 잔물결 법선과 각도별 반사율을 쓰는 수면, 작은 파동 계산 호버 물결로 교체하는 것이다. 슬로건, 로그인 카드, 인증 코드, `LoginScene.tsx`, 모션 감소 대체와 입력 중 억제는 유지한다. 설계는 [연속 하루와 수면 설계](superpowers/specs/2026-09-27-login-daylight-water-design.md), 실행 계획은 [구현 계획](superpowers/plans/2026-09-27-login-daylight-water.md)이다.

- `isu-day-cycle.ts`: 위도 45도, 적위 16도 궤적과 밤 가속 2.2배. 노을에서 해가 U 바로 옆에 있어 사용자 피드백 뒤 계획의 적위 15도를 16도로 옮겼다. 사전 계산 기준 밤 14.46초, 새벽과 노을 각각 11.78초, 정오 고도 61도, 일몰 지점 1440x900 화면 x 약 62.4%.
- `isu-atmosphere.ts`, `isu-sky.ts`: 레일리, 미, 오존, 행성 그림자 단일 산란을 CPU 함수와 256x128 하늘 LUT 셰이더가 같은 상수로 계산한다. 해 원판, 별, 밤하늘 바닥값과 수평선 대기광을 더했다. 미 산란은 해 쪽 하늘이 하얗게 뿌옇지 않도록 표준값의 약 35%로 낮췄다.
- `tools/blender/bake_water_normals.py`: Blender 5.2.1 Ocean 모디파이어 높이 한 프레임을 주기 경계 차분으로 법선 지도로 만든다. 첫 실행은 상대 캐시 경로 때문에 굽기 파일이 생기지 않았고 Blender가 예외에도 exit 0을 냈다. 절대 경로와 `--python-exit-code 1`로 고친 뒤 exit 0, 1024px 이음새 차 0.0052(이웃 0.0053), 저장 오차 0.0042/0.0061, WebP 70296/29834바이트. [굽기 로그](../output/daylight-water-20260927/bake-normals.log).
- `isu-water.ts`, `isu-ripples.ts`, `isu-water-scene.ts`: 수면은 법선 세 겹, Schlick 반사율(3제곱 연출값), 상한 6의 GGX 반짝임, 먼바다 색 안개를 쓴다. 호버는 256x256 파동 방정식이며 반사 흔들림은 0.004 이하다. EffectComposer에 빛 번짐, 출력 변환(ACES), 채도 1.15와 대비 1.05 보정, 디더링을 넣었다.
- 사용자가 중간 캡처를 보고 "빛이 너무 세다, 초록 블록이 너무 어둡다"고 했다. 해 원판과 빛 번짐, 반짝임 상한, 미 산란을 줄이고 초록 블록 발광색을 CI 초록으로 바꿨다. 수평선 아래 회색 띠는 거리 150 너머 수면을 빨강으로 칠하는 실험으로 먼 수면이 원인임을 확인한 뒤 먼바다 색 안개로 고쳤다. 밤하늘 바닥값을 올리며 대기 단위 검사의 밤 기준을 한낮 천정의 2%에서 4%로 완화했다. 호버 물결은 처음 값에서 보이지 않아 빨강 표시로 파동 계산이 정상임을 확인한 뒤 세기를 올렸다.
- `pnpm check`: exit 0, 아키텍처 70개 소스 통과. `pnpm test`: exit 0, 9개 파일 40개 통과. 첫 전체 단위 검사는 보존 파일 백업을 `output/.../tests/unit/`에 둬서 vitest 경로 필터가 백업 Grid 검사 2개 파일을 실행해 실패했다. 백업을 `preserved.tar`로 묶은 뒤 통과. [검사](../output/daylight-water-20260927/check.log), [단위 검사](../output/daylight-water-20260927/unit.log).
- 성능: 앱 내장 브라우저(GTX 1060, ANGLE D3D11, 1440x900, DPR 1)에서 10초 평균 143.96fps(모니터 주사율 상한). 처음 Playwright 창 측정 10fps는 게임이 GPU를 99% 쓰던 때였고, 같은 부하에서 이전 데모도 8.3fps였다. 다른 GPU와 실제 휴대폰은 측정하지 않았다.
- `docker compose -p ax-daylight-water-20260927 -f compose.yaml -f output/daylight-water-20260927/compose.test.yaml --profile test build test-web test`: exit 0. 기존 fs trace 경고와 빌드 환경 auth 기본 secret 경고는 남았다. Git Bash의 경로 변환 때문에 첫 캡처 실행이 모듈을 찾지 못해 `MSYS_NO_PATHCONV=1`로 다시 실행했다. SwiftShader에서 등장 뒤 시각이 3초 넘게 밀려 보정값을 2.21초에서 5.7초로 고쳤고, 최종 캡처 9건의 시간대 이름은 모두 목표와 같았다. [캡처 로그](../output/daylight-water-20260927/capture.log), [노을](../output/daylight-water-20260927/sunset.png), [모바일 노을](../output/daylight-water-20260927/mobile-sunset.png), [호버 후](../output/daylight-water-20260927/hover-after.png).
- 정지 대체 이미지: 고정 seed로는 모바일이 노을로 찍혀, 황혼 고도 -5도 아래까지 진행한 뒤 찍도록 바꿨다. 고도 -5.61도, 데스크톱 1920x1080 93642바이트, 모바일 780x908 31844바이트. 폼과 HTML 문구는 넣지 않았다.
- 새 정지 이미지로 재빌드한 뒤 `run --rm test pnpm exec playwright test tests/e2e/login-scene.spec.ts tests/e2e/login-water.spec.ts`: 20개 통과, 실패와 skip 0, 9.4분. 새 검사는 수면 법선 실패 대체, 카드 위 포인터, 수면 탭이고 입력 중 해 정지와 호버 복귀 단언을 기존 검사에 더했다. [e2e](../output/daylight-water-20260927/e2e.log). 전체 e2e 41개는 실행하지 않았다.
- 설계와 다른 점: 하늘은 처음부터 LUT로 계산했다. 법선 지도는 렌더러 전에 불러온다. 정지 이미지는 -3도 대신 -5.6도다. 반사율은 3제곱이다. `data-ripple-energy`는 넣은 세기를 벽시계 시간으로 줄인 값이다. 적위는 16도다. 빛 번짐 기준 10에 해 원판(정오 약 9.2)과 반짝임(상한 6)이 닿지 않아 실제로는 블록의 강한 반사광만 번지고 해 광채는 하늘 LUT가 만든다.
- 새 문맥 검토자의 전체 검토: Critical 0, Important 2. 빛 번짐 설명이 사실과 다른 점은 모습을 유지하고 주석과 `provenance.json`을 고쳤다. 쓰이지 않는 4x MSAA 타깃은 `composer.renderTarget1.samples = 0`으로 없앴다. Minor 5건(물결 에너지 감쇠 순서, 144Hz 선분 덮어쓰기, 화면 아래 파동 영역 가장자리, 셰이더 이식성, 렌더러 생성 뒤 예외 정리)은 [다음 단계 계획](LOGIN_VISUAL_NEXT_PLAN_2026-09-28.md)에 넘겼다.
- 사용자 요청으로 촌스러움의 원인 분석과 수면, 블록, 톤 단계별 개선 계획을 [다음 단계 계획](LOGIN_VISUAL_NEXT_PLAN_2026-09-28.md)에 적었다. 구현은 하지 않았다.
- 검토 반영 뒤 최종 이미지 `sha256:70db21ce1ee9f577229f37dfbe3508918c9336c965513d607cbd3eebdab8c37d`로 같은 로그인 e2e를 다시 실행했다: 20개 통과, 실패와 skip 0, 8.6분. [최종 e2e](../output/daylight-water-20260927/e2e-final.log). 최종 `pnpm check` exit 0, `pnpm test` 9개 파일 40개 통과.
- 이 이미지를 `ax-starter-water:local`로 태그해 `ax-water-demo-20260926`의 Web와 Worker를 `up -d --no-build --force-recreate web worker`로 다시 만들었다. `/login` HTTP 200, 두 컨테이너 이미지 ID가 위 ID와 같다. DB와 파일 volume을 유지했고 migrate/seed는 실행하지 않았다.
- 검사 프로젝트 `ax-daylight-water-20260927`의 컨테이너 5개가 모두 이 프로젝트 라벨임을 확인한 뒤 `down --volumes --remove-orphans`로 컨테이너, 네트워크, test volume 2개를 정리했다. 참조 컨테이너가 없는 `ax-daylight-water-tools:20260927` 태그를 지웠고 데모가 쓰는 runtime 이미지는 보존했다.
- 다른 작업 소유 파일 다섯 개의 SHA-256은 작업 전 기록과 모두 같다. 로그인 관련 파일만 커밋한다.

## 2026-09-28 Blender 5.2.1 설치

성공 기준은 이 PC에서 기존 3D 작업에 사용한 Blender 5.2.1을 실행하고, 백그라운드 Python API가 정상 작동하는지 확인하는 것이다.

- `winget show --id BlenderFoundation.Blender --exact --source winget --accept-source-agreements`: 공식 Blender Foundation 패키지 5.2.1과 설치 파일 SHA-256 확인.
- `winget install --id BlenderFoundation.Blender --exact --version 5.2.1 --source winget --accept-package-agreements --accept-source-agreements --silent --disable-interactivity`: 공식 MSI 다운로드와 해시 검증 후 관리자 권한 확인 단계에서 대기해 명령을 중단했다. 이후 `winget list --id BlenderFoundation.Blender --exact --source winget --accept-source-agreements`에서 5.2.1 설치를 확인했다.
- 공식 Windows ZIP도 내려받아 게시된 SHA-256 `0e631dad7d0cad6d5d18abdd2e2550f6c0213215334eda00ddbd3d22b96ecb2c`와 일치함을 확인하고 사용자 계정에 압축 해제했다. 중복 사본과 임시 ZIP의 삭제 명령은 자동 정책에 의해 거부돼 두 파일이 남아 있다.
- `C:\Program Files\Blender Foundation\Blender 5.2\blender.exe --background --factory-startup --python-exit-code 1 --python-expr ...`: exit 0, `BLENDER_OK 5.2.1 LTS`. 현재 Codex 설정에는 Blender MCP 서버가 등록되지 않았다.

## 2026-09-28 Blender Lab MCP 연결

성공 기준은 공식 Blender Lab 확장과 MCP 서버를 설치하고, 실행 중인 Blender 5.2.1에서 읽기 전용 MCP 도구 호출이 성공하는 것이다.

- 공식 소스 `https://projects.blender.org/lab/blender_mcp.git`를 사용자 계정의 `Programs/BlenderMCP`에 복제했다. HEAD는 이전 시안 작업에 사용한 `ff54e4d8f6b09502f2f466189cca0e52b4a91643`과 일치한다.
- Blender CLI `extension build`로 `mcp-1.0.0.zip` 생성, `extension install-file --repo=user_default --enable`로 설치: 둘 다 exit 0. Blender 백그라운드 실행에서 `bl_ext.user_default.mcp` 활성화를 확인했다.
- `uv tool install`로 해당 소스의 MCP 서버 1.0.2 설치: exit 0. Blender 확장에 필요한 온라인 접근 설정을 켜고 사용자 환경 설정을 저장했다.
- `codex mcp add blender -- C:\Users\kms\.local\bin\blender-mcp.exe`: exit 0. `codex mcp get blender`에서 활성화된 stdio 서버 설정을 확인했다.
- Blender GUI 프로세스 PID 48560을 실행하고 `127.0.0.1:9876` 수신을 확인했다. 별도 MCP 클라이언트가 도구 26개를 조회하고 읽기 전용 `get_objects_summary`를 호출했다: `isError=False`, 기본 Scene과 Cube 응답 확인.
- 최초 Codex 세션의 도구 목록은 갱신되지 않아 앱을 재시작했다. 재시작 후 Blender MCP 도구 26개가 표시됐다. Blender 프로세스가 종료된 상태여서 GUI를 다시 실행했고, 실제 Codex MCP `get_objects_summary` 호출이 `isError=false`로 기본 Scene과 Cube를 반환했다.

## 2026-09-28 로그인 수면과 톤 단계 A/C

성공 기준은 사용자가 선택한 단계 A/C를 함께 적용해 잔잔한 수면, 거리별 반사 흐림, 절제된 시간대 색, 안정된 노출을 만들고 기존 로그인, 모바일, 모션 감소 동작을 유지하는 것이다. 수면 기준 질문에는 답이 없어 잔잔한 호수를 기본으로 적용했다. 블록 재질 단계 B는 세 후보 캡처를 본 뒤 선택하기로 했다.

- `isu-water.ts`에서 세 겹 스크롤 법선을 여덟 방향의 분산 파동과 느린 바람 얼룩으로 바꿨다. 구운 법선은 미세 거칠기에만 사용한다. Reflector 밉맵과 세로 샘플로 거리별 흐림을 만들고 Schlick 5제곱, 법선 분산 기반 거칠기, 제한된 수평선 안개를 적용했다. `isu-ripples.ts`의 모바일 하단 영역과 빠른 포인터 이동 선분, 같은 프레임 에너지 감쇠를 고쳤다.
- `isu-atmosphere.ts`의 황혼에 청회색 대기광을 더하고, `isu-water-scene.ts`의 노출을 해 고도별 고정 곡선으로 바꿨다. 밤과 황혼의 블록 기본 발광과 스튜디오 반사 세기도 하늘 밝기에 연동했고 로그인 성공 반응은 유지했다. 같은 정오 조건에서 [ACES](../output/playwright/login-water-aces-noon-20260928.png), [AgX](../output/playwright/login-water-agx-noon-20260928.png), [Neutral](../output/playwright/login-water-neutral-noon-20260928.png)을 캡처해 채도 추가 보정을 제거한 ACES를 유지했다. 별 해시와 역순 smoothstep도 수정했다.
- [밤](../output/playwright/stage-ac-night.png), [새벽](../output/playwright/stage-ac-dawn.png), [일출](../output/playwright/stage-ac-sunrise.png), [정오](../output/playwright/stage-ac-noon.png), [일몰](../output/playwright/stage-ac-sunset.png), [황혼](../output/playwright/stage-ac-dusk.png), [모바일](../output/playwright/stage-ac-mobile.png)에서 WebGL 준비 상태를 확인하고 캡처했다. 10초 동안 5장을 캡처한 [수면 시작](../output/playwright/water-motion-0.png), [중간](../output/playwright/water-motion-2.png), [끝](../output/playwright/water-motion-4.png)에서 프레임은 161에서 849로 증가했다. 노을의 U 블록 역광 과노출은 단계 B의 재질 검토 대상으로 남긴다.
- 새 황혼 장면에서 카드와 슬로건을 숨겨 데스크톱 1920x1080, 모바일 780x910 정지 이미지를 다시 만들었다. 캡처 원본은 [데스크톱](../output/playwright/still-ac-desktop.png), [모바일](../output/playwright/still-ac-mobile.png)이며 WebP는 ffmpeg libwebp 품질 86으로 변환했다. `provenance.json`에 재현 경로를 갱신했다.
- `pnpm install --frozen-lockfile`: exit 0. 최종 `pnpm check`: exit 0, 경계 70개 소스. `pnpm test`: exit 0, 9개 파일 40개. `pnpm build`: exit 0. 기존 fs trace 경고 9건과 빌드 환경의 기본 auth secret 경고는 남았다. Impeccable detector 결과는 빈 목록이고 `git diff --check`도 통과했다.
- 작업 전용 Chrome 설정 `output/playwright/host.config.ts`로 장면 관련 Playwright 7개를 실행해 모두 통과했다. 마지막 블록 조명 및 정지 이미지 변경 뒤 관련 2개도 다시 통과했다. 저장소 기본 Playwright 실행은 브라우저 미설치로 실패했고 브라우저 다운로드는 로컬 인증서 오류로 실패했다. Docker Desktop 엔진이 `docker ps`에 응답하지 않아 Docker의 전체 로그인 e2e 20개는 실행하지 못했다.
- 실제 RTX 4060 Laptop GPU, 1440x900, 화면 60Hz에서 5.029초 동안 301프레임으로 약 59.85fps를 관측했다. 다른 GPU와 모바일 실기기 성능은 측정하지 않았다. 개발 서버가 생성한 `apps/web/AGENTS.md`, `apps/web/CLAUDE.md`는 제거했고 `next-env.d.ts`는 빌드 뒤 원래 내용으로 돌아왔다.

## 2026-09-28 일몰 역광 번짐 조정

성공 기준은 해가 U와 겹치는 순간의 넓은 흰 번짐을 줄여 블록 윤곽을 다시 읽을 수 있게 하고, 사용자가 좋다고 한 물결 질감과 해의 좁은 빛길은 유지하는 것이다.

- 사용자가 제공한 화면과 같은 1677x867 비율에서 시작 시각 99, 100.5, 102, 103.5초를 고정해 재현했다. [기존 4도 구간](../output/playwright/glare-baseline-100.5.png)은 U와 수면 앞쪽까지 흰빛이 퍼졌다.
- 전역 Bloom 세기를 0으로 만든 [비교](../output/playwright/glare-no-bloom-100.5.png)에서는 U 윤곽과 수면의 좁은 빛길이 남았다. 세기 0.04의 [비교](../output/playwright/glare-soft-bloom.png)에서도 U가 다시 흐려져 `isu-water-scene.ts`에서 Bloom 패스와 전용 상수, import를 제거했다. 물 파형, 반사, 해 궤적은 바꾸지 않았다.
- 같은 구간의 [최종 4도](../output/playwright/glare-final-100.5.png), [최종 2도](../output/playwright/glare-final-102.png), [모바일 일몰](../output/playwright/stage-ac-mobile.png)을 직접 확인했다. 유리 재질의 오른쪽 좁은 반짝임은 남으며 단계 B의 블록 재질 비교에서 다룬다.
- 새 장면으로 데스크톱 및 모바일 황혼 정지 이미지를 다시 캡처하고 ffmpeg libwebp 품질 86으로 교체했다. 최종 해 고도는 각각 -6.19도, -5.74도이며 `provenance.json`에 반영했다.
- `pnpm check`: exit 0, 아키텍처 70개 소스. `pnpm test`: exit 0, 단위 검사 40개. `pnpm build`: exit 0, 기존 fs trace 경고 9건. 작업 전용 Chrome에서 관련 로그인 장면 e2e 3개 통과. Impeccable detector는 빈 목록이었다. Docker 전체 e2e는 이번에도 실행하지 않았다.

## 2026-09-28 ISU 블록 재질 단계 B 후보 비교 진행 중

성공 기준은 금속, 서리 유리, 세라믹을 같은 로그인 장면과 시간대에서 비교하고 사용자 선택 뒤 한 재질로 확정하는 것이다. 선택 전에는 후보를 최종 구현으로 표기하지 않는다.

- Blender MCP `get_objects_summary`와 `execute_blender_code`로 기존 GLB를 불러와 26개 블록, 공유 UV 한 겹, 파랑 및 초록 Principled 재질을 확인했다. 기존 파랑 재질은 Roughness 약 0.11, Transmission 약 0.60이었다.
- 현재 로그인 장면에 하늘 LUT를 반영한 64px PMREM 환경 반사, 블록 normal 지도와 detail 지도에서 만든 거칠기 지도, 바닥 접촉 어두움, 작은 기울기 및 약 0.025 단위 들림 호버를 시안으로 연결했다. 기존 고정 발광과 포인터 점광원은 제거하고 성공 시 일시적인 반응만 남겼다. 비교를 위한 `material` 쿼리 분기는 선택 후 제거할 임시 코드다.
- 같은 정오와 일몰에서 [금속](../output/playwright/block-metal-sunset.png), [서리 유리](../output/playwright/block-glass-sunset.png), [세라믹](../output/playwright/block-ceramic-sunset.png)을 캡처했다. 밤 비교는 [금속](../output/playwright/block-metal-night-moon.png), [서리 유리](../output/playwright/block-glass-night-sheen.png), [세라믹](../output/playwright/block-ceramic-night-moon.png)에 있다. 유리는 밤에 다른 후보보다 어두워 사용자에게 알렸다.
- `pnpm check`: exit 0, 아키텍처 70개 소스. `pnpm test`: exit 0, 단위 검사 40개. RTX 4060 Laptop GPU의 1440x900 금속 시안에서 5초 300프레임, 약 59.99fps, 프레임 간격 p95 16.9ms와 최대 25.6ms를 관측했다. 호버 지표는 light 0.22, open 0.259로 증가하고 포인터 이탈 뒤 light 0.05 미만으로 돌아왔다. 최종 빌드와 전체 로그인 e2e는 사용자 선택 후 실행한다.

## 2026-09-28 금속 및 유리 방문별 랜덤 적용

성공 기준은 사용자 선택에 따라 세라믹을 제외하고 로그인 방문마다 금속 또는 유리를 50:50으로 고른 뒤 해당 화면이 열려 있는 동안 재질을 고정하는 것이다. 모션 감소와 WebGL 실패 때도 같은 재질의 정지 이미지를 표시하고, 수면과 로그인 동작을 유지한다.

- `LoginScene.tsx`에서 방문당 한 번 재질을 선택해 canvas에 기록하고 장면 생성에 전달한다. `material=metal` 또는 `material=glass` 쿼리는 로컬 시안 재현용 선택값이며 쿼리가 없으면 50:50 무작위다. `isu-water-scene.ts`의 세라믹 분기를 제거했다.
- Blender 5.2.1로 `tools/blender/build_isu_blocks.py`의 모서리 비율을 0.15에서 0.10으로 낮춰 전체 재생성했다: exit 0, 블록 26개, 삼각형 114252개, inward 및 degenerate 0, 고해상도 굽기 합계 76.3초, GLB 359792바이트. [생성 로그](../output/blender-b-20260928/build.log)를 보존했다. Blender MCP로 새 GLB를 불러와 메시 26개를 확인했다. 기존 GLB와 질감 지도 다섯 개는 `output/blender-b-20260928/before/`에 보존했다.
- 갱신한 detail 지도의 G 채널을 200 + 0.2 x 원래 값으로 변환해 데스크톱과 모바일 거칠기 지도를 만들었다. 모델 및 지도 파일의 SHA-256과 변환 방법을 `provenance.json`에 기록했다.
- 같은 장면에서 [금속 정오](../output/blender-b-20260928/final-metal-noon.png), [금속 일몰](../output/blender-b-20260928/final-metal-sunset.png), [금속 밤](../output/blender-b-20260928/final-metal-night.png), [유리 정오](../output/blender-b-20260928/final-glass-noon.png), [유리 일몰](../output/blender-b-20260928/final-glass-sunset.png), [유리 밤](../output/blender-b-20260928/final-glass-night.png)을 캡처했다. 두 재질의 데스크톱 및 모바일 황혼 정지 이미지를 별도로 만들고 WebP 품질 86으로 교체했다. 유리는 밤에 금속보다 어둡지만 모서리와 글자 윤곽은 보인다.
- `pnpm check`: exit 0, 아키텍처 70개 소스. `pnpm test`: exit 0, 단위 검사 40개. `pnpm build`: exit 0, 기존 fs trace 경고 9건. 작업 전용 Chrome의 로그인 장면 검사 8개 통과, 모바일 정지 이미지 분기 2개도 재확인해 통과했다. Impeccable detector는 기존 오류 문구의 `border-left` 한 건을 지적했으며 이번 재질 작업 범위 밖이라 바꾸지 않았다. Docker 전체 로그인 e2e는 엔진이 응답하지 않아 실행하지 않았다.
- RTX 4060 Laptop GPU, 1440x900, 화면 60Hz에서 금속 5.010초/301프레임, 유리 5.015초/301프레임을 관측했다. 로컬 production 빌드는 `pnpm start` 실행 시 Next 정적 청크가 누락돼 브라우저에서 404가 났다. `pnpm exec next start apps/web -p 3000`으로 미리보기를 전환한 뒤 WebGL ready와 HTTP 200을 확인했다. 쿼리 없는 로그인 30회 새로고침에서는 금속 16회, 유리 14회가 나왔다. 이 표본을 확률의 증명으로 사용하지 않는다.

## 2026-09-28 금속 블록 색 전환과 모서리 개선

성공 기준은 사용자가 지적한 금속 블록의 갑작스러운 반사색 전환을 부드럽게 만들고, S의 사선 및 아래 블록 모서리의 거친 재질을 줄이는 것이다. 금속/유리 방문별 선택, 수면, 로그인 입력, 모바일 대체 화면도 동작해야 한다.

- 원인은 해 방향이 2도 움직일 때마다 PMREM 환경 지도를 즉시 교체하는 처리였다. 금속과 유리 블록 셰이더에서 이전/다음 지도를 0.8초 동안 보간하도록 바꿨다. 일몰 전후 24장 [연속 캡처](../output/block-polish-20260928/sky-00.png)에서 반사색 전환을 확인했다. 금속은 거칠기를 0.40에서 0.46으로 높이고 환경 반사, 코트, 법선 강도를 낮췄다.
- 법선/거칠기 지도를 각각 끈 비교에서도 S의 사선과 아래 모서리 선이 남아 모델을 수정했다. Blender 생성기의 복셀 크기를 0.036에서 0.024로 줄이고 모서리 반경 비율을 0.13, 부드러운 법선 각도를 75도로 바꿨다. UV 섬 여백과 굽기 경계를 맞추고 미사용 법선 픽셀을 중립값으로 채웠다. [최종 생성 로그](../output/block-polish-20260928/final-bake.log): exit 0, 26개 블록, 261792개 삼각형, 안쪽 면과 퇴화 면 각각 0, 고해상도 굽기 66.1초. Blender MCP에서 최종 GLB의 메시 26개를 다시 확인했다.
- 새 GLB와 데스크톱/모바일 법선, 디테일, 거칠기 지도를 적용했다. [수정 전](../output/block-polish-20260928/before-noon-1039.png), [수정 후](../output/block-polish-20260928/after-noon.png)를 비교했다. 금속/유리 각각 데스크톱과 모바일 황혼 정지 이미지를 다시 캡처해 교체했고, 생성 정보와 SHA-256을 `provenance.json`에 기록했다. S를 구성하는 별도 블록 사이의 얇은 틈은 남는다.
- 모바일 배치 검사는 방문별 랜덤 재질 중 어두운 유리가 선택되면 금속에 맞춘 파랑 픽셀 기준에서 실패했다. 해당 배치 검사를 `material=metal`로 고정해 다시 실행했다: 1개 통과. 프로덕션 서버에서 장면, 재질별 정지 이미지, 모바일 배치, 터치 동작 등 관련 Playwright 7개가 통과했다.
- `pnpm check`: exit 0, 경계 70개 소스. `pnpm test`: exit 0, 9개 파일 40개. 첫 `pnpm build`는 `APP_PROFILE`이 없어 fixture OIDC 보호 검사에서 실패했다. `APP_PROFILE=local`로 다시 실행한 `pnpm build`는 exit 0이며 기존 파일 추적 경고 9건은 남았다. `pnpm exec next start apps/web -p 3000`에서 로그인, GLB, 법선/거칠기 지도, 모바일 정지 이미지 HEAD 요청이 모두 HTTP 200이었다. Impeccable detector는 지적 사항이 없었다. RTX 4060 Laptop GPU, 1440x900, 60Hz에서 금속 301프레임/5.012초, 유리 302프레임/5.017초를 관측했다. Docker 전체 e2e와 실제 모바일 기기 성능은 검사하지 않았다.

## 2026-10-01 jarvis main ISU 스튜디오 배경 교체

성공 기준은 jarvis 최신 main의 스튜디오 배경과 로고, 계절 큐브, 포인터 동작, 모바일 및 정지 화면 대체를 동일하게 이식하고 기존 배경 전용 코드와 자산을 제거한 뒤 검증하여 main에 푸시하는 것이다. 로그인 인증은 기존 Better Auth를 유지한다.

- 참조 저장소에서 `git fetch origin` 뒤 원격 main `1cb73ddf10f29c2e81c40662f6a56286feda0c33`을 `git archive origin/main`으로 추출했다. 로컬 main은 `f8f2af97`이며 원격에 추가된 휠 클릭 계절 미리보기를 함께 이식했다. 참조 작업 트리는 별도 작업의 변경이 있어 수정하지 않았다.
- 원본 스튜디오 GLB, 배경, 그림자, 계절별 정지 이미지의 SHA-256이 참조 자산과 일치함을 확인했다. 새틴 세라믹 재질과 카메라, 호버, 계절 큐브를 동일하게 가져오고 입력 영역 selector만 현재 폼에 맞췄다. 계절은 동적 서버 page에서 한국 시간으로 결정해 빌드 날짜 고정과 hydration 불일치를 피한다.
- 기존 수면, 대기, 낮밤 주기, 금속/유리 랜덤, 구형 모델과 텍스처, Draco, 전용 생성/캡처 스크립트와 전용 검사를 삭제했다. 과거 작업 기록과 output 증거, 사용자 미추적 PNG는 보존했다. `docs/DEPENDENCIES.md`, `docs/SOURCE_RECORD.md`에 현재 경로와 출처를 반영했다.
- 최종 `pnpm check`: exit 0, 포맷, lint, 타입, 아키텍처 59개 소스 통과. [검사 로그](../output/jarvis-studio-check.log). `pnpm test`: exit 0, 6개 파일 41개 통과. [단위 로그](../output/jarvis-studio-unit.log).
- 최초 `pnpm build`는 APP_PROFILE 미설정으로 fixture 제한에 걸려 실패했다. `$env:APP_PROFILE='local'; pnpm build`는 최종 exit 0이며 /login은 동적 렌더링이다. 기존 파일 trace 경고 9건은 남았다. [빌드 로그](../output/jarvis-studio-build.log).
- `pnpm exec playwright test tests/e2e/login-scene.spec.ts --config output/playwright/host.config.ts`: 최종 9개 통과, 실패/skip 0, 29.1초. 로고 호버, 모바일 모션 감소, 인사말, 세 가지 화면 비율, 모델/WebGL 실패 대체, 휠 클릭 전환을 확인했다. [브라우저 로그](../output/jarvis-studio-e2e.log). 실제 DB 인증 및 전체 업무 e2e, Docker/P1 검사는 실행하지 않았다.
- [데스크톱](../output/playwright/jarvis-studio-desktop.png), [모바일](../output/playwright/jarvis-studio-mobile.png) 캡처를 직접 확인했다. Impeccable detector는 기존 로그인 오류 상자의 3px border-left 한 건을 지적했다. 요청 범위 밖 기존 인증 오류 스타일이라 유지했다. 최종 독립 검토는 삭제 경로 문서 및 날짜 처리 수정이 모두 resolved이고 disposition ship이었다.
- `git diff --check` 및 변경 소스/문서의 금지 문자 검사를 통과했다. 작업 전 HEAD와 origin/main은 `70531678`로 같아 기존 main과 충돌이 없었다. 개발 서버 생성 AGENTS.md/CLAUDE.md를 제거하고 next-env.d.ts를 복원했다.

## 2026-11-08 사원관리 화면 디자인

성공 기준은 가상 데이터의 조회 조건과 결과 수를 쉽게 읽고, 데스크톱과 모바일에서 행 선택, 편집, 미저장 확인과 저장을 계속 사용할 수 있는 것이다.

- 원격 main의 6c7a7a2에서 시작했다. 사원관리 메뉴 두 개를 상단으로 옮겨 목록을 넓히고, 검색 요약에 적용한 사번, 이름, 조직, 재직 상태를 한글로 표시했다. 일괄편집에서 검색 결과 수도 같은 응답으로 갱신한다. 작은 화면에서는 상세 영역이 목록 아래로 이동한다.
- corepack pnpm install --frozen-lockfile --prefer-offline 성공. 최초 pnpm 오프라인 설치는 캐시 메타데이터 부족으로 실패했다. 최종 corepack pnpm check 및 corepack pnpm test 성공. 단위 검사 41개, 경계 검사 소스 59개. [정적 검사](../output/employee-design/check.log), [단위 검사](../output/employee-design/unit.log).
- docker build --target runtime -t ax-employee-workspace:review . 성공. 검사 이미지의 첫 병렬 빌드는 중간 태그 이름 충돌로 실패했다. 최종 runtime 태그와 검사 도구 태그를 분리해 전용 Compose 프로젝트에서 실행했다. auth-and-workspace, batch-save, grid-interactions, password-login 브라우저 검사 19개 통과. 실제 저장, 권한별 목록, 미저장 경고, 복사 및 붙여넣기를 포함한다. [최종 이미지 빌드](../output/employee-design/final-image.log), [브라우저 검사](../output/employee-design/e2e.log).
- node output/employee-design/visual-qa.cjs 성공. 관리자로 로그인해 24건 조회, 선택 사원의 첨부 영역, 편집 중 사번 검색 1건, 변경 건수와 버리고 이동을 확인했다. 320, 390, 768, 1024, 1280px에서 페이지 가로 넘침을 검사했다. [기존 화면](../output/employee-design/before.png), [데스크톱 선택](../output/employee-design/selected.png), [모바일](../output/employee-design/mobile.png), [편집 중](../output/employee-design/editing.png).
- Impeccable detect 결과는 빈 목록이다. Hallmark의 첫 정적 검사에서 비활성 버튼 표현을 수정했다. 정적 HTML 사본 검사에서는 폰트 로드와 Grid 포커스 경고가 있어, 검사 도구 사본에 로컬 테스트 로그인 준비만 추가하고 실제 페이지로 다시 실행했다. sloplint --scope app --genre modern-minimal --render 결과 실패 0개, 경고 1개. 조회 버튼과 모드 선택 버튼은 다른 역할이며 선택 모드는 중립색으로 구별한다. [실제 화면 검사](../output/employee-design/hallmark-live.log).
- 기존 데모의 Web 및 Worker에 같은 최종 이미지를 적용하고 브라우저에서 새 사원 목록을 확인했다. 검사 프로젝트 ax-employee-qa-20261108의 소유 라벨을 확인한 뒤 docker compose down --volumes --remove-orphans로 전용 컨테이너, 네트워크와 볼륨을 정리했다. 참조 컨테이너가 없는 검사 도구와 중간 이미지 태그를 제거했다.

## 2026-11-08 사원명부 디자인 방향 비교

성공 기준은 실제 사원 데이터에서 Hallmark의 디자인 방향을 비교하고, 첫 조회 시 목록 폭을 확보하며, 선택 상세와 일괄편집, 출력 경로를 계속 사용할 수 있는 것이다. 검색과 편집 상태를 데스크톱과 모바일에서 확인한다.

- Hallmark theme.mjs deal에서 Grid, Coral, Studio가 나왔다. UIBOWL에서 클로브 AI의 현금흐름표와 채널톡의 고객 목록을 열어 금액 정렬과 목록 도구 배치를 확인했다. 가상 데이터로 세 안을 비교한 뒤 사용자가 선택한 Studio를 적용했다. [클로브 화면](https://uibowl.io/website/%ED%81%B4%EB%A1%9C%EB%B8%8C%20AI?patterns=%EB%82%B4%EC%97%AD&imgId=cmw0i5g0o0019jv07bz7allf9), [채널톡 화면](https://uibowl.io/website/%EC%B1%84%EB%84%90%ED%86%A1?patterns=%EB%AA%A9%EB%A1%9D%20%28PLP%29&imgId=cmudq4ko40041jx04pjl68ftt).
- 표 제목은 기기에 설치된 한글 명조, 셀은 기존 로컬 고딕으로 표시한다. 모든 필드를 한 표에서 비교할 수 있게 상세 및 출력 패널은 사원 선택 또는 출력 요청 시에 열린다. [이전 화면](../output/employee-register/previous.png), [Studio 사원명부](../output/employee-register/desktop.png), [모바일](../output/employee-register/mobile.png), [일괄편집](../output/employee-register/editing.png).
- 첫 Coral 정적 검사는 CSS 서식으로 실패했다. Studio 첫 렌더 검사에서는 검색 필드 경계 대비가 2.92:1이었고 Grid 가상 행과 하단 안내의 겹침이 검출됐다. 필드 경계를 진하게 하고 로컬 환경 안내를 상단으로 이동했다.
- 320px에서 상단 메뉴 줄바꿈을 확인하고 두 줄의 Grid로 배치했다. 최종 corepack pnpm check 성공, 단위 41개 통과. node output/employee-register/visual-qa.cjs에서 실제 로그인, 사원 24건, 선택 상세, 해당 사번 검색, 초안 폐기와 5가지 화면 폭을 확인했다. [정적 검사](../output/employee-register/check.log), [단위 검사](../output/employee-register/test.log).
- 로그인 준비를 추가한 Hallmark 검사 사본으로 sloplint --scope app --genre editorial --render 실행. 최종 실제 페이지 검사에서 FAIL 0, REFLEX 0, WARN 0이다. [렌더 검사](../output/employee-register/studio-final-sweep.log).
- 최종 Studio 이미지의 별도 Compose 환경에서 auth-and-workspace, batch-save, grid-interactions 브라우저 테스트 13개 통과. 별도의 출력 확인에서 선택한 사원이 없는 상태로 Excel을 요청하고 결과 파일을 다운로드했다. 검사 프로젝트 ax-register-qa-20261108의 전용 라벨을 확인한 뒤 down --volumes --remove-orphans로 정리하고 참조 컨테이너가 없는 검사 및 중간 이미지 태그를 제거했다. 로컬 데모의 Web와 Worker는 최종 Studio 이미지를 사용한다. [브라우저 검사](../output/employee-register/studio-e2e-final.log), [Excel 다운로드](../output/employee-register/export-final.log).

## 2026-11-08 DashLite Demo2 사원관리 화면

성공 기준은 사용자가 지정한 Demo2 주문 목록의 아이콘 메뉴, 상단 검색, 제목과 우측 행동, 흰색 표와 상태 표시를 사원관리 데이터에 적용하고 조회, 상세 선택, 편집 저장, 출력과 모바일 배치를 확인하는 것이다.

- UIBOWL의 [DashLite Demo2 주문 목록](https://uibowl.io/website/DashLite%20-%20Demo2?patterns=%EA%B2%80%EC%83%89&patternName=%EC%A3%BC%EB%AC%B8)을 확인했다. 아이콘 메뉴, 상단 이름 검색, 오른쪽 편집 버튼, 흰 목록 패널, 재직 및 휴직 배지를 구현했다. 모바일에서는 메뉴를 상단으로 옮긴다. [데스크톱](../output/employee-dashlite/desktop.png), [모바일](../output/employee-dashlite/mobile.png), [편집](../output/employee-dashlite/editing.png).
- corepack pnpm check 통과, 단위 41개 통과. docker build --target runtime -t ax-employee-dashlite:local . 성공. 해당 이미지로 기존 로컬 데모 Web과 Worker를 교체했다.
- node output/employee-dashlite/visual-qa.cjs 첫 실행은 조직 select의 레이블 문자열을 찾지 못해 종료했다. 브라우저 역할과 이름으로 수정해 재실행하고 이름과 조직 조합 검색, 상세, 편집 및 미저장 이동, 5개 뷰포트에서 페이지 폭을 확인했다. [화면 검사](../output/employee-dashlite/visual.log).
- 별도 ax-dashlite-qa-20261108 프로젝트에서 auth-and-workspace, batch-save, grid-interactions 브라우저 테스트 13개 통과. Excel 생성 및 다운로드 확인. 전용 프로젝트 라벨 확인 후 docker compose down --volumes --remove-orphans로 정리하고 참조 컨테이너가 없는 검사 이미지 태그를 삭제했다. [브라우저 검사](../output/employee-dashlite/e2e.log), [출력 검사](../output/employee-dashlite/export.log).

## 2026-11-08 업무 디자인 시스템

성공 기준은 루트 DESIGN.md와 AGENTS.md가 동일한 공통 코드로 연결되고, 사원관리와 템플릿 화면에서 메뉴 A/B, 1~4개 표, 조회 상태, 저장 및 Excel 상태, 페이지 이동, 권한별 표시를 실제로 확인할 수 있는 것이다.

- 다운로드한 DESIGN-figma.md의 토큰, 컴포넌트, 반응형, 검수 구조와 공개 원문을 참고했다. 루트 DESIGN.md에 실제 코드 경로, A/B 메뉴, 그리드 1~4개, 입력, 읽기, 권한, 저장과 출력 규칙을 작성했다. AGENTS.md와 새 업무 모듈 안내에서 같은 문서로 연결했다. 관리자 역할 부여는 사용자가 요청한 후속 설계 기준으로 기록했다.
- 사원관리와 예시 화면이 공통 WorkspaceShell, SearchPanel, TextField, ActionButton, GridPanel을 사용한다. 목록 및 선택 행 출력의 ExportActions와 결과 상태 ExportResult를 분리했다. 실제 사원 조회는 20행 단위, 교육 템플릿은 기본 10행이며 상단 메뉴와 좌측 메뉴에서 같은 업무 컴포넌트를 사용한다.
- corepack pnpm check 성공, 아키텍처 검사 64개 소스. corepack pnpm test 단위 41개 통과. 최종 Compose 도구와 runtime 빌드 성공. [정적 검사](../output/workspace-system/check.log), [단위](../output/workspace-system/unit.log), [빌드](../output/workspace-system/final-build.log).
- ax-workspace-system-qa-20261108에서 workspace-system, auth-and-workspace, batch-save, grid-interactions Playwright 15개 통과. 지연된 실제 조회의 중복 제출 방지와 페이지 초기화, 기준 행과 하위 표 변경, 조직 담당자 급여 제한을 확인했다. 별도 브라우저 검사에서 Excel 생성 후 다운로드를 확인했다. [E2E](../output/workspace-system/final-e2e.log), [Excel](../output/workspace-system/final-export.log).
- node output/workspace-system/visual.cjs로 메뉴 A/B와 그리드 1~4개의 8조합, 320px에서 페이지 넘침, 입력 오류와 적용, 20행 단위 두 번째 페이지, 관리자 필드 권한을 확인했다. 첫 폼 검사는 Next 경로 안내와 폼 오류가 모두 alert여서 검사 대상을 해당 폼으로 좁혔다. [검사 로그](../output/workspace-system/final-visual.log), [왼쪽 메뉴와 표 2개](../output/workspace-system/side-2.png), [상단 메뉴와 표 4개](../output/workspace-system/top-4.png), [입력 폼](../output/workspace-system/form.png), [내 권한](../output/workspace-system/rights.png).
- Python으로 설계 문서 로컬 링크와 금지 문자를 검사하고 git diff --check를 통과했다. 데모 Web와 Worker의 이미지 ID가 같다. 검사 프로젝트의 컨테이너, 네트워크, 두 볼륨 소유를 확인한 뒤 down --volumes --remove-orphans로 정리하고 참조가 없는 검사 도구 태그를 제거했다.

## 2026-11-09 AX Starter 공통 로고

성공 기준은 선택한 사선 A 원본이 왼쪽 메뉴와 상단 메뉴에 표시되고, 넓은 상단 메뉴에서는 AX Starter 이름을 함께 읽을 수 있는 것이다.

- 공통 셸에 사원관리 초기 시안의 사선 A SVG를 복원하고 DESIGN.md에 심볼과 이름의 배치 기준을 추가했다. corepack pnpm check와 Docker runtime 빌드가 통과했다.
- 로컬 데모 갱신 후 node output/brand-review/verify.cjs로 두 메뉴의 SVG 경로가 원본과 일치함을 확인했다. 데스크톱 상단의 이름 표시와 왼쪽 메뉴 및 모바일의 심볼 단독 표시도 확인했다. [상단 로고](../output/brand-review/final-logo.png).

## 2026-11-10 사원관리 브랜치 검토

성공 기준은 main과의 병합 가능성을 확인하고 사원 전환 중 상세 및 첨부 작업이 현재 선택을 따르는지 검증하는 것이다.

- `git merge-tree --write-tree origin/main HEAD` exit 0, 충돌 없음. `pnpm check` 통과, 아키텍처 검사 64개 소스. `pnpm test` 단위 테스트 41개 통과.
- 선택이 바뀌면 새 상세 응답이 도착할 때까지 이전 사원의 첨부 동작을 숨겼다. 두 번째 사원의 상세 응답을 지연시키는 브라우저 회귀 검사를 추가했다.
- Docker runtime 빌드는 Debian 패키지 저장소의 TLS 인증서 검증 오류로 실패했다. 격리한 Compose PostgreSQL/OIDC와 호스트 Next 프로덕션 빌드 및 Chrome으로 검증했다. `pnpm migrate`, `pnpm seed`, `pnpm build` 성공. `pnpm exec playwright test --config output/theme-review-261110/host.config.ts workspace-system auth-and-workspace grid-interactions batch-save` 16개 통과.

## 2026-11-10 코발트/ISU와 라이트/다크 전환

성공 기준은 사원 선택과 편집을 유지하면서 네 조합을 적용하고, 새 요청의 최초 HTML과 Grid, 감사, 로그인에도 반영하는 것이다. [테마 설계](superpowers/specs/2026-11-10-appearance.md), [구현 계획](superpowers/plans/2026-11-10-appearance.md).

- `gh pr view 1 --json state,mergeCommit`에서 사원관리 PR 병합과 main 커밋 `15177b4`를 확인했다. 해당 커밋에서 테마 브랜치를 시작했다.
- `pnpm check` exit 0, 경계 검사 66개 소스. `pnpm test` 단위 41개 통과. test 프로필에서 호스트 `pnpm build` 성공. 루트 레이아웃에서 설정 쿠키를 읽으므로 업무 페이지는 요청마다 렌더링된다. [빌드 로그](../output/theme-review-261110/build.log)
- 격리한 실제 PostgreSQL/OIDC와 호스트 Chrome으로 `pnpm exec playwright test --config output/theme-review-261110/host.config.ts` 실행, 전체 39개 통과. 네 조합의 표 배경과 버튼/재직/휴직 글자 대비, 쿠키 복원, 320px에서 키보드 전환과 편집값 보존을 확인했다. [브라우저 로그](../output/theme-review-261110/full-e2e.log)
- `node output/theme-review-261110/capture.mjs`로 [다크 사원관리](../output/theme-review-261110/dark-grid.png), [모바일 설정](../output/theme-review-261110/mobile-settings.png), [모바일 로그인](../output/theme-review-261110/mobile-login.png)을 캡처해 확인했다. `node output/theme-review-261110/edge-cases.mjs`에서 쿠키 저장 제한 안내, 다크 로그인 정지 화면과 WebGL을 확인했다.
- Docker 이미지 빌드의 Debian TLS 오류는 남아 있다. 전용 프로젝트 라벨을 확인하고 `docker compose -p ax-theme-host-261110 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 컨테이너 2개, 네트워크, 시험 DB 볼륨을 제거했다. P1은 실행하지 않았다.

## 2026-11-10 테마 병합과 디자인 시스템 기준

성공 기준은 PR #2를 병합하고 로컬 main과 원격 main의 일치를 확인한 뒤, 템플릿의 위치와 개발 단계의 직접 반영 방식을 저장소 지침에 명시하는 것이다.

- `gh pr merge 2 --merge --match-head-commit 96ee228d41abdc14167fa631cb3695f9f7295701` 성공. `gh pr view 2 --json state,mergeCommit`에서 MERGED와 병합 커밋 `644fc89`를 확인했다.
- `git switch main`과 `git pull --ff-only origin main` 성공. `git rev-parse HEAD origin/main` 결과 두 커밋이 일치했다.
- DESIGN.md에 기초 규칙, 컴포넌트, 업무 패턴, 화면 템플릿의 기준과 예시를 기록했다. AGENTS.md에 작업 전 기준 정의와 현 개발 단계의 main 직접 반영 방식을 명시했다.

## 2026-11-10 디자인 시스템 컴포넌트 탭과 저장 버튼

성공 기준은 공통 저장 버튼의 기본/저장 중/비활성을 코발트/ISU와 라이트/다크에서 비교하고, 키보드 실행, 글자 대비 4.5:1, 사원관리에서 중복 제출 차단을 검증하는 것이다.

- 디자인 시스템에 화면 템플릿과 컴포넌트 탭을 두고 사원관리와 예시가 같은 SaveButton을 사용하도록 했다. 제목과 부제의 중복, 예시 화면 설명, 조회 범위 아이콘의 장식 배경을 정리했다. 네 디자인 스킬을 참고하는 규칙은 AGENTS.md에, 저장 버튼 상태 기준은 DESIGN.md에 기록했다.
- 검증 전용 PostgreSQL/OIDC에서 `pnpm migrate`, `pnpm seed` 성공. `pnpm check` 통과, 경계 검사 67개 소스. `pnpm test` 단위 41개 통과. test 프로필 호스트 `pnpm build` 통과. [빌드 로그](../output/save-catalog/build.log)
- 첫 브라우저 검사에서 라이트 비활성 글자 대비가 4.493:1로 실패했다. 보조색 조정 후 `pnpm exec playwright test --config output/save-catalog/host.config.ts` 전체 40개 통과. 사원관리 더블클릭에서 실제 저장 요청은 1회였다. 마지막 입력 테두리 조정 후 appearance, workspace-system, batch-save 9개도 다시 통과했다. [전체](../output/save-catalog/e2e.log), [최종 관련 검사](../output/save-catalog/e2e-final.log)
- `node output/save-catalog/capture.mjs`에서 버튼 12개 조합의 대비는 최소 4.551:1, 최대 9.510:1이었다. 320px/1440px에서 메뉴 A/B와 기존 템플릿 6종을 확인했다. [측정값](../output/save-catalog/contrast.log), [라이트](../output/save-catalog/코발트-라이트.png), [다크](../output/save-catalog/ISU-다크.png), [모바일](../output/save-catalog/mobile.png)
- Hallmark 정적 검사는 기존 공통 CSS의 스탬프, 토큰 선언 위치, 간격 등을 지적했다. 렌더 검사에서 발견한 메뉴 배치 선택 상자의 테두리 대비 2.94:1을 수정했다. 로그인 후 캡처한 컴포넌트 DOM과 실제 빌드 CSS로 `sloplint.mjs --url http://127.0.0.1:3185/ --scope app --genre editorial` 실행, FAIL/REFLEX/WARN 각각 0. `copy-lint.mjs` 문구 검사 FAIL/WARN 0. [렌더 검사](../output/save-catalog/hallmark-final.log), [문구 검사](../output/save-catalog/copy-lint.log)
- 전용 프로젝트 라벨 확인 후 `docker compose -p ax-save-catalog-261110 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 컨테이너 2개, 네트워크, 테스트 DB 볼륨을 제거했다.

## 2026-11-10 사번 입력 필드 상태 기준

성공 기준은 사원관리와 같은 TextField로 기본/포커스/읽기 전용/비활성/오류를 재현하고, 코발트/ISU와 라이트/다크 네 조합에서 실제 조회와 키보드 동작, 오류 연결, 대비를 확인하는 것이다.

- 컴포넌트 탭의 저장 버튼 아래에 사번 검색 예시를 추가했다. 포커스는 실제 키보드 이동으로 표시하고, 검색 한도 20자를 초과한 값을 고치면 오류 문구와 접근성 속성이 함께 해제된다. [입력 필드 기준](../DESIGN.md#입력-필드-기준)
- 검증 전용 PostgreSQL/OIDC에서 `pnpm migrate`, `pnpm seed` 성공. 첫 `pnpm check`에서 Playwright 검사 인수의 리터럴 타입 추론 오류를 수정한 뒤 재실행해 통과했다. 아키텍처 검사 68개 소스, `pnpm test` 단위 41개 통과. test 프로필 호스트 `pnpm build` 성공. [빌드 로그](../output/field-catalog/build.log)
- `pnpm exec playwright test --config output/field-catalog/host.config.ts` 전체 44개 통과. 네 조합 각각에서 실제 사번 E001 검색 1건, 기본 입력, 포커스 이동, 읽기 전용 선택/수정 차단, 비활성 Tab 제외, 오류 안내와 수정 후 해제, 320px 가로 넘침을 확인했다. 필드 값/placeholder/오류 문구 대비 4.5:1 이상, 기본/오류 테두리와 포커스 표시 대비 3:1 이상을 확인했다. [브라우저 로그](../output/field-catalog/e2e.log)
- `node output/field-catalog/capture.mjs`로 테마 4종과 모바일을 캡처했다. `copy-lint.mjs` 문구 검사 FAIL/WARN 0. [코발트 라이트](../output/field-catalog/코발트-라이트.png), [ISU 다크](../output/field-catalog/ISU-다크.png), [모바일](../output/field-catalog/mobile.png)
- 전용 프로젝트 라벨 확인 후 `docker compose -p ax-field-catalog-261110 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 컨테이너 2개, 네트워크, 테스트 DB 볼륨을 제거했다.

## 2026-11-10 사원 상태 배지 기준

성공 기준은 디자인 시스템 컴포넌트 탭과 실제 사원관리 그리드가 같은 재직/휴직 배지를 사용하고, 코발트/ISU와 라이트/다크 네 조합에서 글자와 배경의 대비가 4.5:1 이상인지 검증하는 것이다.

- 공통 EmployeeStatusBadge를 그리드와 예시에 연결했다. 상태 코드와 한글 표시는 [사원 상태 배지 기준](../DESIGN.md#사원-상태-배지-기준)에 기록했다.
- 전용 PostgreSQL/OIDC 환경에서 `pnpm migrate`, `pnpm seed` 성공. 새 테스트 파일의 포맷을 정리한 뒤 `pnpm check` 통과, 아키텍처 검사 69개 소스. `pnpm test` 단위 41개 통과. test 프로필의 호스트 `pnpm build` 성공. [빌드 로그](../output/badge-catalog/build.log)
- `pnpm exec playwright test --config output/badge-catalog/host.config.ts` 전체 48개 통과. 네 테마에서 조직 담당자가 조회한 E001(재직), E009(휴직)의 상태 문구, 글자색, 배경색을 카탈로그와 대조했다. 코발트와 ISU 각각 라이트에서 재직 4.53:1, 휴직 4.70:1, 다크에서 재직 7.54:1, 휴직 8.16:1이었다. [브라우저 로그](../output/badge-catalog/e2e.log)
- `node output/badge-catalog/capture.mjs`로 네 테마의 실제 그리드와 카탈로그, 320px 배치를 확인했다. [실제 그리드](../output/badge-catalog/grid-ISU-다크.png), [카탈로그](../output/badge-catalog/코발트-라이트.png), [모바일](../output/badge-catalog/mobile.png)
- 프로젝트 라벨 확인 후 `docker compose -p ax-badge-catalog-261110 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 전용 컨테이너 2개, 네트워크와 테스트 DB 볼륨을 정리했다.

## 2026-11-10 업무 그리드 밀도 전환

성공 기준은 코발트/ISU와 라이트/다크 네 조합에서 같은 사원관리 화면에 완전히 보이는 행 수가 증가하고, 두 밀도 모두 편집기와 키보드 포커스가 셀 및 화면 경계 안에 들어오는 것이다.

- 화면 설정에 표 밀도를 추가했다. 기존 두 항목 쿠키는 브랜드/명암을 복원하고 기본 밀도로 시작한다. 변경한 밀도는 즉시 적용되며 새 요청의 최초 HTML에도 복원된다. [밀도 기준](../DESIGN.md#시각-기준)
- `pnpm migrate`, `pnpm seed`로 전용 PostgreSQL/OIDC 환경을 준비했다. `pnpm check` exit 0, 아키텍처 69개 소스. `pnpm test` 단위 41개 통과. test 프로필 호스트 `pnpm build` 성공. [빌드 로그](../output/density/build.log)
- `node output/density/boundary.mjs`로 기본 밀도에서 마지막 행의 키보드 포커스가 창 하단에 1px 걸리는 경우를 확인했다. 셀의 포커스 표시를 안쪽으로 그리고 스크롤 여백 4px을 적용했다. 편집 셀의 모서리는 둥글어서 경계 검사는 네 변의 양 끝이 실제 셀에 속하는지 확인한다.
- 최종 밀도 E2E 네 건 모두 1440x900 조회 화면에서 기본 9행(55px), 촘촘하게 15행(34px)이 완전히 보였다. 각 밀도의 이름/입사일/월급/상태 편집기, 방향키로 이동한 마지막 행 및 편집 중 포커스 표시, 초안 유지, 기존 쿠키 호환과 새로고침 복원을 확인했다. [기본 화면](../output/density/라이트-기본.png), [촘촘하게](../output/density/라이트-촘촘하게.png), [편집 셀](../output/density/compact-editor.png), [모바일 설정](../output/density/mobile-settings.png)
- `pnpm exec playwright test --config output/density/host.config.ts` 첫 실행은 49/52, 최종 빌드 실행은 51/52 통과했다. 실패한 기존 검사들은 로그인 시도 제한 안내가 나타나 업무 화면에 진입하지 못했다. 최종 실행에서 남은 스크롤바 검사 파일을 같은 환경에서 `pnpm exec playwright test scrollbar.spec --config output/density/host.config.ts`로 다시 실행해 2/2 통과했다. [최종 전체 로그](../output/density/e2e-final.log), [스크롤바 재실행](../output/density/scrollbar-rerun.log)
- 검증 프로젝트 라벨 확인 후 `docker compose -p ax-density-261110 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 전용 컨테이너 2개, 네트워크와 DB 볼륨을 정리했다.

## 2026-11-10 사원관리 그리드 상태 중첩 표시

성공 기준은 선택 행의 오류 셀에 키보드 포커스가 있을 때 세 상태를 독립적으로 식별하고 네 테마와 기본/촘촘하게 두 밀도에서 입력값과 편집 공간을 보존하는 것이다.

- 선택 행의 체크박스 칸에 굵은 시작선, 포커스 셀에 안쪽 실선, 서버가 거부한 필드에 점선 테두리와 ‘오류’를 표시했다. 저장 응답의 모든 필드 오류를 행 ID와 필드로 연결하고, 오류 셀과 편집기에는 한국어 사유를 제공한다. 입력을 고치면 해당 필드만 다시 검증한다. [그리드 상태 기준](../DESIGN.md#조회-편집-다운로드)
- 전용 PostgreSQL/OIDC 환경에서 `pnpm migrate`, `pnpm seed` 성공. `pnpm check` 통과, 경계 검사 69개 소스. `pnpm test` 단위 41개 통과, test 프로필 호스트 `pnpm build` 성공. [빌드 로그](../output/contrast-grid/build.log)
- `node output/contrast-grid/capture.mjs`로 선택한 E001 행에서 빈 이름의 실제 저장 거부, 포커스, 편집 중 표시를 확인했다. 최초 검사에서 편집기에 오류 설명이 연결되지 않는 경우와 강제 색상 모드의 체크박스 클릭이 가로막히는 경우를 고쳤다. [코발트 라이트 기본](../output/contrast-grid/코발트-라이트-기본.png), [ISU 다크 촘촘하게](../output/contrast-grid/ISU-다크-촘촘하게.png), [편집 중](../output/contrast-grid/edit-다크.png), [강제 색상 모드](../output/contrast-grid/forced-colors.png)
- `pnpm exec playwright test --config output/contrast-grid/host.config.ts`로 전체 파일을 두 그룹으로 실행했다. 첫 그룹은 19/19, 둘째 그룹은 33/34 통과했다. 사원 상세 전환 테스트 1건은 로그인 횟수 제한 안내에서 멈췄다. 같은 빌드와 인증 설정에서 해당 테스트와 실행 취소/다시 실행 검증을 보강한 상태 중첩 테스트를 재실행해 2/2 통과했다. [컴포넌트 검사](../output/contrast-grid/e2e-components.log), [업무 검사](../output/contrast-grid/e2e-workspace.log), [최종 재검사](../output/contrast-grid/final-check.log)
- 중첩 테스트에서 두 필드의 실제 422 응답을 사용해 8개 조합의 선택, 포커스, 오류 문구 및 편집 공간을 확인했다. 오류 문구 대비 4.5:1 이상, 포커스 대비 3:1 이상을 검증했고 강제 색상에서 체크박스를 해제/재선택했다. 한 필드만 수정하면 다른 필드의 오류가 유지되며 실행 취소/다시 실행 시 표시도 현재 값에 맞게 복원됐다.
- 전용 프로젝트 라벨을 확인한 뒤 `docker compose -p ax-contrast-261110 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 컨테이너 2개, 네트워크와 테스트 DB 볼륨을 제거했다.

## 2026-11-11 디자인 스킬 설치와 컴포넌트 탐색 개선

성공 기준은 두 스킬의 원본 설치를 확인하고, 컴포넌트 탭에서 저장 버튼/입력 필드/상태 배지를 키보드와 작은 화면으로 바로 선택하며 입력값과 기존 테마별 동작을 유지하는 것이다.

- skill-installer의 `install-skill-from-github.py`로 사용자 Codex 스킬 폴더에 [Astryx](https://github.com/meta/astryx/tree/f810d1ad67495505eed7ed37ff1a65322c885dc2/plugins/astryx/skills/astryx)와 Damir Sokolovsky의 [unslop](https://github.com/heydamir/unslop/tree/97daa3eb365670ea3f87ed85356cbfcee18105a5/skills/unslop)을 설치했다. GitHub 트리와 로컬 스킬의 파일 목록과 Git blob 해시가 각각 1개, 14개 일치했다.
- `npm install --global @astryxdesign/cli@0.7.13` 성공. CLI 검색과 SideNav/SegmentedControl 문서로 탐색과 단일 선택의 용도를 확인했다. 앱에서는 기존 AX Starter 공통 UI와 역할 토큰을 사용했다.
- `node output/catalog-polish/capture.mjs before`로 1440px와 320px 화면에서 예시가 세로로 쌓여 아래 항목을 찾기 어려운 점을 확인했다. 목록과 선택한 예시를 한 영역에 배치하고, 좁은 화면에서는 목록을 위로 옮겼다. 항목을 전환해도 같은 탭의 예시 상태는 유지한다. [개선 전](../output/catalog-polish/before-desktop.png), [개선 후](../output/catalog-polish/after-desktop.png), [모바일](../output/catalog-polish/after-mobile.png)
- 전용 PostgreSQL/OIDC에서 `pnpm migrate`, `pnpm seed` 성공. 테스트 파일 두 개의 포맷을 정리한 뒤 최종 `pnpm check` 통과, 아키텍처 70개 소스. `pnpm test` 단위 41개 통과. 호스트 test 프로필 `pnpm build` 성공. [빌드 로그](../output/catalog-polish/build.log)
- `pnpm exec playwright test --config output/catalog-polish/host.config.ts workspace-system text-field status-badge appearance` 관련 브라우저 테스트 14개 통과. Enter/Space로 항목을 바꾸고 돌아왔을 때 사번 입력값 유지, 네 테마에서 선택 항목의 글자 대비 4.5:1 이상과 기존 예시 동작을 검증했다. `node output/catalog-polish/capture.mjs after`로 모바일 가로 넘침 없음과 최종 화면을 확인했다. [검사 로그](../output/catalog-polish/e2e-final.log)
- 전용 프로젝트 라벨 확인 후 `docker compose -p ax-catalog-polish-261111 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 컨테이너 2개, 네트워크, 테스트 DB 볼륨을 제거했다.

## 2026-11-11 사원관리 검색, 목록, 상세 배치

성공 기준은 코발트/ISU와 라이트/다크, 기본/촘촘하게의 8개 조합에서 검색 조건을 함께 제출하고 조회 결과와 현재 선택한 사원 상세를 대조할 수 있는 것이다. 좁은 화면에서는 선택한 사원과 목록 사이를 키보드로 이동할 수 있어야 한다.

- Astryx의 필터형 표와 MetadataList 지침, unslop의 간격과 문구 기준으로 실제 사원 선택 화면을 검토했다. 기존 390px 화면에서 상세 이름은 화면 상단 기준 879px 지점에 있었다. 사번/이름/조직/상태를 같은 폼으로 옮기고, 목록 머리에 조회 건수와 선택 건수, 제출한 조건을 배치했다. 현재 선택 ID에 맞는 상세와 첨부 파일을 함께 표시하고 조회 실패나 대기는 해당 위치에 안내한다. [화면 기준](../DESIGN.md#조회-편집-다운로드)
- `node output/employee-polish/capture.mjs before`와 `node output/employee-polish/capture.mjs after`로 실제 E001을 선택하고 넓은 화면의 목록/상세 시작선과 모바일의 상세 링크를 확인했다. [개선 전](../output/employee-polish/before-desktop.png), [개선 후](../output/employee-polish/after-desktop.png), [다크 촘촘하게](../output/employee-polish/after-dark-compact.png), [모바일](../output/employee-polish/after-mobile.png)
- 전용 PostgreSQL/OIDC에서 `pnpm migrate`, `pnpm seed` 성공. 페이지 CSS의 포맷을 정리한 뒤 최종 `pnpm check` 통과, 경계 검사 70개 소스. `pnpm test` 단위 41개 통과, test 프로필 호스트 `pnpm build` 성공. [빌드 로그](../output/employee-polish/build.log)
- `pnpm exec playwright test --config output/employee-polish/host.config.ts` 전체 55개 중 54개가 통과했다. 컴포넌트 카탈로그 저장 버튼 검사는 로그인 횟수 제한 안내에서 멈췄고 같은 빌드와 인증 설정으로 해당 검사를 재실행해 통과했다. [전체 로그](../output/employee-polish/e2e.log), [재실행 로그](../output/employee-polish/retry.log)
- 네 테마와 두 밀도에서 조직 담당자의 실제 사번/이름/조직/재직 조건 제출, 적용 전후 조건 구분, 조회 11건에서 1건으로 축소, E001에서 E002로 상세 교체, 급여 열 권한, 데스크톱 목록과 상세 정렬을 확인했다. 320px에서 상세/목록 링크의 키보드 이동과 가로 넘침을 확인했다. 지연 응답과 HTTP 503에서는 이전 사원의 첨부 작업이 표시되지 않았다. 1440x900 조회형에서 완전히 보이는 행은 기본 9행, 촘촘하게 15행이었다.
- 작업 전용 프로젝트 라벨을 확인한 뒤 `docker compose -p ax-employee-polish-261111 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 컨테이너 2개, 네트워크와 테스트 DB 볼륨을 제거했다.

## 2026-11-11 업무 화면 템플릿과 공통 신청서 설계

성공 기준은 기존 그리드 1~4개 옆에서 상세 탭, 선택 팝업, 변경 전후 비교를 실행하고 교육 신청을 첫 사례로 하는 공통 신청서의 구현 경계와 인수 기준을 정하는 것이다.

- 화면 템플릿을 ‘목록 배치’와 ‘입력과 검토’로 정리했다. 기준 과정 변경 시 첫 상세 탭을 복원하고, 과정 선택 팝업은 적용한 값만 부모 화면에 전달한다. 변경 비교에서 수정한 항목만 볼 수 있다. 예시는 브라우저의 가상 데이터를 사용한다. [선택 기준](../DESIGN.md#업무-템플릿-선택-기준)
- [신청서 설계안](superpowers/specs/2026-11-11-request-form.md)과 [실행 계획](superpowers/plans/2026-11-11-request-form.md)에 본인 초안, 입력/검토, 실제 접수, 재시도/충돌/권한 기준과 미확정 운영 정책을 기록했다. 이번 변경은 신청 Service/API/DB 구현을 포함하지 않는다. Python으로 설계 문서의 로컬 링크를 확인했다.
- 전용 PostgreSQL/OIDC 환경에서 `pnpm migrate`, `pnpm seed` 성공. 최종 `pnpm check` 통과, 경계 검사 71개 소스. `pnpm test` 단위 41개 통과, test 프로필 호스트 `pnpm build` 성공. [빌드 로그](../output/workflow-templates/build.log)
- `pnpm exec playwright test --config output/workflow-templates/host.config.ts workflow-templates workspace-system appearance status-badge text-field` 관련 브라우저 테스트 16개 통과. 8개 테마/밀도 조합에서 기존 그리드와 상세 탭의 기준 행 변경, 팝업 검색 0건/선택 적용/Escape 취소, 변경 항목 필터를 확인했다. 320px에서 대화상자 폭, Tab 포커스 유지, 닫은 뒤 실행 버튼 복원도 검증했다. [검사 로그](../output/workflow-templates/final-e2e.log)
- `node output/workflow-templates/capture.mjs`로 최종 [상세 탭](../output/workflow-templates/course-tabs.png), [변경 비교](../output/workflow-templates/comparison.png), [모바일 팝업](../output/workflow-templates/mobile-picker.png)을 캡처했다.
- 전용 프로젝트 라벨을 확인한 뒤 `docker compose -p ax-templates-261111 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 컨테이너 2개, 네트워크, 테스트 DB 볼륨을 정리했다.

## 2026-11-11 공통 신청서의 교육 신청 작성/검토 예시

성공 기준은 과정 선택과 신청 사유 입력 후 검토와 수정을 반복해도 선택값과 여러 줄 사유가 유지되며, 네 테마 각각 1440px/320px에서 키보드로 완료할 수 있는 것이다.

- 디자인 시스템의 화면 템플릿에 ‘교육 신청서’를 추가했다. 기존 과정 선택 팝업을 재사용한다. 브라우저 초안에서 필수값과 공백을 검사하고, 단계 전환 시 작성/검토 제목에 포커스를 준다. 신청자와 교육 과정은 가상 데이터다. [작성](../output/request-form-261111/write.png), [검토](../output/request-form-261111/review.png), [모바일 검토](../output/request-form-261111/mobile-review.png)
- [신청서 설계안](superpowers/specs/2026-11-11-request-form.md)에 실제 교육 신청의 결재선 필요와 정책 미결정 항목을 반영했다. [실행 계획](superpowers/plans/2026-11-11-request-form.md)에 계정/사원/조직 책임자 연결부터 결재함, 구매요청으로 이어지는 확장 순서를 제안했다. Hallmark의 업무 화면 기준과 SaaSFrame의 Remote 신청/승인 사례, Frappe HR 부서 설정, ERPNext 입고 문서를 확인했다.
- 검증 전용 PostgreSQL/OIDC에서 `pnpm migrate`, `pnpm seed` 성공. test 프로필 호스트 `pnpm build` 성공. `pnpm check` 통과, 경계 검사 71개 소스. `pnpm test` 단위 41개 통과. [빌드 로그](../output/request-form-261111/build.log)
- `pnpm exec playwright test --config output/request-form-261111/host.config.ts request-form workflow-templates workspace-system` 최종 관련 E2E 8개 통과. 교육 신청서는 네 테마 각각 1440px/320px에서 검증했다. 필수값 누락/공백, 과정 선택 적용/취소, 검토 후 원래 값과 줄바꿈 복원, 과정과 사유를 바꾼 두 번째 검토/수정, 키보드 포커스와 가로 넘침을 확인했다. [최종 브라우저 로그](../output/request-form-261111/browser-final.log)
- 프로젝트 라벨을 확인하고 `docker compose -p ax-request-form-261111 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 전용 컨테이너 2개, 네트워크, 테스트 DB 볼륨을 제거했다.

## 2026-11-11 인사/조직 기준정보

성공 기준은 활성 업무 계정으로 본인의 연결 사원, 현재 소속과 조직 책임자를 조회하고, 관리자가 계정 연결과 책임자를 수정한 뒤 서버에서 다시 확인할 수 있는 것이다. 비관리자 변경 거부, 버전 충돌, 중복 요청, 기존 DB 업그레이드와 재seed를 확인한다. 네 테마와 모바일에서 실제 화면을 조작하고 별도 코드 리뷰와 디자인 리뷰를 거친다.
- 사원관리와 디자인 시스템의 메뉴에서 `/organization`으로 진입할 수 있다. 일반 사용자는 본인 사원/조직/책임자만 조회하고, 전체 범위 관리자만 계정 연결 및 책임자를 지정/해제한다. 계정 연결 변경은 대상의 권한 버전을 갱신한다. 현재 시점 조회를 제공하며 발령 이력과 상신 스냅샷은 후속이다.
- 전용 PostgreSQL/OIDC 환경에 이전 버전 DB를 구성해 `pnpm migrate` 반복 실행과 재seed를 확인했다. 기존 연결 E004와 사원 24명이 보존됐다. 최종 0003 마이그레이션으로 기존 미대응 사원 ID가 있는 별도 DB도 두 번 마이그레이션했다. 기존 ID는 보존하고 새 연결의 외래 키는 검사한다. 새 DB에서 E001/E002 계정 연결과 조직A 책임자, 조직B 공석을 확인했다. `pnpm exec drizzle-kit check --dialect=postgresql --out=packages/server/db/migrations` 통과.
- 코드 독립 리뷰에서 발견한 계정 중복 지정 오류 뒤 선택 잠금, 휴직/삭제 책임자의 공석 표시, 사원 등록과 조직 책임자 변경의 잠금 경합을 수정했다. 조직행에는 FOR NO KEY UPDATE를 사용한다. 실 PostgreSQL에서 해당 잠금과 FK KEY SHARE가 양립하고 두 번째 책임자 변경은 대기함을 확인했다.
- 디자인 독립 리뷰와 실제 브라우저 조작을 반영해 관리자 편집의 현재값/변경값을 넓은 화면에서 두 열로 배치하고, 모바일에서는 재조회 후 대상 선택 필드에 포커스를 복원한다. `node output/org-reference-261111/click-review.mjs`로 가상조직B의 E013 책임자 지정, 재조회와 복원, 담당자 접근, 320px 포커스를 확인했다. [데스크톱](../output/org-reference-261111/admin-desktop.png), [모바일 관리자](../output/org-reference-261111/admin-mobile-edit.png), [모바일 내 소속](../output/org-reference-261111/member-mobile.png)
- 생성 마이그레이션 메타데이터 포맷을 맞춘 뒤 `pnpm check` 통과, 아키텍처 76개 소스. `pnpm test` 단위 41개 통과. test 프로필 호스트 `pnpm build` 성공. Windows 호스트에서 기존 파일/PDF 검사 2개가 환경 차이로 실패해, 전용 Linux 러너로 최종 `pnpm test:integration`을 실행했다. 조직 6개를 포함한 실제 PostgreSQL 통합 검사 26개 모두 통과. [빌드 로그](../output/org-reference-261111/build.log), [통합 검사](../output/org-reference-261111/integration-linux.log)
- `pnpm exec playwright test --config output/org-reference-261111/host.config.ts`로 전체 브라우저 파일을 두 그룹으로 실행했다. 첫 그룹 15/15, 둘째 그룹 44/45 통과. 기존 그리드 상태 중첩 검사는 로그인 횟수 제한 안내에서 멈췄고, 같은 설정에서 단독 재실행해 통과했다. 관리자와 담당자의 실제 연결 변경 반영, 권한 거부, 저장 후 대상 포커스 복원, 네 테마와 1440px/320px를 확인했다. [신규 업무 및 관련 화면](../output/org-reference-261111/e2e-organization.log), [회귀 검사](../output/org-reference-261111/e2e-regression.log), [재실행](../output/org-reference-261111/e2e-rerun.log)
- 코드 리뷰와 디자인 리뷰가 수정본을 각각 재검토해 병합 차단 사항 없음을 확인했다. 독립 Linux 러너/도구 이미지를 정리하고, 프로젝트 라벨 확인 후 `docker compose -p ax-org-ref-261111 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 전용 컨테이너 2개, 네트워크와 DB 볼륨을 제거했다.

## 2026-11-11 내 신청함과 교육 신청 초안 저장

성공 기준은 교육 과정과 여러 줄 신청 사유를 본인의 서버 초안에 저장하고 브라우저 종료 후 새 세션에서 재로그인하여 같은 문서를 이어서 수정하는 것이다. 타인 초안 접근 거부, 중복 요청, 버전 충돌, 부분 입력을 확인하고 네 테마와 두 밀도, 모바일을 실제 브라우저에서 검증한다.
- 새 업무 메뉴와 `/my-requests`를 연결했다. 목록/상세/저장은 현재 계정 권한과 소유권을 서버에서 검사한다. 사유는 원문대로 보관하며 목록 응답, 감사 이벤트, 멱등 응답에는 복사하지 않는다. 다른 계정의 초안은 관리자도 조회/수정할 수 없다. 카탈로그의 교육 신청서는 브라우저 예시로 유지한다.
- 변경 전 스키마의 전용 PostgreSQL/OIDC에 `pnpm migrate`, `pnpm seed`를 실행하고 새 0004 마이그레이션과 시드를 두 번 실행했다. 사원 24명 보존과 과정 24개를 확인했고 `pnpm exec drizzle-kit check --dialect=postgresql --out=packages/server/db/migrations`가 통과했다.
- 독립 코드 리뷰에서 응답 유실/버전 충돌 이후 편집을 떠날 때 목록과 선택 상세를 함께 다시 읽도록 보완했다. 디자인 리뷰를 통해 검색 조건 초기화 뒤 검색창 포커스를 복원하고, 데스크톱 레이블 줄바꿈과 320px 관리자 메뉴 배치를 바로잡았다. 두 리뷰 모두 최종 차단 사항 없음.
- `node output/inbox-261111/click-review.mjs`로 Chrome을 종료한 뒤 새 브라우저 프로세스에서 다시 로그인해 ED-003의 여러 줄 사유를 이어 썼다. 초안 ID 유지, rowVersion 증가, 다른 계정의 단건 조회 404와 320px 편집을 확인했다. [직접 조작 로그](../output/inbox-261111/click-review.log), [신청함](../output/inbox-261111/desktop-inbox.png), [모바일 편집](../output/inbox-261111/mobile-editor.png)
- 포맷 정리 후 `pnpm check` 통과, 경계 검사 83개 소스. `pnpm test` 단위 41개 통과. 최종 test 프로필 호스트 `pnpm build` 성공. 기존 main DB에 업그레이드한 전용 Linux 환경에서 `pnpm test:integration` 총 32개 통과. 교육 초안 6개에는 부분 입력, 동시 요청, 다른 계정 접근, 유실 재시도, 권한 버전 변경, 충돌 검사가 포함된다. [빌드 로그](../output/inbox-261111/build.log), [통합 검사 로그](../output/inbox-261111/integration-linux.log)
- `pnpm exec playwright test --config output/inbox-261111/host.config.ts`로 전체 브라우저 테스트를 세 그룹으로 실행했다. 62개 중 60개가 첫 실행에서 통과했다. 응답 유실 테스트는 Next 자체 alert까지 매칭하는 검사 선택자를 수정했다. 기존 모바일 화면 설정 테스트는 로그인 횟수 제한에서 멈췄다. 같은 빌드에서 두 검사 및 초안 재로그인 검사를 다시 실행해 3/3 통과했다. [신청함 그룹](../output/inbox-261111/e2e-inbox.log), [데이터 그룹](../output/inbox-261111/e2e-data.log), [나머지 그룹](../output/inbox-261111/e2e-other.log), [최종 재검사](../output/inbox-261111/final-recheck.log)
- 1440px/320px 각각에서 네 테마와 두 밀도를 순회하며 검색 0건과 초기화, 상세/편집과 줄바꿈 보존, 검토/복귀 및 수정 재저장을 확인했다. 응답 유실 재시도에서 같은 requestId로 단일 초안을 복구하고 실제 두 탭의 409 이후 사유가 보존됐다.
- 독립 Linux 러너를 정리하고, Compose 전용 라벨 확인 후 `docker compose -p ax-inbox-261111 -f compose.yaml -f <임시 포트 설정> --profile test down --volumes --remove-orphans`로 테스트 컨테이너, 네트워크, DB 볼륨을 제거했다.

## 2026-11-11 로그인 홈과 계정별 포털/내 업무 선택

성공 기준은 첫 로그인에 ‘내 업무’를 열고, 홈에서 고른 마지막 모드를 같은 업무 계정의 다음 로그인에 복원하는 것이다. 개인 초안에 한 번에 진입하고, 포털에서는 현재 권한에 맞는 업무로 이동하며, 320px와 라이트/다크에서도 같은 작업을 수행할 수 있어야 한다.

- `git ls-remote origin refs/heads/main`으로 착수 시 로컬과 원격 main의 `134887a` 일치를 확인했다. 비밀번호와 SSO의 목적지를 홈으로 바꾸고 일반 업무 화면의 홈 링크에 기존 이탈 확인을 연결했다.
- 전용 DB에 이전 이관과 시드를 적용한 뒤 `pnpm migrate`로 업그레이드해 기존 업무 계정 6개가 모두 ‘내 업무’로 시작하는 것을 확인했다. 홈 모드는 PostgreSQL의 업무 계정에 저장한다. [이관](../packages/server/db/migrations/0005_home_mode.sql)
- `pnpm check` 통과(경계 88개 소스), `pnpm test` 41개 통과, test 프로필 `pnpm build` 성공. 전용 Linux 러너에서 `pnpm test:integration` 35개 통과. [정적 검사](../output/home-261111/check.log), [빌드](../output/home-261111/build.log), [통합 검사](../output/home-261111/integration-linux.log)
- `node output/home-261111/direct-entry.mjs`로 320px Chrome에서 SSO 로그인 후 사원관리, 인사/조직, 내 신청함 URL 직접 진입과 홈 복귀를 확인했다. 잘못된 초안 링크에서 목록으로 돌아가고, 작성 중 홈 이동을 취소한 뒤 입력값을 확인하고 다시 홈으로 이동했다. [직접 조작 로그](../output/home-261111/direct-entry.log)
- 새 브라우저의 계정별 모드 복원, SSO로 빈 신청 열기, 저장 오류 재시도와 저장 중 로그아웃, 최근 수정한 초안의 과정/사유 복원 검사가 통과했다. 동일 계정, 동일 데이터의 실제 화면을 캡처했다. [내 업무 라이트](../output/playwright/home-work-light.png), [내 업무 다크](../output/playwright/home-work-dark.png), [포털 라이트](../output/playwright/home-portal-light.png), [포털 다크](../output/playwright/home-portal-dark.png), [320px 포털](../output/playwright/home-portal-320.png)
- 독립 코드 리뷰 후 홈 모드 저장 실패가 로그아웃을 취소하지 않도록 수정했다. 독립 디자인 리뷰 후 포털 바로가기를 모바일에서 한 열로 표시하고 실제 캡처 5장을 재확인했다.
- 첫 전체 브라우저 실행에서 연속 비밀번호 로그인 3건이 횟수 제한에 걸렸다. 테스트 도우미가 429의 재시도 시간을 준수하도록 조정하고, 저장 도중 로그아웃했을 때 PUT 성공/실패 양쪽의 세션 종료 검사를 추가했다. `pnpm exec playwright test --config output/home-261111/host.config.ts` 최종 전체 67개 통과. [첫 검사](../output/home-261111/e2e.log), [최종 검사](../output/home-261111/e2e-final.log)
- 브라우저 검증용 호스트 Web/Worker 종료 후 전용 Compose 프로젝트 `ax-home-261111`의 컨테이너, 네트워크, 볼륨과 작업 전용 러너 이미지를 정리했다. 프로젝트 라벨 및 전용 이미지 이름으로 잔여 자원이 없는 것을 확인했다.

## 2026-11-13 내 업무 홈의 Next.js와 Rust 조회 시간 비교

성공 기준은 동일 계정, 동일 DB, 동일 초안으로 로그인 클릭부터 이어쓰기 링크를 실제로 누를 수 있는 시간과 과정/사유가 편집기에 복원되는 시간을 구하는 것이다.

- `51af51e`의 격리된 사본에서 `pnpm build`, Windows 네이티브 Rust 1.95.0으로 `cargo build --locked --release`를 실행했다. Next.js가 로그인, 세션, React 화면과 편집기를 담당하고, 실험군만 인증 후 홈 데이터 조회를 Rust 서비스에 위임한다. [측정 조건과 소스](../output/home-rust-bench/method.md)
- `node output/home-rust-bench/rust/check.mjs`에서 기존 서비스와 전체 홈 데이터의 일치, 잘못된 내부 토큰 401, 이전 권한 버전 403을 확인했다. `node output/home-rust-bench/control/compare.mjs`에서 같은 로컬 HTTP 조건으로 16쌍 예열, 240쌍 실측했고 응답 512개가 모두 원본과 일치했다. 조회 요청/응답 중앙값은 Node.js 6.07ms, Rust 7.12ms다. [조회 결과](../output/home-rust-bench/control/summary.json)
- `node output/home-rust-bench/browser.mjs`로 로컬 Chrome 한 사용자, 예열 4쌍과 본 측정 40쌍을 완료했다. 실패 0쌍. `python -X utf8 output/home-rust-bench/analyze.py`로 계산한 로그인 클릭부터 링크 클릭 가능까지 중앙값은 Next.js 124.4ms, Rust 조회 122.4ms였고, 같은 쌍 안의 차이 중앙값은 -0.8ms(95% 부트스트랩 구간 -5.4~+2.1ms)였다. 이어서 작성한 초안의 과정과 사유가 편집기에 보이기까지는 각각 260.3ms, 254.8ms였다. 단일 사용자 조건에서 홈 조회를 Rust로 옮겼을 때 일관된 사용 동선 단축은 관찰되지 않았다. [측정 결과](../output/home-rust-bench/results.md), [원본 데이터](../output/home-rust-bench/raw.jsonl)
- 검증용 Next, Rust, Node 서버를 종료했다. 프로젝트 라벨 확인 후 `docker compose -p ax-homebench-261113 -f compose.yaml -f output/home-rust-bench/db-compose.yaml --profile test down --volumes --remove-orphans`로 전용 컨테이너 2개, DB 볼륨과 네트워크를 제거했다. `cargo clean`과 rustup 제거로 Rust 빌드와 툴체인을 정리했다. 자동 승인 검토가 TEMP의 빌드 사본과 일부 설치 파일 삭제를 거부해 해당 파일은 남아 있다. [Docker 정리 로그](../output/home-rust-bench/db-cleanup.log)

## 2026-11-13 로그인 후 홈 조회의 동시 접속 비교

성공 기준은 50명, 500명, 2,000명의 서로 다른 업무 계정이 동시에 로그인 후 홈을 반복 조회할 때 실제 본인 초안 링크를 검증하고, 정상 응답 처리량, 지연 분포, 오류 및 실제 동시 요청 수를 기록하는 것이다.

- 전용 `ax-homeload-261113`의 PostgreSQL 18.6에 이관과 시드를 적용하고 2,000명의 개별 비밀번호 세션, 개인 초안, 사원 연결을 검증했다. `node output/home-load-261113/validate.mjs`에서 3가지 구현의 실제 홈 응답과 선택 계정의 링크를 확인했다. 기존 Next.js 프로덕션 빌드에서 로그인 세션 확인과 서버 렌더링을 공통으로 사용하며, Rust와 별도 Node.js 비교군은 홈 데이터 조회를 각각 별도 HTTP 서버로 분리한다. [픽스처 검증](../output/home-load-261113/db/fixture.json)
- `node output/home-load-261113/run-load.mjs`로 각 조건을 순서를 바꿔 2회씩 총 18회 실행했다. `python -X utf8 output/home-load-261113/stats/analyze.py output/home-load-261113/client/runs --prefix main-`로 원자료를 검산했다. 측정 구간 141,770건 정상, 오류/타임아웃 0건, 목표 동시 요청 수를 모두 달성했다. [측정 방식](../output/home-load-261113/method.md), [반복별 결과와 백분위수](../output/home-load-261113/stats/results.md)
- 현재 Next.js 대비 Rust 분리형의 성공 처리량 변화는 50명 +9.5%, 500명 +22.0%, 2,000명 +28.6%였다. 2,000명에서 기존 Next.js / Rust 분리형 / Node.js 분리형의 처리량은 각각 227.5 / 292.6 / 329.1건/초, P95는 10.70 / 8.67 / 7.07초였다. 기존 풀 5개와 달리 분리형은 Next 인증과 홈 조회에 각 최대 5개 연결을 쓴다. Rust와 분리형 Node는 같은 DB 연결 예산과 HTTP 경계를 사용했으며, 이 결과는 Rust 고유의 개선을 뒷받침하지 않는다. [서버 자원 표본](../output/home-load-261113/monitor/summary.json)
- 실험 서버와 모니터를 종료하고 `docker compose -p ax-homeload-261113 -f compose.yaml -f output/home-load-261113/db/ports.yaml --profile test down --volumes --remove-orphans`로 전용 자원을 정리했다. 임시 세션 목록, 내부 토큰과 이번 실험에서 설치한 Rust 툴체인을 제거했다. 전용 포트의 리스너 0개를 확인했다. [DB 정리](../output/home-load-261113/db/cleanup.log), [Rust 정리](../output/home-load-261113/rust/cleanup.log)

## 2026-11-13 홈 조회의 단일 DB 풀 5개/10개와 분리형 비교

성공 기준은 기존 Next.js의 조회 경로를 유지한 채 DB 연결 풀의 최대 크기만 5개에서 10개로 바꾸어, 동시 50명, 500명, 2,000명의 지연과 처리량을 구하고 인증/조회가 각각 5개를 사용하는 분리형 Node.js와 Rust에 같은 부하를 주어 대조하는 것이다.

- 테스트 전용 PostgreSQL 18.6에 실제 세션과 개인 초안 2,000개를 준비하고 `ANALYZE`를 실행했다. `pnpm build`로 생성한 같은 Next.js 16.3.6 빌드의 두 인스턴스에 최대 풀 5/10을 설정하고 HTML의 실제 풀 옵션과 DB 세션 이름으로 구분했다. `node output/home-pool-261113/node/verify.mjs --rust`로 분리형 서버의 응답 동등성을 확인했다. [측정 조건](../output/home-pool-261113/method.md), [픽스처 검증](../output/home-pool-261113/db/fixture.json)
- `node output/home-pool-261113/suite.mjs`로 4개 구성, 3개 부하를 두 번씩 순서를 바꿔 측정했다. 요청 원자료와 집계 결과 대조에서 정상 188,316건, 실패/타임아웃 0건이며 각 측정에서 목표 동시성을 달성했다. 단일 풀 5→10의 처리량 변화는 50명 -3.4%, 500명 +11.2%, 2,000명 -3.1%였다. 500명, 2,000명에서 두 반복의 증감 방향이 달라 풀 10의 일관된 이점은 확인되지 않았다. [결과 및 반복별 편차](../output/home-pool-261113/stats/results.md)
- 같은 최대 연결 10개인 분리형은 단일 풀 10 대비 처리량이 부하별로 18.4~32.4% 높았다. 2,000명의 단일 풀 10 / 분리 Node / 분리 Rust는 각각 242.2 / 286.7 / 312.6건/초, P95는 10.811 / 9.395 / 7.134초였다. 측정 구간에 해당하는 PostgreSQL 관측 198건에서 단일 구성은 5/10, 분리 구성은 5+5 연결을 확인했다. [DB 및 프로세스 계측](../output/home-pool-261113/monitor/summary.json)
- 실험 서버와 모니터를 종료하고 전용 프로젝트 라벨을 확인했다. `docker compose -p ax-homepool-261113 -f compose.yaml -f output/home-pool-261113/db/ports.yaml --profile test down --volumes --remove-orphans`로 테스트 Docker 자원을 정리하고 세션 목록, 내부 토큰, 실험용 Rust 빌드/툴체인을 제거했다. 전용 포트 6개의 리스너가 모두 해제됐음을 확인했다. [Docker 정리](../output/home-pool-261113/db/cleanup.log)


## 2026-11-23 로컬 저장소와 개발 도구 동기화

성공 기준은 AX Starter와 Vibe HR의 로컬 HEAD를 추적 브랜치와 대조하고, 기존 작업을 보존한 상태에서 개발 도구와 스킬의 설치 결과를 확인하는 것이다.

- AX Starter에서 `git fetch` 후 `git rev-list --left-right --count HEAD...@{u}`로 `51af51e` 기준 0/0을 확인했다. 개발 폴더에서 확인한 Git 작업 폴더 41개 중 13개를 갱신했고 19개는 원격과 같았다. 나머지 9개는 원격 미설정 5개, 추적 브랜치 미설정 3개, 공통 이력이 없는 Jarvis 1개다.
- Vibe HR에서 `git merge --ff-only origin/main`으로 `6cb638e`에서 `36db012`까지 반영했다. 한국어 작업 지침의 실행 백엔드와 검증 명령을 Rust 기준으로 맞췄다. 스테이징 78개 중 지침 외 77개 경로의 Git 내용과 스킬 3개의 삭제 상태를 기존 인덱스 백업과 대조했다. `git diff --check --cached -- AGENTS.md`를 통과했다.
- `codex --version`에서 0.171.0, `claude --version`에서 2.1.330, `astryx.cmd --version`에서 0.7.17을 확인했다. Codex 데스크톱 업데이트 검사 결과는 26.1117.41037, 최신 상태였다. `codex plugin list --json`으로 설치된 플러그인 21개를 확인했다. Claude 사용자 플러그인 9개를 점검했고 Caveman과 HyperFrames를 갱신했다.
- 전역 스킬의 설치 기준과 등록 원본을 대조하고 프로젝트 스킬은 최신 소스에서 설치한 사본과 파일별로 비교했다. Vibe HR 6개, EHR_6 5개가 일치했다. 원본에서 없어진 스킬과 원본을 특정할 수 없는 사용자 스킬은 보존했다. 애플리케이션 빌드와 P1 테스트는 실행하지 않았다.


## 2026-11-23 ERPNext 구매 및 HR 연계 소스 조사

성공 기준은 구매요청에서 원장까지의 행 연결, 제출/취소와 워커 경계를 실제 코드로 확인하고 AX Starter 교육 신청과 구매요청에 적용할 순서를 제안하는 것이다.

- ERPNext에서 `git rev-parse HEAD`로 develop의 `42ddfad`를 확인했다. Python으로 모듈별 DocType JSON을 읽어 536개를 집계하고 `rg`로 구매 매핑과 제출/취소, 재고 재계산 큐, 부분 입고 테스트를 추적했다. `gh api`로 Frappe HR의 ERPNext 의존성과 급여 전표 생성 경로를 확인했다. [소스 분석과 적용안](ERPNEXT_REFERENCE.md)
- 분석 문서의 고유 링크 24개를 추출하고 로컬 경로와 고정 ERPNext 커밋의 파일, 행 번호를 확인했다. ERPNext와 HRMS의 업무 서버, DB, 테스트는 실행하지 않았다.
- Claude의 REA 스킬 파일 7개를 Codex 사용자 스킬 경로에 복사해 파일별 SHA-256을 대조했다. `codex app-server`의 `skills/list`에서 활성 등록을 확인했다. 전체 소스 조사에는 REA 바이너리 분석 도구가 필요하지 않았다.


## 2026-11-23 교육 신청 상신과 공통 결재함 설계

성공 기준은 교육 신청의 실제 접수부터 소속 조직 책임자와 교육 담당자의 순차 결재까지 서버 상태, 권한, 동시 처리 규칙을 정하고, 구매요청이 같은 결재함을 사용할 경계를 구현 단위로 나누는 것이다.

- `git status --short --branch`, `git rev-list --left-right --count HEAD...@{u}`로 기존 작업과 원격 대비 0/0을 확인했다. `rg`, `Get-Content`로 초안, 조직 책임자, 역할, 홈 링크, API와 테스트를 대조했다.
- 사용자가 교육 담당자의 최종 승인을 선택했다. [기능 스펙](superpowers/specs/2026-11-23-education-approval.md)과 [구현 계획](superpowers/plans/2026-11-23-education-approval.md)에 확정된 결재 순서와 제안 정책을 구분했다.
- Python으로 관련 로컬 링크 24개, 구현 단계와 인수 기준 11/11 연결, 새 스펙/계획의 금지 문자 0건을 확인했다. `git diff --check`로 편집한 기존 제품 기준과 이전 계획의 공백 오류가 없음을 확인했다. 설계 단계이며 DB 이관, 앱 구현과 업무 테스트는 실행하지 않았다.


## 2026-11-23 교육 신청 상신과 공통 결재함 구현

성공 기준은 서로 다른 실제 로그인 세션 세 개에서 상신, 조직 책임자 승인, 교육 담당자 최종 승인이 같은 접수번호에 기록되고, 신청 유형이 달라져도 공통 목록과 결정 서비스를 재사용하는 것이다. 기존 초안 데이터는 보존한다.

- 공통 접수/단계 서비스, 교육 스냅샷과 모집/담당 설정, 검토/상신/결정/회수 API를 추가했다. 신청자와 지정 계정/사원을 서버에서 다시 확인하고, 단계 전이와 성공 감사 및 멱등 응답을 같은 트랜잭션으로 저장한다. [결재 서비스](../packages/server/approvals/service.ts), [교육 상신](../packages/server/education-requests/approval.ts), [로컬 사용법](../README.md)
- 기존 0005 DB에 부분 초안을 넣고 0006을 두 번 적용했다. ID, 소유 계정, 버전, 수정 시각, 원문 동일성을 확인했고 시드를 두 차례 실행했다. `pnpm exec drizzle-kit check --dialect postgresql --out packages/server/db/migrations`도 통과했다. [이관 검증](../output/approval-261123/migration.log)
- `pnpm check`에서 포맷, lint, TypeScript, 아키텍처 경계 102개 소스 통과. `pnpm test` 41개 통과. 격리 Linux 러너에서 `pnpm test:integration` 45개 통과. 결재 전용 10개에는 상신 재전송, 승인/반려와 회수 경합, 결재선 변경, 비활성 계정, 다음 단계 쓰기 실패 시 롤백, 다른 업무 유형의 단일 단계 처리가 포함된다. [정적 검사](../output/approval-261123/check.log), [단위 검사](../output/approval-261123/unit.log), [통합 검사](../output/approval-261123/integration-linux.log)
- 첫 전체 E2E에서 교육 담당자로 택한 사원이 기존 조직 연결 테스트 대상과 겹쳐 1개가 실패했다. 시드에서 별도 재직 사원을 지정한 뒤 새 DB와 프로덕션 빌드에서 Playwright 전체 69개가 통과했다. [전체 브라우저 검사](../output/approval-261123/e2e-final.log)
- 모바일 행 제목, 오류 색상과 입력 연결, 상세에서 목록으로 포커스 복귀, 결재 전용 계정의 홈 진입을 보완했다. 최종 `pnpm build` 통과. 해당 빌드의 영향 범위 E2E 13개 중 12개가 첫 회에 통과했다. 결재 오류 선택자가 Next의 전역 안내까지 매칭한 1개는 접수 상세 영역으로 한정한 뒤 같은 빌드에서 결재 E2E 2개를 다시 실행해 모두 통과했다. 정상 결재, 2차 선조회 거부, 네 테마, 빈 반려 사유, 키보드 복귀, 응답 유실 재시도, 반려 후 복사와 회수를 확인했다. [빌드](../output/approval-261123/build-shipped.log), [영향 범위 검사](../output/approval-261123/shipped-e2e.log), [최종 결재 검사](../output/approval-261123/verified-accounts.log), [320px](../output/approval-261123/approval-mobile.png), [1440px](../output/approval-261123/approval-desktop.png)
- 테스트 DB에서 `AX-00000004`의 신청자 `hr-admin`, 1차 실제 처리자 `org-manager`, 2차 실제 처리자 `education-reviewer`, 최종 상태 `APPROVED`와 버전 3을 대조했다. [접수/결재 DB 기록](../output/approval-261123/receipt-evidence.csv)
- 전용 웹과 워커 종료 후 프로젝트 라벨, 컨테이너와 볼륨 이름을 확인했다. `docker compose -p ax-approval-261123 -f compose.yaml -f output/approval-261123/override.yaml --profile test down --volumes --remove-orphans`를 실행하고 참조 컨테이너 0개인 전용 러너 이미지를 제거했다. [정리 결과](../output/approval-261123/cleanup.log)

## 2026-11-23 교육 결재 푸시와 구매요청 설계

성공 기준은 교육 결재 구현이 원격 main에 반영됐는지 확인하고, 구매요청의 두 단계 승인, 중앙 결재선 관리, 승인 행의 공급사별 분할 발주를 구현 가능한 인수 기준으로 정의하는 것이다.

- `pnpm check`로 경계 102개 소스와 정적 검사를 확인하고 `pnpm test` 단위 41개를 재실행해 통과했다. 교육 결재 변경을 `7705543`에 커밋하고 `git push origin HEAD:main` 후 `git ls-remote origin refs/heads/main`으로 전체 SHA 일치를 확인했다. 이전 조사 자료와 로컬 실험 기록은 해당 커밋에서 제외했다.
- [구매요청 설계](superpowers/specs/2026-11-23-purchase-request-to-order.md)와 [구현 계획](superpowers/plans/2026-11-23-purchase-request-to-order.md)을 작성했다. 사용자가 조직 책임자와 구매 책임자의 순차 승인, 구매 담당자의 공급사별 분할 발주, 결재선 통합 관리를 선택했다.
- Python으로 설계와 계획의 상대 링크 17개, 구현 단계와 인수 기준 9/9 연결, 분할 예시의 최종 잔량 0/0을 확인했다. 구매 기능은 설계 단계다.

## 2026-11-23 공통 결재선 관리, 구매요청과 공급사별 분할 발주 구현

성공 기준은 교육과 구매의 결재선을 한 화면에서 개정하고, 구매요청의 조직 책임자/구매 책임자 승인을 거쳐 담당자가 승인 수량을 공급사별 발주 초안에 정확히 배정하는 것이다. 이전에 접수된 문서는 당시 결재자를 유지한다.

- [결재선 관리](../packages/server/approvals/policies.ts), [구매 서비스](../packages/server/purchasing/service.ts), [발주 화면](../apps/web/app/purchase-orders/page.tsx)을 추가하고 교육 상신, 공통 결재 상세, 본인 목록과 복사를 연결했다. [계정별 로컬 확인 방법](../README.md)
- 기존 0006 DB 두 사본으로 0007 이관을 확인했다. 대기/완료 문서의 접수번호, 버전, 처리 이력을 대조하고 대기 문서의 최종 승인까지 실행했다. 담당 설정이 없던 기존 설치는 시드 후에도 미설정으로 남았다. `pnpm exec drizzle-kit check --dialect postgresql --out packages/server/db/migrations` 통과. [이관 및 시드 결과](../output/purchase-261123/upgrade.log)
- `pnpm check`에서 포맷, lint, 타입 검사, 경계 117개 소스가 통과했다. `pnpm test` 단위 41개, 격리 Linux 러너의 `pnpm test:integration` 50개가 통과했다. 정책 게시 경쟁, 기존 지정자 보존, 잘못된 수량/품목/공급사, 타 조직 접근, 동시 수량 초과, 두 번째 행 실패 시 전체 롤백과 재시도를 검증했다. [정적 검사](../output/purchase-261123/check.log), [단위](../output/purchase-261123/unit.log), [DB 통합](../output/purchase-261123/integration-linux.log)
- 실제 로그인 계정 `purchase-user`, `org-manager`, `purchase-manager`, `purchase-buyer`로 요청, 순차 승인, 배정을 수행하고 `hr-admin`으로 결재선 미리보기와 새 버전 적용을 확인했다. `AX-00000004`에서 A사의 `PO-00000001`은 노트북 6대와 도킹스테이션 4개, B사의 `PO-00000002`는 노트북 4대이며 원요청 두 행의 최종 전환 잔량은 모두 0이다. [발주 행 대조](../output/purchase-261123/order-evidence.csv)
- 첫 전체 브라우저 실행은 70/71 통과였다. 품목 선택자를 브라우저의 실제 콤보박스 역할/이름으로 고쳐 구매 2개를 재검증했다. 모바일의 전환 완료 상태에는 잔량과 발주 결과를 표시하고, 오류 필드와 검토/수정 간 키보드 포커스를 보완했다. 다음 전체 실행은 구매, 교육을 포함해 70/71 통과했고 기존 ISU 사원 화면 진입 1개가 시간 초과됐다. [전체 실행](../output/purchase-261123/e2e-final.log), [모바일 결과](../output/purchase-261123/orders-mobile.png), [데스크톱 결과](../output/purchase-261123/orders-desktop.png)
- 구매 복사 재시도에 동일 행 ID를 유지하도록 보완한 최종 `pnpm build`가 통과했다. 해당 빌드에서 사원 화면 2개와 구매 3개를 재실행해 5/5 통과했다. 회수한 건의 복사 응답 유실, 같은 요청 키 재전송, 독립 세션 재로그인과 초안 재열기도 확인했다. [최종 빌드](../output/purchase-261123/build-shipped.log), [최종 브라우저 검사](../output/purchase-261123/shipped-e2e.log)
- 전용 웹/워커를 종료하고 라벨과 이름을 확인한 뒤 `docker compose -p ax-purchase-261123 -f compose.yaml -f output/purchase-261123/override.yaml --profile test down --volumes --remove-orphans`로 정리했다. 참조 컨테이너가 없는 전용 러너 이미지도 제거했다. [정리 결과](../output/purchase-261123/cleanup.log)

## 2026-11-28 그룹웨어 메인, HR과 ERP 진입, SMTP/IMAP 메일

성공 기준은 비밀번호 또는 SSO 로그인 뒤 그룹웨어 메인에서 허용된 HR과 ERP 업무를 열고, 다른 도메인의 메일 클라이언트와 편지 및 답장을 주고받는 것이다. 사용자가 실제 인터넷 사서함 연결을 후속으로 정해 격리된 SMTP와 IMAP 서버에서 검증했다. [스펙](superpowers/specs/2026-11-28-groupware.md), [로컬 실행 및 외부 사서함 설정](../README.md#그룹웨어와-메일)

- 두 홈 모드에서 HR, ERP와 메일 진입점을 제공한다. 인사 계정에서 사원관리와 구매요청을, 구매 담당 계정에서 발주 대기를 열었다. 메일은 계정별 IMAP 받은편지함과 SMTP 제출, 보낸편지 상세와 답장을 연결했다. 중복 요청을 DB에서 예약하며 접수 여부가 불명확한 발송은 자동 반복하지 않는다.
- 저장소 Dockerfile로 tools 및 runtime 이미지 빌드 성공. Next 빌드의 기존 동적 파일 경로 경고 9건은 남았다. `pnpm exec drizzle-kit check --dialect postgresql --out packages/server/db/migrations` 통과. 격리 test 프로필에서 `pnpm test` 41개, `pnpm test:integration` 51개 통과. 동시에 전송한 동일 요청의 실제 수신 수 1건, 다른 계정의 보낸편지 조회 거부, 받은편지 읽음 처리를 검사했다. [빌드](../output/groupware/clean-build.log), [단위](../output/groupware/final-unit.log), [통합](../output/groupware/final-integration.log)
- 기본 테스트 사서함 외에 별도 TLS 서버에서 `AX_MAIL_FIXTURE=0`, `AX_MAIL_CONFIG_FILE`, 테스트 CA를 적용해 `pnpm exec tsx output/groupware/provider-verify.ts`를 실행했다. 회사 역할 계정에서 SMTP로 보내고 독립 IMAP 클라이언트가 본문을 읽었다. 그 계정의 SMTP 답장을 그룹웨어 IMAP에서 읽고 대조했다. [TLS 검증](../output/groupware/provider-verify.log)
- 별도 로컬 데모에서 Playwright로 비밀번호 로그인, 사원관리, 구매요청, 시험 공급사의 수신 메일, 로그아웃과 SSO 재로그인을 확인했다. 로그인과 메일에 표시되던 기존 사원관리 브라우저 제목은 그룹웨어로 수정한 뒤 재빌드하고 제목과 진입을 다시 확인했다. [데모 검증](../output/groupware/demo-browser.log), [로그인](../output/groupware/demo-login.png), [메인](../output/groupware/demo-home.png), [메일함](../output/groupware/demo-mail.png)
- 첫 전체 브라우저 검사에서는 메일 오류와 Next 전역 알림을 함께 찾은 선택자를 메일 본문 영역으로 좁혔다. 홈 저장 중 로그아웃 시간 초과는 같은 홈 검사 두 건 재실행에서 통과했다. 격리 환경 재검사에서는 Linux Chromium의 가운데 버튼이 배경 미리보기 중 포커스된 아이디에 기본 선택 버퍼를 붙여 넣는 현상을 확인했다. 선택 버퍼를 채워 원래 동작을 두 번 재현하고, 배경의 mouseup 기본 동작만 막으면 두 번 모두 입력값과 포커스가 유지되는지 대조했다. 기존 로그인 검사를 이 조건으로 강화했다. [재현과 비교](../output/groupware/preview-focus.log), [메일 검사](../output/groupware/final-mail-e2e.log), [홈 재검사](../output/groupware/home-recheck.log)
- 최종 Dockerfile runtime 빌드와 `pnpm check` 통과(경계 검사 124개 소스). 서로 다른 test DB 두 개에서 데모와 같은 runtime 이미지로 `pnpm exec playwright test --shard=1/2`, `--shard=2/2`를 실행해 45/45, 30/30 통과했다. 가운데 버튼을 누른 뒤 아이디와 포커스 유지, HR/ERP 진입, TLS 설정 검증과 별도로 메일 오류 복구 및 실제 프로토콜 왕복을 확인했다. [최종 빌드](../output/groupware/release-build.log), [정적 검사](../output/groupware/release-check.log), [브라우저 1](../output/groupware/release-e2e-1.log), [브라우저 2](../output/groupware/release-e2e-2.log)
- 네 일회성 Compose 프로젝트에서 컨테이너, 네트워크, 전용 볼륨 이름과 라벨을 대조한 뒤 각 프로젝트의 `down --volumes --remove-orphans`를 실행했다. 프로젝트별 잔여 컨테이너, 볼륨, 네트워크는 모두 0개다. 참조 없는 작업 이미지와 태그를 정리했다. 로컬 시연 프로젝트는 실행 중이며 `http://localhost:3188/login`이 HTTP 200을 반환했다.
- [다른 PC 인계](../HANDOFF.md)와 [통합 플랫폼 v0.3 공개 인계본](PLATFORM_ARCHITECTURE_V0_3.md)을 추가했다. D1~D8, P0~P8과 상대 링크를 대조했다. `docker compose -p ax-groupware-demo -f compose.yaml -f compose.groupware.yaml --profile local config --quiet` 통과. 공개본에는 사내 점검 대상 파일 위치와 인증 서버 식별자를 옮기지 않았다.

## 2026-11-28 ISU 그룹웨어 로그인, 결재 바로가기와 SAP 전표 파일

성공 기준은 공식 ISU 심볼과 그라데이션 띠를 표시하고 로그인 첫 화면에서 3D 요청과 가로 넘침이 0건인 것, 결재자가 자기 차례인 문서를 홈에서 여는 것, 가상 원화 전표 파일이 차대 일치와 중복 접수를 검사하는 것이다.

- `git pull --ff-only`가 로컬 진행 기록 변경으로 중단돼 해당 파일을 임시 보관하고 다시 실행했다. `3fab83c`에서 `05fea20`으로 갱신한 뒤 로컬 기록을 재적용했다. 기존 변경과 복원한 변경의 `git patch-id --stable` 값이 일치했다.
- Chrome 계정 즐겨찾기에서 공개 디자인 사이트 27곳에 접근을 시도했다. 일부 사이트는 접근 제한, 시간 초과 또는 본문이 없는 페이지를 반환했다. 로그인 사례 14개를 비교해 폼과 심볼의 배치, 주/보조 인증 버튼, 브랜드 면의 높이를 정했다. [디자인 사례와 적용 기준](ISU_LOGIN_REFERENCES.md)
- `node output/isu-login/verify-motion.mjs`로 로컬 시연 서버의 Chrome을 확인했다. 1440x900, 390x844 라이트와 320x568 다크에서 캔버스 0개, 3D 자산 요청 0건, 가로 넘침 0px, 심볼 876바이트였다. 진입 동작이 끝난 뒤 재생 중인 애니메이션도 0개였다. Pillow로 같은 위치에서 캡처한 띠와 `isu-style` 원본 CSS 결과를 비교해 세 크기 모두 다른 픽셀이 없음을 확인했다. [데스크톱](../output/isu-login/demo-1440.png), [모바일](../output/isu-login/demo-390.png), [측정값](../output/isu-login/browser.json)
- 그룹웨어 ‘내 업무’는 기존 결재 서비스가 조회한 대기 문서 중 최근 3건을 보여준다. 교육 상신 뒤 조직 책임자가 홈에서 상세로 들어가고 차례 전인 최종 결재자의 홈에는 같은 건이 표시되지 않는 브라우저 검사를 통과했다.
- `python -X utf8 -B -m unittest discover -s tools/sap` 3개, `uvx ruff check tools/sap` 통과. `journal.py export`로 가상 일반전표를 만들고 `receive`를 두 번 실행해 ‘접수’, ‘기접수’를 확인했다. XML은 비동기 인터페이스의 시뮬레이션 표시를 포함한다. 실제 SAP 전기와 급여 마감 연계는 후속 범위다. [XML 예시](../output/isu-login/sap-test-journal.xml), [실행 방법](../README.md#sap-회계-전표-파일-시연)
- Docker 빌드에서 Debian과 Chromium 다운로드의 인증서 검증이 실패했다. 작업 전용 빌드 파일에서 서명 검증되는 Debian HTTP 저장소와 Chromium 다운로드용 사내 CA 빌드 시크릿을 적용해 빌드를 통과했다. 격리 DB에서 `pnpm test:integration` 51개, 호스트에서 `pnpm test` 41개 통과.
- 첫 전체 E2E는 68개 통과, 구매 분할 발주 1개 실패였다. 추적 파일에서 키보드로 초안 생성을 시도한 뒤 발주 POST가 발생하지 않은 것을 확인했다. 검토 제목의 포커스를 다음 프레임에서 새 요소가 붙는 시점으로 옮겼다. CI 띠와 모션 감소 검사까지 반영한 새 이미지와 새 DB에서 `pnpm e2e` 70개 전부 통과했다. `pnpm check` 통과. [브라우저 검사](../output/isu-login/e2e.log), [통합 검사](../output/isu-login/integration.log), [정적 검사](../output/isu-login/check.log), [띠 비교](../output/isu-login/band-comparison.json)
- 두 테스트 프로젝트의 이름과 전용 자원 라벨을 대조한 뒤 각각 `docker compose down --volumes --remove-orphans`를 실행했다. 테스트 컨테이너, 네트워크, 볼륨, 전용 이미지 태그가 모두 정리됐다. 별도 시연 프로젝트는 최종 이미지로 기동했고 `curl`로 [로컬 로그인](http://localhost:3188/login)에서 HTTP 200을 확인했다.

## 2026-11-28 계열사 ERP 범위, 발주 입고, 한국어/영어와 캐시

성공 기준은 ERPNext 원격 동기화, 공시 명단과 모듈 대조, AX 자체 발주 확정과 부분 입고, 언어 전환 중 편집/선택 보존, 공개 자산의 전송량 감소와 권한 데이터의 캐시 격리다.

- ERPNext의 develop에서 `git pull --ff-only`로 `42ddfad856`에서 `6fe8166f80`까지 1,115개 커밋을 반영했다. `git rev-list --left-right --count HEAD...@{u}`는 0/0이었다. 모듈 21개, DocType 537개를 집계했다. 두 회사의 3분기 보고서가 참조하는 2026-06-30 반기 상세표에서 상장 4개, 비상장 22개의 이름이 일치했다. [계열사별 사업, 출처와 모듈 적용 범위](ISU_ERP_SCOPE.md)
- 구매담당자의 권한과 승인 문서의 조직 범위를 서비스에서 다시 확인한다. 원문서 잠금 안에서 발주 확정, 부분 입고, 요청 ID 재처리, 잔량 검사를 수행한다. 입고 장부는 담당 범위의 위치, 시각, 발주와 품목 행을 보여준다. `pnpm test:integration` 52개 통과. 같은 요청의 중복, 같은 ID에 다른 내용, 다른 조직, 초과 입고, 두 담당자의 마지막 수량 경합을 검사했다. [통합 결과](../output/erp-i18n/release-integration.log)
- 로그인과 화면 설정에서 한국어/영어를 바꾼다. 첫 브라우저 검사에서 언어 선택의 레이블 연결과 품목별 배정 수량 레이블 공백을 교정했다. 영어 표 재생성 때 선택이 빠진 경우에는 원래 선택된 행 ID를 가져와 조회 블록이 도착할 때 복원했다. 메일 작성값, 표 선택과 페이지 표시, 독립 브라우저의 기본 언어를 확인했다.
- 공개 글꼴과 심볼의 브라우저 캐시는 1시간이다. 앱에 포함된 Pretendard에서 OFL을 유지한 38,700바이트 로그인 글꼴을 생성했다. `node output/erp-i18n/cache.mjs`를 격리 Chromium에서 조건별 5회 실행했다. 로그인 심볼과 글꼴 전송량 중앙값은 최초 2,059,164바이트에서 40,176바이트, 재방문은 0바이트였다. 업무 권한은 요청마다 다시 읽고 입고 장부의 실제 응답에서 `private, no-store`를 확인했다. 홈의 최근 결재 조회는 3건 표시를 위해 최대 4행을 읽는다. [최초 측정](../output/erp-i18n/before-cache.json), [변경 후 측정](../output/erp-i18n/asset-cache.json), [로컬 시연](../output/erp-i18n/demo.json)
- 최종 서비스 이미지에서 `pnpm e2e` 72개가 모두 통과했다. 앞선 두 실행에서는 과정 선택 팝업의 Tab 검사에서 포커스 이동 직후를 읽어 실패했으며 실패 스냅샷에는 팝업 안 검색란에 포커스가 도달했다. 실제 포커스가 팝업 안에 있는지 Playwright 재시도 단언으로 확인하도록 바꾸고 두 테마를 2회씩 실행해 4개 모두 통과했다. `pnpm check`, 단위 41개, 마이그레이션 검사와 runtime 빌드를 통과했다. [전체 브라우저 검사](../output/erp-i18n/release-browser.log), [키보드 반복 검사](../output/erp-i18n/keyboard-repeat.log), [정적 검사](../output/erp-i18n/release-check.log)
- 기존 시연 DB에 `migrate`를 실행하고 최종 웹/Worker를 적용했다. 구매 담당자의 영어 로그인과 입고 장부 HTTP 200을 확인했다. 일회성 Compose 프로젝트 4개의 라벨과 전용 이름을 확인한 뒤 각각 `down --volumes --remove-orphans`와 전용 이미지 태그 정리를 실행했다. 프로젝트별 잔여 컨테이너, 네트워크, 볼륨은 모두 0개다. [영어 로그인](../output/erp-i18n/demo-login-en.png), [한국어 로그인](../output/erp-i18n/demo-login-ko.png)

## 2026-11-28 감사 기록의 공통 업무 레이아웃 복구

성공 기준은 홈에서 감사 기록으로 이동해도 권한별 메뉴와 순서가 유지되고, 현재 메뉴, 설정, 홈 복귀, 모바일 표 스크롤이 동작하는 것이다.

- 기존 로컬 시연에서 Chrome으로 감사 기록을 열었을 때 1440px, 390px, 320px 모두 업무 메뉴가 사라졌다. 그룹웨어 홈의 메뉴 정의를 공유하고 감사 기록에 공통 셸, 제목, 버튼, 표 패널을 적용했다. [변경 전](../output/audit-layout/before-1440.png), [변경 후](../output/audit-layout/after-1440.png)
- 첫 정적 검사는 페이지의 서버 인증 직접 참조로 경계 검사에서 실패했다. 기존 업무 계정 조회 훅을 적용하고 최종 `pnpm check`와 runtime 빌드를 통과했다. `pnpm test` 단위 41개 통과. 최종 이미지에서 `pnpm exec playwright test tests/e2e/audit-layout.spec.ts tests/e2e/appearance.spec.ts` 4개가 통과했다. 관리자 메뉴와 홈 복귀, 조회 오류 재시도, 설정, 다른 역할의 직접 접근 거부, 모바일 가로 스크롤을 검사했다. [브라우저 검사](../output/audit-layout/final-e2e.log)
- 3188 로컬 시연에 웹 이미지를 적용했다. `node output/audit-layout/verify.mjs`로 세 너비에서 실제 감사 기록, 현재 메뉴와 본문 가로 넘침 0px를 확인했다. Compose 프로젝트 이름과 라벨을 확인한 뒤 `down --volumes --remove-orphans`로 테스트 전용 자원을 정리했다. [320px 화면](../output/audit-layout/after-320.png), [측정값](../output/audit-layout/after.json)

## 2026-11-28 업무 화면의 흰 바탕과 그룹웨어 홈 정리

성공 기준은 라이트 업무 화면의 바탕이 흰색이고 본문이 검정이며, 홈 모드 선택의 파란 밑줄이 사라지고 키보드 포커스와 좁은 화면의 탐색이 동작하는 것이다.

- 라이트 업무 토큰에 흰 배경과 검정 글자를 적용했다. 홈의 모드 버튼은 선택한 항목을 반전해 표시한다. 업무 시스템 바로가기와 교육, 결재, 소속 영역은 여백과 선으로 나눴다. [변경 전](../output/minimal-home/before-1440.png), [데스크톱](../output/minimal-home/after-1440.png), [모바일](../output/minimal-home/after-390.png)
- `pnpm check`와 Docker runtime 빌드를 통과했다. 격리된 test 프로필에서 홈, 화면 설정, 언어, 감사 기록, 상태 배지 브라우저 검사 16개가 통과했다. [검사 결과](../output/minimal-home/e2e.log)
- 시연 서버에서 `node output/minimal-home/verify.mjs after`로 1440, 1024, 768, 390, 320px를 측정했다. 다섯 너비에서 흰 배경, 검정 제목과 업무 설명, 선택 버튼 그림자 없음, 가로 넘침 0px를 확인했다. 다크 모드의 밝은 본문도 확인했다. 전용 프로젝트 라벨 확인 후 `down --volumes --remove-orphans`로 일회성 테스트 자원을 정리했다. [브라우저 측정값](../output/minimal-home/after.json)

## 2026-11-28 권한별 그룹웨어 메뉴와 작성 중 업무 전환

성공 기준은 PC에서 업무 이름을 읽고 다음 업무에 바로 진입하며 1080px 이하에서는 업무 메뉴로 같은 목적지를 여는 것, 작성 중 이동/취소/저장/세션 만료에서 원문과 권한 경계가 유지되는 것이다. [선정 명세](../.arena/final18/r5/r5-m01.a013.solution.md)

- Vibe HR 로컬 `e6dac36`의 Rust 메뉴 조회, 직원 프로필과 메뉴 시드의 ‘사원관리’, ‘나의 교육 신청’, ‘내 신청서’, ‘결재함’, ‘결재선관리’를 대조했다. 본인 조회는 AX의 현행 권한과 사원 연결로 재구성했다. HR 시스템에는 교육 신청, 관리자 계정 연결과 책임자 지정 바로가기를 제공한다. 근태 및 확정 급여명세, 결재 완료문서 수신함은 별도 원천/업무가 필요하다. [메뉴 조회 원본](../../vibe-hr/backend-rust/src/menu.rs), [메뉴 시드](../../vibe-hr/backend-spring/src/main/resources/db/migration/V3__required_reference_data.sql), [직원 메뉴](../../vibe-hr/frontend/src/components/dashboard/dashboard-sidebar.tsx)
- `pnpm exec vitest run tests/unit/navigation.test.ts`에서 구매 신청자의 상신함과 처리함 현재 위치 판정 두 건이 처음에 실패했다. 목적지, 권한, 그룹을 공통화한 뒤 두 건 모두 통과했다. [최초 검사](../output/groupware-nav/navigation-red.log), [재검사](../output/groupware-nav/navigation-green.log)
- 초기 프로덕션 검사에서 확장한 메뉴 때문에 표의 가로 스크롤바가 마지막 행의 포커스/편집기를 16px 가렸다. 실제 바의 높이를 레이아웃에 반영해 1280px와 1440px에서 마지막 셀의 8개 측정점이 모두 표 안에 있음을 재검사했다. [측정 자료](../output/groupware-nav/density-geometry.log)
- 사원 첫 셀의 미확정 입력은 이동, 언어 전환, 브라우저 이탈 전에 편집기 원문을 읽어 처리한다. PC와 모바일에서 이동 취소, 같은 셀 포커스와 입력 복원, 명시적 폐기, 언어 전환에 따른 서버 쓰기 0회를 검증했다. 교육 사유는 저장 422 뒤 유지, 성공 뒤 이동, 401 뒤 복사와 명시적 로그인으로 확인했다. [PC/모바일 6건](../output/groupware-nav/hr-live-2.log), [새로고침, 저장 재시도 2건](../output/groupware-nav/hr-edge.log)
- 입고는 발주별로 수량/위치 원문과 결과 미확인 명령의 ID/본문을 유지한다. 최종 독립 브라우저에서 원래 요청 재전송과 장부 1행, 구매 저장 충돌, 로그아웃 응답 유실 후 세션 만료 시 수정한 값만 복사하는 경로 등을 검증했다. [구매/입고/정책 5건](../output/groupware-nav/purchase-final.log)
- 3188 시연 서버에서 `node output/groupware-nav/demo-edit.mjs`로 1440px와 390px의 미전송 메일을 작성하고 ‘내 인사정보’ 이동을 취소했다. 두 경우 제목과 본문이 같았으며, 다시 선택해 명시적으로 버린 뒤에만 본인 프로필로 이동했다. 사내 직원 대상 사용성 인터뷰는 수행하지 않았다. [시연 검증](../output/groupware-nav/demo-edit.json), [PC 홈](../output/groupware-nav/after-home-1440.png), [모바일 메뉴](../output/groupware-nav/after-mobile-menu.png)
- 최종 소스의 `pnpm check`와 단위 검사 43개, 격리 PostgreSQL 통합 검사 52개 통과. 같은 앱 이미지를 사용하고 DB를 분리한 두 브라우저 검사에서 `--shard=1/2` 50개, `--shard=2/2` 48개로 전체 98개가 통과했다. QA 과정의 실패 기록은 최초/중간 결과로 보존했다. [정적 검사](../output/groupware-nav/release-check.log), [단위 검사](../output/groupware-nav/release-unit.log), [DB 통합 검사](../output/groupware-nav/release-integration.log), [브라우저 검사 A](../output/groupware-nav/release-e2e-a.log), [브라우저 검사 B](../output/groupware-nav/release-e2e-b.log)
- `ax-nav-dev-261128`, `ax-nav-win-261128`, `ax-nav-qa-261128`, `ax-nav-release-261128`, `ax-nav-release-b-261128`의 프로젝트명과 라벨 확인 후 각각 `down --volumes --remove-orphans`를 실행했다. 전용 컨테이너, 네트워크, 볼륨 잔여 0개를 확인했다. 3188번 시연 웹에서 최종 이미지를 사용한다.

## 2026-11-29 Rust/GPUI Windows 내 결재함과 실제 웹 비교

성공 기준은 독립 Windows 실행 파일로 실제 결재 목록과 상세를 열고 같은 PC, 같은 인증 세션, 같은 서버 문서로 웹과 실행 시간 및 메모리를 비교하는 것이다.

- Rust 1.100.1, GPUI 0.2.2로 Windows x64 release 빌드 성공. 빠진 SDK/CRT는 작업 폴더에 준비했고, 첫 실행의 엔트리포인트 오류는 Common Controls 6 매니페스트 적용 후 해소됐다. `cargo test --release --locked --manifest-path apps/approval-desktop/Cargo.toml -- --include-ignored` 3개, `pnpm check` 통과. 실제 로그인/목록/상세, 로그아웃 후 401, 다른 역할의 접근 거부, 구매 수량 해석을 검사했다. 전이 의존성 proc-macro-error2 2.0.1의 미래 호환성 경고가 남았다. [검사](../output/gpui-inbox/tests.log), [빌드와 사용법](../apps/approval-desktop/README.md)
- 대기 목록이 비어 기존 API로 가상 교육 신청 한 건을 작성/상신했다. org-manager가 받은 AX-00000001을 양쪽에서 클릭해 본문과 결재 이력을 확인했다. Windows 자격 증명 입력 창으로도 실제 로그인과 목록 표시를 확인했다. [GPUI 상세](../output/gpui-inbox/native-detail.png), [웹 상세](../output/gpui-inbox/web-detail.png)
- `compare.py measure --pairs 8`로 실제 창의 렌더 프레임과 프로세스 트리를 계측했다. 최초 Rust는 IPv6 루프백 연결 거부를 기다려 중앙값 2,414.6ms였다. 로컬 서버에 IPv4를 먼저 사용하는 최종 빌드에서 첫 문서 본문 표시 중앙값은 GPUI 538.4ms, Chrome 웹 1,192.9ms였다. 본문 표시 2초 후 전용 커밋 메모리는 각각 103.9MiB, 423.2MiB였다. 최종 16건, 실행 파일 SHA-256, 임시 Chrome 프로필과 벤치마크 자격 증명 제거를 확인했다. 작업용 SDK와 Rust 캐시는 output 내에 보관했다. [측정 보고서](../output/gpui-inbox/results.md), [원자료](../output/gpui-inbox/measurements.json)

## 2026-11-29 Windows 통합 그룹웨어

성공 기준은 권한별 업무를 Windows 앱에서 열고 기존 서버의 실제 업무 데이터를 조회하고 저장하는 것이다. 업무 이동과 세션 종료 시 작성 내용을 확인하고 같은 계정, 같은 첫 문서로 웹과 성능을 비교한다.

- `git pull --ff-only`에서 AX의 main이 원격 변경을 모두 포함함을 확인했다. ERPNext develop은 `6fe8166f80`에서 `7499f98092`로 fast-forward했다. Windows 앱은 웹과 중앙 업무 API 및 Worker를 공유한다. [실행과 가상 계정](../apps/approval-desktop/README.md)
- `cargo build --release --locked --bin isu-workspace`로 Windows x64 통합 앱을 만들었다. 실제 로그인 창의 CI 띠에서 지정한 파랑/초록과 전이 색상 30개를 확인했다. Rust 기본 테스트 21개 통과, 별도로 격리한 업무 왕복 6개와 SSO 검사 1개 통과. 전이 의존성 proc-macro-error2 2.0.1의 미래 호환성 경고가 있다. [빌드](../output/native-workspace/release-client.log), [일반 검사](../output/native-workspace/all-rust.log), [업무 왕복](../output/native-workspace/module-roundtrips.log), [CI 색상](../output/native-workspace/visual-check.log)
- 처음 SSO 검사에서는 로그아웃 후 서버 세션을 삭제하고도 업무 API가 500을 반환했다. 인증 라이브러리의 만료 응답을 업무 API의 401로 연결했다. Chrome에서 기기를 승인한 뒤 Rust 클라이언트에서 사번 E002를 조회했고, 로그아웃 후 재조회 401, 연결 거부와 취소를 검증했다. 비밀번호 전용 세션과 미인증 브라우저의 기기 승인도 거부됐다. [수정 전](../output/native-workspace/sso-roundtrip.log), [수정 후](../output/native-workspace/sso-verified.log), [접근 확인](../output/native-workspace/consent-access.log)
- `workspace_smoke.py`로 최종 EXE의 조직 책임자 20개, HR 관리자 9개, 교육 작성/상신 6개, 구매 담당 8개 항목을 확인했다. 교육 사유 입력란의 높이와 버튼 위치를 고친 빌드에서 새 신청을 저장하고 상신한 AX-00000014의 사유를 서버에서 다시 읽었다. 메일 미전송 제목은 업무 이동, 825px 창, 로그아웃 취소 후에도 유지됐고 세션 종료 뒤 복구 화면에 표시됐다. 앱 재실행 후 로그인, English, 다크 테마, ISU 색상, 표 밀도를 확인했다. [업무별 근거](../output/native-workspace/coverage.md), [교육 실창 검증](../output/native-workspace/qa-release/hr-admin-training/evidence.json)
- `pnpm check`, `pnpm exec drizzle-kit check`, 웹 단위 테스트 43개, 격리 DB 통합 52개, 인증/감사/업무 이동 브라우저 검사 22개 통과. 1440px와 390px에서 이동 취소 후 편집 셀의 값과 포커스가 남았다. [정적 검사](../output/native-workspace/web-check.log), [단위 검사](../output/native-workspace/web-unit.log), [DB 검사](../output/native-workspace/release-service-tests.log), [브라우저 검사](../output/native-workspace/browser-tests.log)
- `compare.py measure --workspace --pairs 8`로 로그인된 홈에서 동일한 대기 문서 AX-00000001을 열었다. 실행부터 본문 표시까지 중앙값은 Windows 통합 앱 849.6ms, 새 Chrome 프로세스 1,619.5ms였다. 상세 표시 2초 후 전용 커밋 메모리는 129.3MiB와 394.5MiB였다. [통합 앱 측정 조건과 원자료](../output/native-workspace/benchmark/results.md)
- 로컬 시연 DB에 `migrate`를 실행한 뒤 웹과 Worker를 교체했다. 3188에서 홈, 내 인사정보, 결재, 메일을 조회하고 로그아웃 후 401을 확인했다. `ax-native-suite-261129`와 `ax-native-sso-261129`의 전용 컨테이너, 네트워크, 볼륨을 확인한 뒤 각각 `down --volumes --remove-orphans`를 실행했다. 잔여 자원 0개를 확인하고 전용 이미지 태그를 정리했다. [시연 서버 검사](../output/native-workspace/demo-probe.log), [업무 환경 정리](../output/native-workspace/suite-cleanup.log), [SSO 환경 정리](../output/native-workspace/sso-cleanup.log)

## 2026-11-29 GPUI 디자인 검토

확인 기준은 결재 새로고침 전후의 현재 문서, 미저장 확인창의 Esc와 편집 복귀, 최소 창에서 주요 버튼이 보이는지다. 같은 릴리스의 라이트/다크 화면, 사원 목록과 업무 코드를 GPUI Kit 디자인 가이드와 대조했다.

- PowerShell에서 Python으로 기존 `workspace_smoke.Workspace`를 실행해 3188번 시연 서버의 조직 책임자 계정으로 결재 원문을 열었다. 상세에서 상단 '새로고침'을 누르면 목록으로 돌아갔다. '상세 다시 조회'는 다른 명령이다. [누르기 전](../output/native-workspace/gpui-review/detail-refresh-control.png), [누른 뒤](../output/native-workspace/gpui-review/refresh-left-detail.png)
- 미전송 메일 제목을 입력하고 로그아웃을 선택했다. 확인창에 Esc 키를 보내도 확인창이 유지됐고 '계속 편집'을 누른 뒤 메일로 돌아가면 제목이 보존됐다. [Esc 입력 후](../output/native-workspace/gpui-review/after-escape.png), [입력 유지](../output/native-workspace/gpui-review/retained.png)
- Windows 클라이언트 영역 720x500에서 설정의 로그아웃은 보였다. 새 메일에서는 보내기가 첫 화면 아래에 있었고 폼을 아래로 스크롤하면 보였다. [첫 화면](../output/native-workspace/gpui-review/minimum/initial-compose.png), [스크롤 후](../output/native-workspace/gpui-review/minimum/scrolled-compose.png)

## 2026-11-29 Windows 그룹웨어 업무 화면 5개 개선

성공 기준은 결재 새로고침 후 같은 접수번호와 반려 사유가 남고, 미저장 확인창에서 Esc를 누르면 편집을 계속할 수 있는 것이다. 홈의 초안/대기 결재 우선순위, 사원 선택과 상세 열기의 독립성, 720x500 창에서 스크롤 전후 메일 행동 버튼의 위치도 확인한다.

- 결재함의 새로고침은 현재 문서 ID 또는 현재 목록 페이지를 다시 조회한다. 같은 접수번호와 결재 이력, 작성 중인 반려 사유 QA-716을 확인하고 '목록으로'를 눌러 목록에 복귀했다. 교육 초안이 없고 대기가 있는 조직 책임자 홈에서 결재 목록이 먼저 보였으며, 초안과 대기가 동시에 있는 경우는 Rust 회귀 검사로 확인했다. [홈 화면](../output/native-workspace/gpui-review/release/org-manager/home-pending.png), [새로고침 후](../output/native-workspace/gpui-review/release/org-manager/refreshed-draft.png)
- 로그아웃, 창 닫기, 메일 작성 취소는 GPUI Dialog를 사용한다. Esc 세 경로에서 실제 확인창이 닫혔고 미전송 제목과 본문이 유지됐다. 로그아웃 버튼으로 포커스가 복귀해 Enter로 다시 열렸으며, 메일 확인창에서 Tab 두 번과 Enter를 누르면 안전한 '계속 편집'이 실행됐다. 명시적으로 '버리기'를 선택했을 때만 테스트 메일 입력이 사라졌다. [최종 EXE 검증](../output/native-workspace/gpui-review/release/org-manager/evidence.json)
- 사원 조회를 체크박스와 사번, 이름, 조직, 직급 열로 구성했다. HR 관리자가 E001을 선택한 뒤 E002 상세의 이메일을 확인하고 돌아오자 선택 건수 1이 유지됐다. [사원 목록](../output/native-workspace/gpui-review/release/hr-admin/checkbox-selection.png), [상세](../output/native-workspace/gpui-review/release/hr-admin/employee-detail.png)
- 최종 EXE의 720x500 클라이언트 영역에서 메일 폼을 스크롤하기 전후에 보내기와 작성 취소가 보였다. 캡처에서 같은 버튼의 세로 중심은 두 번 모두 1000 물리 픽셀이었다. [스크롤 전](../output/native-workspace/gpui-review/release/org-manager/footer-initial.png), [스크롤 후](../output/native-workspace/gpui-review/release/org-manager/footer-scrolled.png)
- Windows x64에서 `cargo build --release --locked --bin isu-workspace`, `cargo test --release --locked`, `cargo fmt -- --check`, `pnpm check`를 실행했다. Rust 기본 검사 22개 통과, 외부 픽스처가 필요한 8개는 기본 실행에서 제외됐다. 전이 패키지 proc-macro-error2 2.0.1의 미래 호환성 경고가 남는다. [빌드](../output/native-workspace/gpui-review/revised-build.log), [Rust 검사](../output/native-workspace/gpui-review/revised-tests.log), [저장소 검사](../output/native-workspace/gpui-review/revised-check.log)
- 동일한 실행 파일의 기존 조직 책임자 화면 검사를 3188번 시연 서버에서 다시 실행했다. 좁은 창에서 미전송 입력 보존, 언어/다크 모드, 세션 만료 후 입력 복구와 로그인 복귀를 포함한 19개 항목이 통과했다. [기존 업무 흐름 재검사](../output/native-workspace/gpui-review/regression/org-manager/evidence.json)

## 2026-11-29 HR 연동 Windows 그룹채팅

성공 기준은 HR 이름, 사번, 이메일로 여러 직원을 같은 방에 초대하고, 초대자가 매번 고른 이력 범위가 조회와 재접속 후에도 지켜지는 것이다. 기본 무기한 보관, 관리자만 변경 가능한 30일 정책, Worker의 실제 삭제까지 검사한다. [기능 스펙](superpowers/specs/2026-11-29-hr-chat.md), [구현 계획](superpowers/plans/2026-11-29-hr-chat.md)

- 재직 사원과 활성 업무 계정의 연결을 확인하고 사원 ID로 참여자를 식별한다. 이메일은 정확한 주소로 찾을 수 있고 검색 결과에는 이름, 사번, 조직만 표시한다. 방 참여자는 초대마다 '초대 이후만' 또는 '이전 대화도 공유'를 정한다. 같은 초대로 추가한 직원들에게만 적용하며 기존 참여자의 범위는 갱신하지 않는다.
- 메시지 전송과 초대는 방의 순번을 기준으로 직렬화한다. 요청 재시도 결과와 감사에는 메시지 본문을 복사하지 않는다. 방별 메시지 50개씩 이전/다음 조회, 안 읽은 수, 열린 채팅에서 3초 주기 갱신과 방별 미전송 입력을 구현했다. [서버 처리](../packages/server/chat/service.ts), [Windows 화면](../apps/approval-desktop/src/chat.rs)
- 30일에서 무기한으로 되돌린 직후 이미 만료된 본문이 정리 전 다시 보일 수 있어 만료 경계를 DB에 보존했다. 격리 서버의 실제 Worker로 31일 된 가상 본문이 조회에서 빠지고 약 37초 후 물리적으로 삭제된 것을 확인했다. 새 본문 1건은 남았고 보관 설정은 무기한으로 돌아왔다. [Worker 확인](../output/hr-chat/worker-retention.log), [관리자 실행 창](../output/hr-chat/release-policy/evidence.json)
- Windows 앱에서 5인 방을 만들고 HR 가상 계정으로 송수신했다. 구매 담당자는 새 메시지 1개만, 이전 대화를 공유받은 결재자는 3개 모두를 확인했다. 서로 다른 로그인으로 실제 실행 파일을 열어 각 범위를 다시 검증했다. 앱 재시작 후 원문과 최신 메시지를 조회했다. 720x500 창에도 공개 범위 두 선택지가 보였다. [그룹 대화와 재시작](../output/hr-chat/delivery/group/evidence.json), [초대 이후만](../output/hr-chat/delivery/purchase-buyer/evidence.json), [이전 대화 포함](../output/hr-chat/delivery/purchase-manager/evidence.json), [작은 창](../output/hr-chat/delivery/small/minimum-history.png)
- Windows x64 release 빌드, Rust 기본 검사 22개, pnpm check, 웹 단위 검사 43개, 격리 PostgreSQL 통합 검사 56개, Chromium E2E 99개와 Drizzle 마이그레이션 검사가 통과했다. Rust 기본 실행에서 외부 픽스처용 검사 8개는 제외됐고 proc-macro-error2 2.0.1의 미래 호환성 경고가 남는다. [Rust 빌드](../output/hr-chat/client-release.log), [Rust 검사](../output/hr-chat/rust-test.log), [정적 검사](../output/hr-chat/final-check.log), [통합 검사](../output/hr-chat/integration-final.log), [브라우저 검사](../output/hr-chat/e2e.log)
- 3188번 시연 DB에 마이그레이션을 적용하고 웹과 Worker를 갱신했다. 시연 서버에서 E007 이메일 검색, 관리자 보관 설정 조회 200(무기한), 일반 직원의 설정 조회 403을 확인했다. ax-chat-261129와 ax-chat-browser-261129의 전용 컨테이너, 네트워크, 볼륨을 확인한 뒤 각각 down --volumes --remove-orphans로 정리하고 잔여 0개를 확인했다. [시연 서버](../output/hr-chat/demo-probe.log), [그룹채팅 사용법](../apps/approval-desktop/README.md#직원-그룹채팅)

## 2026-11-29 Windows 그룹웨어 앱 내 로그인

성공 기준은 Windows 통합 앱의 로그인 화면에서 그룹웨어 아이디와 비밀번호를 입력하고, 잘못된 비밀번호로 시도한 뒤 같은 아이디로 로그인해 홈을 여는 것이다.

- 통합 앱에서 CredUI 입력창 호출을 제거하고 마스킹된 GPUI 입력 필드를 연결했다. 잘못된 비밀번호는 입력기 기록과 함께 지우고 아이디를 유지한다. 서버 세션 복원과 SSO의 기존 접속 경로는 같은 세션 검증을 사용한다.
- Windows x64에서 `cargo build --release --locked --bin isu-workspace`와 `cargo test --release --locked`를 실행했다. 기본 검사 22개 통과, 외부 픽스처 8개는 기본 실행에서 제외됐다. `pnpm check` 통과. [빌드](../output/workspace-login/build.log), [Rust 검사](../output/workspace-login/rust-tests.log), [저장소 검사](../output/workspace-login/check.log)
- `workspace_password.py`는 3188번 로컬 시연 서버에서 빈 입력 안내, 마스킹, 로그인 버튼으로 잘못된 비밀번호 제출, 아이디 유지와 Enter로 재시도, 홈 진입, 앱 재시작 후 세션 복원, 명시적 로그아웃 후 서버 401과 세션 저장소 삭제를 확인했다. 현재 Windows 사용자 저장 항목에는 아이디와 세션 쿠키 필드만 있었다. 720x500 한국어/English 화면도 확인했다. 같은 SHA-256의 EXE를 표준 실행 위치에 반영했다. [실행 검증](../output/workspace-login/verified/evidence.json), [로그인 화면](../output/workspace-login/verified/small-form.png)

## 2026-11-29 로컬 시연 관리자 로그인

성공 기준은 이 PC의 3188 시연 서버에서 요청한 아이디로 로그인해 Windows 앱의 관리 메뉴와 관리자 전용 API를 여는 것이다.

- 로컬 Compose의 seed 도구에서 Better Auth 비밀번호 해시를 생성하고 인증 계정과 HR_ADMIN 업무 계정을 한 트랜잭션으로 등록했다. 이번 시연 DB의 admin은 비밀번호 계정이 연결되지 않았던 가상사원 E003에 연결했고, 조회 범위는 ALL이다. 계정 생성은 감사 기록에 남겼다.
- 실제 Windows 앱에서 admin으로 로그인해 감사 기록과 결재선 관리 화면을 열었다. 조직 관리, 감사 조회, 채팅 보관 설정 API가 200을 반환했고 로그아웃한 세션의 재조회는 401이었다. [로그인 검증](../output/local-admin/windows/evidence.json), [관리자 API](../output/local-admin/admin-api.log)

## 2026-11-29 Windows UI 프레임워크 비교 조사

확인 기준은 공식 패키지 통계로 사용 규모를 비교하고 현재 Windows 앱과 Tauri 시험 앱에서 같은 결재 문서를 열어 사용자에게 보이는 첫 본문 시각과 전체 프로세스 메모리를 대조하는 것이다.

- crates.io 패키지 API에서 대표 패키지 8종의 최근 90일 다운로드를 조회했다. Windows 업무 앱에 적용할 때 GPUI Component와 Fluent 2의 역할, 기존 React/AG Grid 재사용 비용을 정리했다. [조사 보고서](../output/framework-review-261129/report.md), [패키지별 수치](../output/framework-review-261129/crates.json)
- Tauri 2.13.0 release 시험 앱으로 3188번 시연 서버의 웹 홈을 열었다. 현재 GPUI 앱과 같은 org-manager 세션, AX-00000001, 같은 창 크기로 예열 후 각 8회 교대 실행했다. 첫 문서 본문 표시 중앙값은 915.7ms와 1,184.0ms, 2초 뒤 프로세스 트리 전용 커밋 메모리는 129.4MiB와 220.5MiB였다. Windows Graphics Capture 프레임에서 제목과 본문 표시를 판정했고 임시 WebView2 프로필, 벤치마크 세션과 자격 증명 슬롯을 정리했다. [원자료](../output/framework-review-261129/measurements.json), [측정 코드](../output/framework-review-261129/measure.py)

## 2026-11-29 Windows 채팅 WebSocket 수신

성공 기준은 열린 방에서 유휴 이력 조회를 없애고, 새 본문을 WebSocket으로 표시하고, 단절 중 저장된 대화와 작성 중인 입력을 복구하는 것이다. 비참여자, 초대 전 이력, 보관 만료, 로그아웃한 세션의 수신 경계도 검사한다.

- 기존 HTTP 전송과 요청 ID 멱등성을 유지했다. 새 명령이 정상 커밋되면 PostgreSQL LISTEN/NOTIFY를 받는 Worker가 세션과 방 권한을 재확인하고 해당 직원의 연결에 본문을 보낸다. 지연된 DB 알림에서도 초대 순번과 보관 기한을 다시 확인한다. 게이트웨이의 20초 하트비트는 방 목록이나 메시지를 조회하지 않는다. Windows 앱은 채팅을 나가면 연결을 해제하고, 복구 시 최신 페이지를 동기화하며 이전 메시지는 페이지로 조회한다. [게이트웨이](../apps/worker/chat-gateway.ts), [Windows 수신부](../apps/approval-desktop/src/chat/live.rs)
- 실제 Windows 릴리스 창에서 45초간 유휴 목록/이력 조회 0회, 새 메시지 표시 시 추가 이력 조회 0회를 확인했다. 테스트 릴레이에서 WebSocket만 차단하고 다른 계정으로 메시지 두 건을 보냈다. 재연결 뒤 한 번의 이력 조회로 두 건을 복구하고 원래 작성 중인 본문도 유지했다. 같은 실행 파일로 5인 방, 두 초대 정책과 재시작도 다시 검사했다. [실창 검증](../output/chat-live/accepted/evidence.json), [5인 방](../output/chat-live/group-recheck/evidence.json)
- 비밀번호 쿠키와 SSO 기기 승인으로 발급한 Bearer 모두 동일 출처 게이트웨이에 연결됐다. 격리 환경의 SSO 세션에서 HTTP 전송 시작부터 Node WebSocket 수신 콜백까지 예열 후 8회 중앙값은 16.95ms였다. 화면 렌더 및 사내망 지연은 이 수치에 포함되지 않는다. 세션이 없는 연결은 401, 허용되지 않은 출처는 403, 이미 열린 연결에서 로그아웃 후 새 메시지는 전달되지 않고 4401로 닫혔다. 테스트 DB의 LISTEN 연결만 종료했을 때 게이트웨이는 1012로 구독자에게 단절을 알리고 복구 후 다시 ready를 보냈다. [SSO와 전송 시간](../output/chat-live/bearer.log), [접속 경계](../output/chat-live/handshake-check.log), [DB 구독 복구](../output/chat-live/listen-recovery.log)
- Rust release 빌드와 기본 검사 23개, pnpm check, 단위 43개, 격리 PostgreSQL 통합 56개 통과. Rust 기본 실행에서는 외부 픽스처 8개가 제외됐고 전이 의존성 proc-macro-error2 2.0.1의 미래 호환성 경고가 남았다. 브라우저 100개 중 최초 99개 통과. 기존 메일 테스트에서 429 대기 후 로그인 재시도 응답을 받기 전에 이동해 요청이 취소된 것을 추적으로 확인했다. 로그인 테스트 도우미가 재시도 응답까지 기다리도록 수정한 뒤 실패한 원래 테스트와 429 재현 검사 모두 통과했다. [Rust 검사](../output/chat-live/native-test.log), [통합 검사](../output/chat-live/integration.log), [최초 브라우저 검사](../output/chat-live/browser.log), [재검사](../output/chat-live/browser-rerun.log), [429 재현](../output/chat-live/login-retry.log)
- 3188 로컬 시연 웹/Worker와 Windows 실행 파일을 갱신했다. admin 계정의 전체 조회 범위, 무기한 보관 설정과 WebSocket ready를 확인했다. [시연 서버](../output/chat-live/demo-probe.log)
- ax-live-261129, ax-live-browser-261129의 전용 자원을 확인한 뒤 각각 down --volumes --remove-orphans를 실행했다. 컨테이너, 네트워크, 볼륨 잔여 0개를 확인하고 테스트 전용 이미지 태그를 정리했다.

## 2026-11-29 Windows 채팅 알림과 메뉴의 안 읽은 수

성공 기준은 로그인 직후부터 다른 업무 화면, 최소화한 창에서 동료 메시지를 받고 Windows 알림을 눌러 원래 창의 해당 방을 여는 것이다. 읽는 중인 대화와 내 발신에는 알림이 뜨지 않고 방별 읽음과 메뉴 합계가 일치해야 한다.

- 채팅 권한이 있는 로그인 세션에서 연결을 유지한다. 기존 읽음 경계, 보관 범위와 내 발신 제외 규칙을 같은 서버 쿼리로 계산해 WebSocket 이벤트에 방별 안 읽은 수를 포함했다. Windows 알림은 방별 최신 한 건을 유지하고 메시지 본문을 포함하지 않는다. 알림을 선택하면 현재 세션과 방 조회 권한을 거쳐 기존 창에서 해당 방을 연다.
- Windows 11 릴리스 앱에서 HR 화면 수신, 선택한 방을 최소화한 상태의 수신, Windows 알림 센터 항목 실행, 기존 창 복원과 정확한 방 본문 표시를 확인했다. 해당 방을 전면에서 읽는 동안과 내 발신에는 알림이 없었고, 같은 계정의 별도 HTTP 클라이언트에서 읽자 기존 알림도 사라졌다. 왼쪽 채팅 메뉴의 1건, 2건, 모두 읽은 상태를 실제 렌더링과 서버 합계로 확인했다. [Windows 실행 기록](../output/chat-toast/badge-verified/evidence.json), [메뉴 배지](../output/chat-toast/badge-verified/badge-counts.png)
- cargo build/test --release --locked, cargo fmt --check, pnpm check, pnpm test를 실행했다. Rust 기본 검사 23개와 웹 단위 43개가 통과했다. Rust 외부 픽스처 검사 8개는 기본 검사에서 제외됐다. 격리 PostgreSQL 통합 56개, Chromium 전체 100개가 통과했다. 최초의 대상 브라우저 검사에서 네이티브용 서버와 브라우저 사이의 출처가 달라 요청이 거절됐다. 브라우저 전용 환경에서 올바른 동일 출처로 두 채팅 시나리오와 전체 검사를 다시 실행했다. [Rust 검사](../output/chat-toast/accepted-tests.log), [통합 검사](../output/chat-toast/integration.log), [브라우저 검사](../output/chat-toast/browser-full.log)
- 3188번 시연 웹과 Worker를 갱신하고 실제 로그인으로 WebSocket ready의 HR 식별자를 확인했다. 설치 위치의 Windows 실행 파일 SHA-256이 실창 검사와 일치했다. [시연 확인](../output/chat-toast/demo.log)
- 세 격리 Compose 프로젝트에서 전용 자원을 확인하고 down --volumes --remove-orphans를 실행했다. 각각 남은 컨테이너, 네트워크, 볼륨이 0개였다. [정리 확인](../output/chat-toast/cleanup-badge.log)

## 2026-11-29 Windows 채팅방 알림 설정과 참여자 멘션

성공 기준은 방마다 내 설정을 저장하고, 작성 중 이름 또는 사번으로 그 방 참여자를 멘션하며, 최소화한 Windows 앱의 알림과 안 읽은 수를 세 설정에서 확인하는 것이다.

- 참여자 행에 알림 모드와 버전을 추가했다. 이전 데이터와 신규 참여자의 기본은 전체 알림이다. 서버는 발송 시점의 이름, 사번, 방 참여와 활성 HR 계정을 확인해 메시지에 멘션 대상 사원 ID를 저장한다. 재시도는 같은 결과를 사용하고 설정 버전 충돌은 409로 돌려준다.
- Windows 릴리스 앱에서 이름과 사번으로 후보를 찾고 Enter로 선택해 실제 저장 본문을 확인했다. 같은 계정으로 다시 로그인한 뒤 세 방의 서로 다른 설정을 조회했고, 다른 참여자의 설정은 전체 알림으로 유지됐다. [작성창](../output/chat-mentions/accepted/name-suggests-member.png)
- 창을 최소화하고 일반 메시지와 타인 멘션을 보냈을 때 전체 알림 방만 Windows 알림 기록에 나타났다. 나를 멘션하자 전체 알림 방과 멘션 전용 방에서만 알림이 왔다. 알림을 끈 방의 안 읽은 수는 2건으로 증가했고 창은 계속 최소화 상태였다. [실창과 Windows 알림 기록 검증](../output/chat-mentions/accepted/evidence.json)
- cargo build/test --release --locked, cargo fmt --check, pnpm check, pnpm test, Drizzle 마이그레이션 검사 통과. Rust 기본 검사 24개, 웹 단위 43개, 격리 PostgreSQL 통합 57개, 채팅 브라우저 회귀 검사 2개 통과. Rust 외부 픽스처 검사 8개는 기본 실행에서 제외됐다. [Rust](../output/chat-mentions/final-rust-tests.log), [통합](../output/chat-mentions/integration.log), [브라우저](../output/chat-mentions/browser.log)
- 3188 시연 DB에 0013 마이그레이션을 적용하고 웹과 Worker를 갱신했다. 로그인한 계정으로 방 목록 조회와 WebSocket ready를 확인했으며, 설치 위치의 실행 파일과 실창 검증 파일의 SHA-256이 일치했다. [시연 확인](../output/chat-mentions/demo-check.log)
- ax-mention-261129와 ax-mention-browser-261129의 전용 자원을 확인하고 down --volumes --remove-orphans를 실행했다. 각각 남은 컨테이너, 네트워크, 볼륨은 0개였다.

## 2026-12-03 Tauri/Vite 시험 포털과 Rust 입고 장부

성공 기준은 같은 계정의 사원/구매 업무를 새 Windows 앱과 웹에서 사용하고, 기존 권한/데이터를 보존하며, 입고 조회와 성능을 원래 구현과 대조하는 것이다. [단계별 변경 장부](../MIGRATION_PLAN.md), [구조](../ARCHITECTURE.md), [실행 절차](../HANDOFF.md#2026-12-03-기술-전환-시험판)

- `git ls-remote origin refs/heads/main`과 로컬 main이 `5a37941d0a44f57f7e9b384f4f223c31cd716d52`로 일치했다. `git tag baseline/gpui-20261203`으로 출발점을 로컬에 보존했다. 변경 전 `pnpm check`, 단위 43개, 격리 PostgreSQL 통합 57개, 기존 웹 Chromium 100개 통과.
- 격리 DB ax_integration에 `pg_dump -Fc`, 빈 ax_restored에 `pg_restore --exit-on-error --single-transaction`을 실행했다. `pg_dump --data-only --restrict-key axbaseline20261203 --no-owner --no-acl` 결과를 cmp로 비교했다. 데이터/시퀀스 SHA-256은 양쪽 모두 `e6a15964201e22efb0b942ce3d0aa6ce510f6e7920c3add3d796d6e4e0dc5595`다. 전체 dump의 차이는 chat_notification_mode_check에 대한 PostgreSQL의 배열 원소 캐스팅 표기 한 줄이었다. 파일 볼륨과 DB의 시점 일치 복원은 미실행.
- 같은 React 업무 UI를 Vite와 Tauri에서 사용하고 Caddy가 신규/기존 API를 분기한다. 초기 HTML에 테마/밀도가 없고 비활성 업무 계정 안내가 달라진 회귀를 수정했다. 호스트 Chrome에서 99/100 통과했고, 실패한 메일 검사는 호스트에서 Docker 내부 사서함 이름을 찾지 못했다. 메일을 포함한 격리 네트워크에서 전체 100개를 다시 통과했다. [브라우저 비교](../output/migration-261203/e2e-combined.log)
- Utoipa 명세, 생성 타입/클라이언트와 SQLx 장부를 연결했다. `pnpm api:check` 통과. 테스트 데이터 4행을 포함한 구매 담당자, 권한이 없는 HR 관리자, 미인증, 페이지 경계/오류 등 15가지 입력에서 HTTP 상태와 JSON이 같았다. 요청별 correlationId는 존재를 검사했다. 다른 조직으로 옮긴 가상 구매 담당자가 양쪽에서 0행을 받았고 외부 내부판정 URL은 404였다. 읽기 역할의 장부 id 열 SELECT는 true, 장부 INSERT와 계정 subject 열 SELECT는 false였다. [동등성 검사](../tests/integration/receipt-parity.mjs), [결과](../output/migration-261203/parity-patched.log)
- `cargo build --release --locked --manifest-path apps/desktop/Cargo.toml` 성공. 실제 Windows WebView2 창에서 org-manager의 사원 12명, 월급 열 비노출, purchase-buyer의 입고 장부 4행, 로그아웃 후 401을 확인했다. GPUI `cargo test --release --locked` 기본 24개 통과. 기본 실행이 제외한 외부 픽스처 8개도 전용 서버에서 별도 실행했다. 3197에서 결재/HR/메일/구매 등 7개, 3297에서 브라우저 OIDC 기기 승인/거부/세션 취소 1개 통과. proc-macro-error2의 미래 호환성 경고가 있다. [Tauri 실창](../output/migration-261203/native-patched.log), [GPUI 업무](../output/migration-261203/native-fixture-3197.log), [GPUI SSO](../output/migration-261203/native-fixture-3297.log)
- 사내 TLS 검사 환경에서 빌드 컨테이너의 인증서 검증이 실패했다. 공개 CA 번들을 BuildKit secret으로 전달한 뒤 원래 Dockerfile과 Rust Dockerfile에서 빌드했다. npm 운영 의존성 감사에서 치명 3건, 높음 7건을 발견해 수정 버전을 적용했다. 재검사 치명/높음 0건, 중간 2건, 낮음 1건. RustSec lockfile 경고와 실제 Linux 대상 트리 차이는 [스택](../TECH_STACK.md)에 남겼다.
- 보안 갱신 후 실제 최종 Dockerfile로 Web/Worker와 Axum 이미지를 빌드하고 신규 격리 프로젝트에서 전체 검사를 실행했다. `pnpm check`(경계 159파일), 단위 43개, PostgreSQL 통합 57개, Chromium 100개 통과. Vite 15개 화면 경로를 Caddy가 제공한다. 독립 Compose 테스트에서 입고 API 15개 응답 비교도 재통과했다. [단위](../output/migration-261203/patched-unit.log), [통합](../output/migration-261203/patched-integration.log), [브라우저](../output/migration-261203/patched-e2e.log), [생성 계약/조회 비교](../output/migration-261203/parity-final.log)
- 동일 PC에서 두 릴리스 로그인 화면을 각각 8회 교대 실행했다. Tauri 표시 p50 1,425.1ms, p95 1,781.8ms, 프로세스 트리 유휴 Private Bytes 중앙값 226.2MB로 200MB 목표를 초과했다. GPUI는 각각 514.9ms, 715.2ms, 133.4MB였다. 가상 사원 1만 명 조회와 조직별 5천 명 필터, 실제 Tauri 창에서 그리드 스크롤/조합 입력/PDF 렌더를 확인했다. 8시간 부하와 3만 명 근태 S1 검사는 미실행. [측정 원자료와 한계](../BENCHMARK.md)
- 변경 파일의 Gitleaks redacted 검사 결과 0건. 일회성 Compose 검사 프로젝트 A/B/C/D/E와 스캔용 프로젝트를 정리했다. 해당 프로젝트의 컨테이너/네트워크/볼륨 잔여 0개를 확인하고 작업 전용 이미지 태그 7개를 제거했다. 사용자 확인용 `ax-platform-pilot`은 독립 local DB로 기동했다. 기존 3188, 신규 3190의 readiness가 각각 ready이고, 신규 시드에서 Windows 사원 조회와 빈 입고 장부/로그아웃을 다시 확인했다. [기동](../output/migration-261203/pilot-launch.log), [실창](../output/migration-261203/pilot-smoke.log), [Gitleaks](../output/migration-261203/gitleaks-final.log)

## 2026-12-03 웹 우선 클라이언트 전환

성공 기준은 같은 로그인/업무/채팅 화면을 웹, Tauri, 모바일 PWA에서 열고, 오프라인에서 개인정보 캐시가 생기지 않으며 Windows용 설치 산출물과 실행 경로를 제공하는 것이다. GPUI 비교는 개발/배포 조건에서 제외한다.
- React/Vite 포털에 채팅을 추가해 16개 경로를 웹, Tauri, 모바일에서 공유한다. `pnpm start`로 이전 3190 시연의 DB/파일 볼륨을 이어 쓰고 포털, API, Worker를 갱신했다. 초기 기동 때 기존 Caddy 컨테이너에 예전 경로 설정이 남아 /chat이 404인 문제를 확인했다. 시작 시 Caddyfile 해시를 Compose 라벨로 전달해 설정 변경을 적용하고 /chat 200과 readiness ready를 확인했다.
- Windows 전용 GPUI 소스와 비교 스크립트를 개발 트리에서 제거했다. Tauri x64 사용자 설치 프로그램을 빌드 후 이 PC에 설치했다. 실제 설치본에서 두 번째 실행이 기존 창을 선택하고, 비밀번호 로그인, 사원 12명 조회, 채팅, 로그아웃 후 401을 확인했다. [설치](../output/web-first/installed.log), [실행](../output/web-first/installed-smoke.log)
- Tauri 실창의 기기 코드를 별도 Chrome에서 SSO 승인했다. WebView2가 받은 응답에는 승인 여부와 HttpOnly 쿠키만 있었고, 기기 세션은 다른 기기의 승인자가 될 수 없었다. WinRT 알림 이력에서 제목/발신자와 본문 비노출을 확인했다. 실제 알림에 기록된 인자로 Windows 활성화 콜백을 호출해 최소화 창 복원, 대상 방 열기와 답장을 검증했다. [Windows 검사](../output/web-first/fixture-windows.log)
- 모바일 터치 뷰포트에서 로그인/결재/채팅, 연결 단절, 오프라인 안내와 재접속을 검증했다. Cache Storage에는 공개 안내 파일 1개만 남고 업무 API는 오프라인에서 실패했다. 독립 데스크톱 Chrome 프로필에 PWA를 실제 설치하고 별도 창에서 standalone 표시를 확인한 뒤 테스트 설치를 제거했다. 임시 CA와 별도의 포털/IdP DNS 이름을 사용해 사설 HTTPS 포털과 SSO도 확인했다. 연결된 Android 실기기는 없었고 iOS 실기기 검사는 미실행이다. [PWA](../output/web-first/pwa-install.log), [TLS](../output/web-first/https-check.log), [모바일 SSO](../output/web-first/https-mobile.log)
- 두 계정이 웹과 모바일 화면에서 방 생성, 참여자 멘션, 읽음, 방별 알림 설정, 단절 중 발송과 재접속을 수행했다. 누락 메시지와 작성 중 답장이 복구됐다. 개발 중 번들 변경이 회귀 검사에 섞이지 않도록 검사 실행마다 정적 번들을 별도 경로에 생성한다. [채팅 검사](../output/web-first/chat-reconnect.log)
- 초기 브라우저 101개 통과 후 재검사에서 ‘계속 편집’ 후 포커스 복원이 늦는 1건을 발견했다. 재개할 행/열에서 실제 편집기가 렌더된 뒤 포커스를 복원하도록 수정했다. 데스크톱/모바일 너비에서 4회씩 8개 반복 통과. `pnpm check` 경계 166개 파일, 단위 43개 통과. [포커스](../output/web-first/focus-regression.log), [정적 검사](../output/web-first/final-check.log), [단위](../output/web-first/final-unit.log)
- 수정 후 `pnpm test:platforms` 전체를 다시 실행했다. Web 단계 PostgreSQL 통합 57개, Chromium 101개 통과 후 Devices 단계에서 별도 서버를 기동했다. 실제 Tauri 기기 SSO/알림 활성화, 모바일 터치 화면과 오프라인/재접속, 데스크톱 Chrome PWA 실제 설치/독립 창 실행을 통과했다. 검사 빌드에서는 단일 인스턴스 플러그인을 사용하지 않아 Cargo가 경고하며, 사용자 설치본의 단일 인스턴스 동작은 별도로 통과했다. [통합 실행 기록](../output/web-first/final-platforms.log)
- HTTPS/기기/회귀 전용 Compose 프로젝트와 자동 검사에서 만든 프로젝트의 라벨을 확인하고 컨테이너, 네트워크, 전용 볼륨과 미사용 전용 이미지 태그를 정리했다. 가상 TLS 인증서의 개인키는 폐기했다. 사용자가 열어볼 기본 3190 포털과 기존 업무 데이터 볼륨은 보존했다. Windows 설치본은 현재 사용자 시작 메뉴의 AX Workspace이고 코드 서명 전이다. [개발 및 설치 절차](../HANDOFF.md), [산출물](../output/web-first/release/AX-Workspace-Setup.exe)

## 2026-12-03 사원 검색, 상세와 개별 수정

성공 기준은 웹의 검색 결과에서 행을 선택해 권한에 맞는 상세를 열고, 일괄편집 전환 없이 수정/저장한 후 목록과 상세에 같은 값이 표시되는 것이다. Windows 실창과 모바일 PWA에서 같은 업무를 확인하고 원격 main에 반영한다.

- 검색 입력과 적용된 조건을 구분하고 조회/초기화를 같은 영역에 배치했다. 사원관리 조회형에서는 행을 눌러 한 사람을 선택하고 체크박스로 다중 선택한다. 상세 수정은 권한에 맞는 필드만 전송하며 기존 배치 Service의 요청 ID와 rowVersion을 사용한다. 저장 후 표, 선택 상세와 검색 조건을 확인했다.
- 두 번째 쓰기로 실제 버전 충돌을 일으켜 입력 보존과 최신 값 재조회를 확인했다. 서버 커밋 뒤 HTTP 응답을 한 번 끊고 재저장해 요청 ID가 같고 rowVersion이 한 번만 증가하는지 확인했다. [웹 시나리오](../tests/e2e/employee-detail-edit.spec.ts)
- Windows Tauri 실창과 설치된 Chrome PWA 독립 창에서 가상 사원을 검색/선택하고 이름을 바꿨다. 새로고침 후 다시 조회해 저장값을 확인하고 원래 이름을 복구했다. PWA는 390px 폭과 터치 이벤트로 실행했다. 실제 휴대폰 검사는 미실행이다. [공통 시나리오](../tests/clients/employee-flow.ts), [Windows 실행](../output/employee-flow/windows-final.log), [PWA 실행](../output/employee-flow/pwa-final.log)
- 초기 회귀에서 일괄편집 버튼의 브랜드 색 구분이 사라진 문제와 채팅 검사의 로그인 429 응답을 확인했다. 버튼에 테마 선택 색상을 사용하고 채팅 검사가 기존 로그인 재시도 도우미를 사용하도록 수정했다. 테마/배치 검사와 채팅 재검사 통과. `pnpm check` 경계 168개 파일, 단위 43개 통과. [웹](../output/employee-flow/web-final.log), [정적 검사](../output/employee-flow/check-final.log)
- 로그인 키보드 검사에서도 격리 서버가 반환한 429와 X-Retry-After를 추적으로 확인했다. Enter 제출과 Tab 순서 검증을 유지하고 클릭 제출과 같은 재시도 도우미를 사용하도록 수정했다.
- 최종 `pnpm test:platforms -Stage Web`은 PostgreSQL 통합 57개와 브라우저 104개가 모두 통과했다. 기기/웹 검사용 Compose 전용 자원을 정리했고 로컬 3190 포털의 빌드와 readiness를 확인했다. 푸시 대상 변경 파일 Gitleaks 검사 결과는 0건이다. [전체 회귀](../output/employee-flow/accepted.log), [웹 상세](../output/employee-flow/web-detail.png), [모바일 수정](../output/employee-flow/mobile-edit.png)

## 2026-12-03 사원 원장과 공통 데이터 그리드 재설계

성공 기준은 조회 표에서 이름과 상태를 빨리 찾고, 일괄편집에서는 입력 셀과 범위 선택/오류를 구별하며, 사원 상세 열기와 저장, 키보드 이동 및 모바일 가로 스크롤이 동작하는 것이다.

- Vibe HR 사원 원장의 식별 열과 업무 도구 배치를 확인하고, AX 공통 DataGrid 테마와 사원 목록을 수정했다. 넓은 조회 표에서 이름이 고정되고 좁은 표에서는 해제되는지, 16자리 정수부와 소수부를 가진 월급이 정확히 표시되는지, 수정 가능한 열에만 편집 표시가 있는지 [브라우저 검사](../tests/e2e/grid-register.spec.ts)로 확인했다.
- Hallmark sloplint의 render/before 및 render/kept를 로컬 org-manager 세션으로 실행해 375, 1280, 1440, 1920px 화면을 확인했다. 네비게이션 링크 12개와 핸들러 14개가 유지됐다. 도구는 별개 스크롤 영역의 고정 메뉴/머리글, 가상 행/푸터, 재생성된 행 체크박스 DOM ID를 FAIL 3건으로 기록했다. 1440px에서 메뉴 오른쪽 경계 216px, 표 왼쪽 251.5px, 스크롤 영역 하단 812.5px, 푸터 시작 828.5px를 측정했다. 체크박스 12개, 검색 필드 4개와 페이지 입력 1개가 있었고 마지막 사원 선택과 상세 표시가 동작했다. [전후 비교](../output/grid-redesign/.hallmark/compare.html), [원 판정](../output/grid-redesign/accepted-sweep.json), [실측](../output/grid-redesign/geometry.json)
- `pnpm check` 경계 169파일, 단위 43개 통과. 마지막 그리드 초기화 조정 후 코발트/ISU 사원 배치와 고정 이름/긴 금액 대상 검사 3개도 재통과했다. [정적 검사](../output/grid-redesign/check-final.log), [단위](../output/grid-redesign/unit-final.log), [대상 검사](../output/grid-redesign/last-tests.log)
- `pnpm test:platforms`에서 격리 PostgreSQL 통합 57개, Chromium 105개를 통과한 후 실제 Tauri 창과 설치된 Chrome PWA의 390px 터치 화면에서 검색, 상세 수정, 저장, 재조회를 확인했다. 기기 검사는 Windows 호스트에서 수행했다. 전용 Compose 자원을 정리하고 로컬 3190 포털 readiness가 ready임을 확인했다. [전체 결과](../output/grid-redesign/verified.log), [다크 촘촘한 표](../output/grid-redesign/dark-compact.png), [모바일 선택](../output/grid-redesign/mobile-selected.png)

## 2026-12-07 로컬 관리자와 로그인 화면

성공 기준은 3190 로컬 포털에서 별도 관리자 계정으로 로그인해 관리자 API에 접근하고, SSMS의 두 줄 문구와 전체 화면을 감싸는 CI 띠를 PC와 휴대폰 크기에서 확인하는 것이다.

- 3190의 로컬 DB에 관리자 계정 `admin`을 추가했다. `node output/login-frame/verify.mjs`에서 폼 로그인 200, 전체 행 범위, 감사 조회 권한, 관리자 API 응답 200, 로그아웃 후 세션 조회 401을 확인했다. 이 계정은 현재 로컬 DB에만 있다.
- `pnpm build`, `pnpm check`를 통과했다. Playwright의 `login-layout.spec.ts`, `login-scene.spec.ts` 8개 검사로 키보드 제출, 가로 넘침, 전체 폭 CI 띠와 슬로건을 확인했다. [PC 화면](../output/login-frame/desktop.png), [모바일 크기 화면](../output/login-frame/mobile.png), [검사 결과](../output/login-frame/login-test.log)
- Windows에서 `cargo build --release --locked --features client-test --manifest-path apps/desktop/Cargo.toml`로 별도 창을 빌드하고 `node output/login-frame/windows.mjs`로 같은 3190 포털의 두 줄 슬로건, 관리자 로그인과 전용 API 접근, 로그아웃을 확인했다. [Windows 화면](../output/login-frame/windows.png)

### 로그인 오류 표시 개선

성공 기준은 잘못된 계정 정보를 제출하면 비밀번호 입력과 로그인 버튼 사이에 세로 띠 없는 오류 문장이 한 번 표시되고, 아이디나 비밀번호를 수정하면 그 안내가 사라지는 것이다.

- `pnpm build`, `pnpm check`를 통과했다. Playwright의 로그인 레이아웃, 잘못된 비밀번호 검사 6개를 통과했다. 입력칸 두 곳의 접근성 설명, 입력 변경 후 오류 해제, 키보드 제출을 확인했다. [검사 결과](../output/login-frame/inline-tests.log)
- 로컬 포털의 Chromium 1152px, 390px 화면에서 실제 로그인 실패 후 오류 문장의 위치와 왼쪽 테두리 너비 0px를 확인했다. [PC](../output/login-frame/inline-1152.png), [모바일](../output/login-frame/inline-390.png)

## 2026-12-07 CI 색상과 탐색 설정

성공 기준은 메뉴 아래에 항목이 남은 경우에만 끝부분을 흐리게 하고, 네 CI 색상과 두 언어를 바로 선택할 수 있으며, 새 브라우저에서 표가 촘촘하게 열리는 것이다.

- SSMS 로컬 원본의 [네 CI 견본](../../ssms-gitlab/ssms/apps/web/components/layout/ThemeColorPicker.tsx)과 [메뉴 아래쪽 페이드](../../ssms-gitlab/ssms/apps/web/app/globals.css)를 공통 셸에 적용했다. Vibe HR 로컬 HEAD는 `git -C ../vibe-hr rev-parse --short HEAD`에서 `e6dac36`이었다. AX의 메뉴와 API에는 사원, 조직, 교육 신청/결재가 있고, Vibe HR의 근태 마감, 급여 계산/명세, 인사발령, 평가/복리후생 화면에 해당하는 업무 경로는 없었다.
- `pnpm build`, `pnpm check`가 통과했다. Playwright로 화면 설정, 표 밀도, 언어, 메뉴 검사 12개를 통과했고 마지막 스타일 조정 후 설정, 언어, 메뉴, 일반/표 스크롤바 검사 10개를 통과했다. 1440x900 사원표에서 온전히 보이는 행은 보통 7개, 촘촘하게 13개였다. [처음 검사](../output/login-frame/ci-tests.log), [최종 검사](../output/login-frame/ci-final.log)
- `node output/login-frame/ci-preview.mjs`로 브라우저 원색 네 값, 메뉴 스크롤바 폭 0px, 기존 쿠키와 새 쿠키의 첫 HTML/React 상태 일치를 확인했다. `node output/login-frame/ci-windows.mjs`로 실제 Tauri 테스트 창의 기본 표 밀도, 골드와 영문 전환을 확인했다. [화면 설정](../output/login-frame/ci-choices.png), [메뉴](../output/login-frame/ci-menu.png)

## 2026-12-07 CI 원본 슬로건과 PC 배경 시안

성공 기준은 CI 매뉴얼 기본 좌우 조합의 자형, 두 줄 색상과 비례를 로그인에 보존하고 같은 화면으로 서로 다른 배경 다섯 가지를 비교할 수 있는 것이다.

- [공식 CI 매뉴얼 BS 08](https://www.isusystem.com/files/ISU_CI.pdf#page=9)의 좌우 기본 조합을 [로그인용 SVG](../apps/web/public/images/isu-signature.svg)로 추출했다. PyMuPDF로 매뉴얼 도형과 SVG를 같은 좌표계에서 비교해 채움 윤곽 36개의 경계와 베지어 좌표가 0.002pt 이내로 일치하는지 확인했다. 치수 보조선은 사용하지 않았다.
- 정적 이미지가 로컬 포털에서 200으로 응답하는지 확인했다. 최종 경로로 다시 빌드한 뒤 Playwright 로그인 검사 8개가 통과했다. 모바일 320px/390px, 키보드 제출, 두 줄 색상을 포함한다. [검사 로그](../output/login-ci-concepts/login-tests.log)
- 생성 이미지 5개를 같은 1440x900 로그인 화면에서 미리 보고 비교하도록 구성했다. 실제 포털에는 CI 조합만 반영했다. [비교 페이지](../output/login-ci-concepts/index.html), [비교 이미지](../output/login-ci-concepts/comparison.png)

## 2026-12-07 그룹웨어 첫 화면과 상단 탐색

성공 기준은 권한 있는 사용자가 홈에서 받은 메일을 읽을 수 있고, 상단 메뉴를 호버/고정/해제하고 키보드로 사용할 수 있으며, 브랜드 변경이 주요 행동과 업무 선택 상태에 함께 반영되는 것이다. 계열사 사업과 연결된 로그인 시안 10개와 공개된 제품 화면 10개를 각각 확인한다.

- 그룹웨어 홈의 두 모드에 메일 권한으로 조회하는 받은편지함을 추가했다. 받은 편지 최대 5건의 발신자, 제목과 시각을 표시한다. 메시지를 열 때 기존 메일 API를 호출하고, 메일 쓰기는 실제 작성 화면으로 연결한다. 3190의 로컬 관리자 전용 테스트 메일함을 추가하고 기존 GreenMail 인스턴스를 유지한 상태에서 등록했다. 관리자 계정으로 받은편지함 조회 200과 빈 편지함을 확인했다.
- 화면 설정에서 브라우저의 왼쪽/상단 메뉴를 선택한다. 상단 그룹 호버, 클릭 고정/해제, 아래 방향키, Escape와 좁은 화면 메뉴를 확인했다. 주요 버튼, 링크, 현재 메뉴, 선택 탭, 표 머리글을 브랜드 색과 연결했다. 3190에서 메일 쓰기 버튼의 실제 배경색이 네 CI 색과 일치했다. [상단 메뉴](../output/groupware-studies/top-menu.png), [색상 비교](../output/groupware-studies/brand.html)
- 포털과 API 이미지를 빌드했다. `pnpm check`, `pnpm test` 단위 43개와 최종 Playwright 대상 검사 7개를 통과했다. 홈의 메시지 본문/작성 전환은 가상 메일 응답으로 검사했다. `node output/groupware-studies/windows.mjs`로 Tauri 테스트 창에서 관리자 빈 편지함, 골드 테마, 상단 메뉴 고정/해제를 확인했다. [웹 검사](../output/groupware-studies/final-tests.log), [실제 로컬 계정](../output/groupware-studies/pilot.log), [Windows 화면](../output/groupware-studies/windows-home.png)
- [그룹 사업 소개](https://www.isu.co.kr/kor/business/isu.jsp)와 계열사별 자료를 대조해 사업 소재로 배경 10개를 생성하고 각각 로그인에 합성했다. `node output/groupware-studies/render.mjs`로 PC 시안 10개를 확인했다. 공개 제품 화면은 별도 비교 페이지에서 10개 원본 이미지가 로드되는 것을 확인했다. [계열사 시안과 사업 근거](../output/groupware-studies/backgrounds.html), [플랫폼 화면과 원출처](../output/groupware-studies/references.html)

## 2026-12-07 여섯 계열사 로그인과 메일/내 업무 홈 적용

성공 기준은 승인한 여섯 계열사 이미지와 품목을 순서대로 표시하고, PC 홈에서 받은편지함과 권한별 결재/초안을 나란히 보며, 모바일에서는 두 영역을 전환하는 것이다. 로컬 웹, Windows Tauri, 설치형 PWA에서 로그인과 홈을 확인하고 캡처한다.

- 승인 정물 이미지를 140,308바이트 WebP로 배포하고 공식 CI와 6개 사업의 한글/영문 설명을 연결했다. 그룹웨어 홈은 받은편지함 왼쪽, 권한별 결재와 교육 초안 오른쪽으로 배치했다. 모바일 메일/내 업무 전환은 열린 메일의 상태를 보존하며, 별도로 저장되는 바로가기 목록 설정에는 전체/주요 바로가기라는 이름을 사용한다.
- `pnpm build`, `pnpm check`, `pnpm test` 단위 43개를 통과했다. 3190에서 Playwright 로그인/홈 검사 10개가 통과했다. 가상 메일/결재/초안 응답을 사용한 검사에서는 모바일 전환, 상세 링크와 메일 본문 보존을 확인했다. [검사 결과](../output/six-live/e2e.log)
- `node output/six-live/web.mjs`, `windows.mjs`, `pwa.mjs`로 각각 별도 프로필에서 실제 로컬 로그인, 승인 이미지 로딩과 순서, 메일 API 응답, 빈 받은편지함과 작성 화면 진입을 확인했다. 실제 캡처 계정은 로컬 hr-admin으로 받은 메일은 0건이었다. Windows는 Tauri 테스트 창, PWA는 설치 후 실행한 Windows Chrome 독립 앱 창에서 390x844 터치를 에뮬레이션했다. [환경별 검증 화면 7장](../output/six-live/screens.html)

## 2026-12-07 로그인 품목 설명과 로컬 관리자 데이터

성공 기준은 로그인 사진 아래에 대표 품목만 보이고, 3190의 admin으로 웹, Windows 앱, 설치형 PWA에 로그인했을 때 실제 테스트 메일, 결재 대기와 신청 초안을 조회하는 것이다.

- 로그인 사진의 캡션에서 회사명을 빼고 품목 여섯 개를 한국어와 영어로 표시한다. 그림 속 소재 전체와 공식 CI는 유지했다.
- 로컬 관리자 전용 받은편지함에 테스트 메일 5건을 배달하고 업무 API로 교육 신청 초안 3건을 저장했다. 결재 테스트용으로 별도 신청자 문서 3건에 관리자 담당 단계를 연결한 접수 스냅샷과 감사 기록을 한 트랜잭션으로 만들었다. 기존 결재 정책은 변경하지 않았다.
- `node output/admin-populated/web.mjs`, `windows.mjs`, `pwa.mjs`에서 admin 실제 로그인, 캡션, 받은 메일 5건, 대기 결재 상세 3건과 신청 초안 3건을 확인했다. 각 환경에서 메일 작성 화면을 열었고 설치형 PWA에서 메일/내 업무를 전환했다. [웹, Windows 앱, 설치형 PWA 화면](screenshots/admin-home/README.md)
- `pnpm build`, `pnpm check`, `pnpm test`의 단위 검사 43개, 3190 포털의 로그인/홈 브라우저 검사 10개가 통과했다.
- 고유 Compose 프로젝트에서 통합 검사 57개가 통과했다. 전체 브라우저 검사 108개 중 107개가 첫 실행에서 통과했다. 모바일 메일 탭에서 결재 링크를 바로 찾던 테스트를 실제 화면 순서에 맞춰 수정하고, 별도의 새 프로젝트에서 교육 상신과 결재 검사 2개를 재실행해 모두 통과했다. 두 검사의 전용 컨테이너, 네트워크, 볼륨과 이미지를 정리했다.

## 로그인 사진 아래 품목 설명 줄 제거

성공 기준은 PC와 모바일에서 사진 아래 설명과 배경 여백이 사라지고 정물 이미지와 로그인 폼이 정상 표시되는 것이다.
- `pnpm build`, `pnpm check`와 로컬 로그인 브라우저 검사 8개가 통과했다. 1440px, 390px, 320px에서 사진과 컨테이너 높이가 같고 표시 텍스트가 비어 있는지 확인했다. [수정된 로그인 화면](screenshots/admin-home/web-login.png)

## 상단 메뉴 호버와 현재 위치 표시

성공 기준은 상단 그룹, 현재 페이지 링크에 포인터를 올려도 배경색이나 색 띠가 생기지 않고 드롭다운 고정과 키보드 탐색이 동작하는 것이다.
- `pnpm build`와 상단 메뉴 Playwright 검사가 통과했다. 3190 디자인 시스템 화면의 현재 링크에 마우스를 올려 왼쪽 테두리 0px, 투명 배경을 확인했다. [호버 화면](../output/admin-populated/top-menu-hover.png)

## 2026-12-07 출퇴근 타각과 소속 근태

성공 기준은 연결된 사원이 서버 시각으로 출근, 휴게, 복귀, 퇴근을 기록하고 한국 날짜별 타각 누적시간을 확인하며 관리자만 자기 조직의 사원 기록을 읽는 것이다. 재시도/동시 요청, 자정 경계, 권한, 실제 웹/Windows/PWA를 확인한다.

- 로컬 포털에서 사원 연결과 업무 역할을 재확인한 뒤 DB 시각으로 타각하도록 API와 마이그레이션을 적용했다. 개인 및 관리자 조회는 KST 날짜별 원장과 이전 날짜의 마지막 상태로 계산한다. 소속 관리자는 전체 데이터 범위의 HR 관리자라도 자신의 소속 사원과 해당 조직에서 기록한 이벤트만 조회한다.
- `pnpm build`, `pnpm check`, `pnpm test` 단위 46개가 통과했다. 격리 PostgreSQL 통합 59개에서 동시 요청, 동일 키 재전송, 잘못된 순서, 사원 위조 입력 거절, 감사, 자정 이전 기록 이월과 타 조직 격리를 확인했다. [근로시간제와 시간 단위 휴가의 정산 설계](attendance/WORK_TIME.md)
- `node output/attendance/web-in.mjs`, `web.mjs`, `windows.mjs`, `pwa.mjs`로 3190의 실제 가상 사원 E007과 조직 관리자를 검증했다. 환경별 재로그인 후 개인과 관리자 응답의 타각 ID가 일치했고, 일반 직원의 소속 조회는 403이었다. Windows는 전용 WebView2 프로필, PWA는 독립 설치 창에서 390x844 터치 환경을 사용했다. [검증 화면 6장](screenshots/attendance/README.md)
- 전체 브라우저 검사 109개 중 108개가 통과했고 신규 검사 1개에서 로그아웃과 다음 로그인 페이지 이동이 겹쳤다. 테스트에서 로그아웃/로그인 완료 URL을 기다리도록 수정한 뒤 새 격리 환경에서 근태/프로필/그룹웨어 브라우저 검사 6개가 모두 통과했다. 테스트 전용 Compose 자원은 정리했다. 최종 배포본을 다시 조회해 직원과 관리자 모두 E007의 타각 12건, 누적 2분을 확인했다.

## 기본 주간근무 배정과 근태 마감

성공 기준은 관리자가 소속 사원에게 주간근무를 배정하고, 사원은 누락 타각을 신청하며, 승인 후 예정/실제 비교와 주간 집계에 반영되고 완료 월을 고정하는 것이다. 권한, 자기 승인, 중복 요청, 미해결 누락, 마감 후 쓰기를 검사하고 웹/Windows/PWA로 실제 흐름을 확인한다.
- 기본 주간근무 배정, 날짜별 예정/실제 시작과 종료 편차, 주간 합계를 내 인사정보에 연결했다. 정정 신청/승인/반려는 소속 권한을 재검사하며 승인한 누락 타각은 원장에 별도로 추가한다. 마감은 직원별 종료 월을 조회 버전과 대조한 후 일별 스냅샷, 처리자와 시각을 저장한다.
- `pnpm build`, `pnpm check`, `pnpm test` 단위 검사 49개를 통과했다. 격리 Compose에서 전체 브라우저 검사 110개가 통과했다. 미종료 구간을 제외하는 집계 보완 후 새 격리 프로젝트에서 통합 61개와 근태/프로필 브라우저 검사 4개를 재검증했다. 전용 테스트 자원을 정리했다.
- 실제 3190 포털에서 `node output/daywork/web.mjs`, `windows.mjs`, `pwa.mjs`로 E007의 월~금 근무표를 배정하고, 과거 테스트 타각의 누락 퇴근을 직원이 신청하고 관리자가 승인했다. 최초 8월 검증에서는 열린 구간이 주말까지 합산되는 표시를 발견해 수정했다. 최종 웹(7월), Windows(9월), PWA(10월) 모두 승인 전 35시간/미확정 1일에서 승인 후 40시간/미확정 0일로 바뀌었고, 월 마감 및 마감월 변경 거절 409를 확인했다. PWA는 Windows Chrome 독립 창에서 390x844 터치로 검사했다. [단계별 실제 화면 18장](screenshots/day-work/README.md)

## 목록과 상세 패널의 창 맞춤 배치

성공 기준은 창 크기, 메뉴 배치, 선택 상태가 바뀌어도 페이지에 불필요한 스크롤이 생기지 않고 같은 줄의 표/상세 패널 상단과 하단이 맞으며, 표 행과 상세의 마지막 작업까지 접근할 수 있는 것이다.
- 1152x736 Windows Tauri 테스트 창의 사원관리에서 수정 전 페이지 높이 921px, 목록 444px, 상세 601px가 재현됐다(같은 크기의 Chromium 사전 측정). 수정 후 Tauri에서 페이지 736px, 두 패널 416px, 페이징 하단 715px를 측정했다. 1440x900 웹에서는 두 패널이 614.5px로 일치했다. [Windows 화면](../output/fit-grid/windows.png), [웹 화면](../output/fit-grid/web.png)
- `node output/fit-grid/layouts.mjs`로 사원관리, 내 신청함, 결재함, 감사 기록, 디자인 시스템 그리드 4개 예시를 1440x900, 1152x736, 390x844로 바꿔 페이지 크기가 창과 같은지 확인했다. `pnpm build`, `pnpm check`와 Playwright 대상 검사 8개가 통과했다. [측정값](../output/fit-grid/layouts.log), [검사 결과](../output/fit-grid/tests.log)

## 파란 주요 버튼 글자색

성공 기준은 이수 블루에서 조회 버튼의 기본/호버 글자가 흰색이고 라이트/다크 모드 모두 글자 대비가 4.5:1 이상인 것이다.
- `pnpm build`와 `node output/fit-grid/check-blue.mjs`를 실행했다. 실제 조회 버튼의 글자는 네 상태 모두 흰색이며 라이트 기본 5.27:1, 다크 기본 4.73:1, 호버 6.18:1을 측정했다.

## 근태, 그리드 및 브랜드 버튼 푸시 전 검증

성공 기준은 현재 소스의 정적 검사, 단위/통합 및 브라우저 검사, Windows/PWA 확인을 마치고 관련 변경을 원격 main과 대조하는 것이다.
- `pnpm check`와 `pnpm test` 단위 49개가 통과했다. 실제 포털에서 블루/그린/골드/블랙 조회 버튼의 라이트/다크, 기본/호버 대비를 다시 확인했다. 실제 Windows 앱과 웹에서 목록/상세 패널의 높이와 페이지 너비/높이를 측정했다. [창 크기와 버튼 색상 캡처](screenshots/grid-fit/README.md)
- `pnpm test:platforms`의 첫 웹 단계에서 통합 61개가 통과했고 브라우저 111개 중 110개가 통과했다. 상단 메뉴에서 4개 그리드를 열 때 헤더가 첫 행의 클릭을 가리는 문제를 수정했다. 재검사 중 근무표 저장 성공과 조회 중 알림이 함께 떠도 배정 성공을 정확하게 검증하도록 테스트를 조정했다. 최종 격리 환경에서 통합 61개와 관련 브라우저 18개 전부 통과했다.
- `scripts/test-clients.ps1 -Stage Devices`로 별도 환경에서 Windows WebView2 로그인/알림과 사원 수정, PWA 설치/독립 창, 모바일 편집과 오프라인 복구를 확인했다. 테스트 전용 컨테이너, 네트워크, 볼륨 및 미참조 전용 이미지를 정리했다.

## 2026-12-09 HR 기준관리와 ERP/MES 확장

성공 기준은 Vibe HR, 타 HR 공식 사례와 갱신한 ERPNext 기준을 대조해 모듈별 부족한 업무를 기록하고, 인사 기준/발령, 복리후생 신청, 급여명세, 회계 전표, 재고와 생산, 판매를 실제 API와 화면에서 검증하는 것이다. 도메인 간 재고/전표 반영과 권한 거절도 별도로 확인한다.

- ERPNext 참조 저장소의 develop을 `60bf98aec5`까지 갱신했다. Vibe HR, Frappe HR, SAP, Oracle과 대조한 업무별 구현 범위와 남은 항목을 [HR, ERP 대조표](HR_ERP_COVERAGE.md)에 기록했다.
- 3190 로컬 포털에 마이그레이션 0016부터 0020까지 적용하고 `pnpm seed:business`로 업무별 가상 계정과 원화 계정과목을 추가했다. 로컬 가상 계정 admin에 전체 업무 확인용 PLATFORM_ADMIN을 부여하고 감사 기록을 남겼다.
- `node output/hr-erp/sample.mjs`로 완제품 10개 생산, 4개 납품, 300,000원 청구와 잔량 6개를 확인했다. E007의 10월 마감 근태로 급여 검토본을 계산했다. `node output/hr-erp/smoke.mjs`로 17개 업무 경로에 접속해 메뉴와 화면 표시를 확인했다. [업무 화면 6장](screenshots/hr-erp/README.md)
- `pnpm check` 통과, 단위 검사 59개 통과. `pnpm exec drizzle-kit generate --config drizzle.config.ts`로 현재 스키마와 최신 마이그레이션이 일치하는지 확인했다.
- `pnpm test:platforms` 웹 단계에서 격리 PostgreSQL 통합 90개, Chromium 브라우저 134개가 통과했다. 사원 타각/관리자 조회, 정정 승인 후 월 마감, 창 맞춤 그리드와 상세 패널 검사를 포함한다.
- `node output/fit-grid/layouts.mjs`로 1440x900, 1152x736, 390x844에서 페이지 크기가 창과 일치하는지 확인했다. 사원 목록/상세 높이는 각각 615px, 416px, 387px로 일치했다. `check-blue.mjs`, `check-other-colors.mjs`로 조회 버튼의 라이트/다크 및 기본/호버 조합을 확인했다. 색상별 최소 글자 대비는 블루 4.73:1, 그린 9.26:1, 골드 6.46:1, 블랙 10.92:1이었다.
- 같은 명령의 기기 단계에서 Windows WebView2 로그인/알림과 사원 수정 후 재조회, 설치형 PWA의 390px 터치 편집과 오프라인/재접속이 통과했다. PWA는 Windows Chrome에서 검증했다. 웹과 기기 검사 모두 종료 코드 0으로 완료했다.

## 2026-12-09 근태 달력과 업무 원장 대사

성공 기준은 조직 달력과 분 단위 휴가가 같은 예정 시간을 사용하고, 이월과 복리후생 회수가 잔액에 한 번씩만 반영되는 것이다. 급여 지급 대사표는 확정 전표와 대조한다. 은행 거래는 원장 한 줄과 한 번만 연결하고, 다단계 BOM의 공유 자재는 재고를 중복 차감하지 않아야 한다. 필수교육은 배정일의 재직자를 저장하고 수료 증빙을 등록한 사원만 이수로 집계한다.
- 0021 마이그레이션을 기존 3190 로컬 DB에 적용했다. 기존 보통예금 1010을 은행 계정으로 이관했다. 전표 JV-00000001의 검사장비 100,000원 취득과 다음 날 은행 출금을 화면에서 연결해 1월 말 미대사 순차이 0원을 확인했다.
- Vibe HR 구현 시점의 인사 화면 71개를 8개 업무 영역으로 대조했다. [원본과 AX의 차이](HR_ERP_COVERAGE.md)
- 가상조직A 11명에게 교육을 배정하고 E007 한 명의 실습 출석부를 수료 근거로 기록했다. 실제 웹 관리자(1440x900), Windows WebView2 직원(1152x736), 설치형 PWA 직원(Windows Chrome 390x844)에서 1/11명 및 본인 1/1명을 확인했다. [업무 화면](screenshots/hr-erp/README.md)
- pnpm check, 단위 59건, 격리 PostgreSQL 전체 통합 98건 통과. 다단계 BOM의 공유 반제품 수요 7개에서 재고 2개와 입고 예정 1개를 한 번만 차감해 반제품 4개를 생산하도록 작업지시 수량을 산정했다. 급여 지급 XLSX는 역할별 다운로드 권한과 실제 파일의 사번, 합계, 전표 번호를 확인했다.
- 0021 기준 전체 브라우저 139건이 통과했다. 기기 빌드 중 다음 개발분이 섞인 첫 시도를 분리해, 커밋 3de85ed의 파일로 scripts/test-clients.ps1 -Stage Devices를 재실행했다. Windows 앱과 설치형 PWA 검사가 통과했다.

## 2026-12-09 지급일별 간이세액과 이동평균 재고평가

성공 기준은 국세청 두 세액표의 금액을 원본과 대조하고 지급일에 맞는 결과를 급여에 반영하는 것이다. 재고평가는 기존 조직의 수량 이력을 보존하고 명시적으로 개시한 조직에서 실제 입고, 생산, 판매 원가가 재고/회계 원장 양쪽에 일치해야 한다.

- 홈택스 2024-03-01, 2026-03-01 XLSX 두 파일의 원본 SHA-256을 확인하고 647개 급여 구간, 가족 수별 7,117개 기준세액을 파일마다 구현과 독립적으로 대조했다. 두 원본에 대해 전체가 일치했다. 간이세액표의 숫자와 별도로 시행일별 자녀공제, 초과급여/가족수, 절사와 소액 부징수의 경계값을 검증했다. [공식 출처와 지원 범위](payroll/WITHHOLDING.md)
- 0022 적용 후 3190 로컬 포털에서 지급일만 2026-02-28에서 2026-03-01로 바꿔 월 과세급여 350만원, 공제가족 4명, 적격 자녀 2명, 100%의 소득세가 20,180원에서 3,510원으로 바뀌는지 확인했다.
- 가상 원가검증실을 별도로 개설해 0원 개시 후 기판 4개를 100원, 6개를 150원에 취득했다. 4개의 원가 520원을 모듈 2개로 이관하고 1개 납품 시 260원을 매출원가로 전기했다(JV-00000006). 청구 후에도 기말 재고 1,040원이 유지됐다. [재고평가와 원장](FINANCE_INVENTORY_VALUATION.md)
- 재무 담당자 계정으로 Windows 앱과 390x844 설치형 PWA에서 가상 원가검증실의 1,040원 잔액과 판매 출고 이력을 확인했다. 같은 세 플랫폼에서 급여 담당자의 간이세액 지급일 전환, 원본 XLSX 링크와 페이지 너비도 확인했다. [플랫폼별 실제 화면](screenshots/hr-erp/README.md)
- 최종 pnpm check에서 포맷, ESLint, TypeScript, 아키텍처 경계 337개 파일 검사를 통과했다. pnpm test 단위 72개, pnpm test:platforms의 격리 PostgreSQL 101개와 Chromium 141개가 통과했고 Windows 실창/설치형 PWA 단계까지 종료 코드 0으로 완료했다. git ls-remote로 ERPNext 원격 develop과 로컬 참조가 모두 60bf98aec5임을 다시 확인했다.

## 2026-12-09 근로시간제, 법인 소속과 제조 로트 이력

성공 기준은 선택/탄력 배정의 기간 경계와 실제 타각을 대조하고, 월 근태 마감과 제도 기간 확정이 서로의 증거를 보존하는 것이다. HR은 기준일별 법인 소속과 미래 변경 이력을 확인한다. 제조에서는 개시한 품목의 기존 수량을 보존하고 생산 투입 로트에서 완제품과 실제 납품까지 추적한다.
- 독립 PostgreSQL에서 기준일 부서 조회가 최초 배정일을 잘못 반환하는 문제를 발견했다. 기준일 배정과 최종 예약을 각각 부서별로 조인하도록 수정하고 시작일 전날/당일, 미래 예약과 취소, 직원 본인의 현재 법인만 조회되는 경우를 검증했다.
- 0023 마이그레이션을 3190 로컬 포털에 적용했다. 선택근로 배정 후 직원이 두 날짜의 누락 타각을 신청하고 관리자가 승인했다. 월별 480분씩, 기간 합계 960분이 확정 후 사원 화면에서 일치했다. 로트 추적은 기판 10개 입고, 6개 투입, 카드 3개 생산, 2개 납품 후 기판 4개와 카드 1개가 남았다. 웹, Windows WebView2, Windows Chrome 설치형 PWA에서 선택근로 월 전환과 투입/산출 로트 양방향 조회를 확인했다. [플랫폼별 검증 화면](screenshots/hr-erp/README.md)
- 코어 시간대 중간 이탈을 최초/최종 타각만으로 놓칠 수 있는 문제를 수정했다. 실근로/승인휴가 구간과 예정 휴게를 대조해 11:17~11:18의 1분 공백을 검토 대상으로 남겼다. 담당자의 근태/급여 검토 증빙과 함께 실제 479분을 확정하고, 직원 계정에서 미충족 시각과 내부 메모 비노출을 세 플랫폼에서 확인했다. 새 월마감은 승인 휴가 구간을 보존하고, 과거 마감에 필요한 증거가 부족하면 새 기간 확정을 차단한다.
- pnpm test:platforms에서 PostgreSQL 통합 110건, 웹 브라우저 145건, Windows 실창/설치형 PWA 기기 검사가 통과했다. 이후 구간 대조를 보완한 최종 코드로 전체 PostgreSQL 통합 113건과 관련 브라우저 6건을 새 격리 환경에서 재검증했다. pnpm check, 단위 83건 통과. Drizzle 스키마와 0023 migration 일치, 테스트 전용 Compose 자원 정리 완료.

## 2026-12-09 법정 연차 및 사회보험, 고정자산 처분

성공 기준은 근속/출근 증빙에 따라 연차 발생 권리를 검토해 중복 없이 부여하고 다음 해에도 유효기간 내 신청에 쓸 수 있는 것이다. 급여 담당자는 보험별 고지와 소급 정산을 확인해 예상액과 비교하고, 확정한 근로자 부담액을 명세와 회계 원장에서 대사한다. 고정자산은 월말 상각을 확인한 뒤 처분 시 취득가/누계액을 제거하고 처분 차액을 한 번만 전기한다.
- 3190 로컬 포털에 0024~0026을 적용했다. E007의 입사일 기준 두 번째 연간 발생분 7,200분을 증빙과 대사한 뒤 2027년 1월 휴가 120분을 예약해 7,080분이 남았다. 기간은 2026-08-15부터 2027-08-14까지다.
- 2026년 9월 가상 근로자 보험 고지 네 종류를 반영했다. 국민연금 95,000원에서 8월 환급 120,000원을 차감하고 건강 71,900원, 장기요양 9,440원, 고용 18,000원을 합산한 순공제액은 74,340원이다. 총지급 3,070,000원에서 실지급 2,995,660원으로 확정했다. 직원 명세에는 공제/환급 금액이 보이고 내부 고지 문서명과 정산 메모는 노출되지 않았다.
- 기존 장부와 분리된 가상 장비를 각각 100,000원에 취득하고 45,000원을 상각했다. 매각 JV-00000011에서 은행 입금 77,000원, 순매각대금 70,000원, 근거 부가세 7,000원, 처분이익 15,000원을 대조했다. 별도 폐기 JV-00000014에서 처분손실 55,000원이 전기됐다. 직원 연차, 급여 명세, 재무 담당 자산 처분을 웹/Windows/설치형 PWA에서 확인했다. [플랫폼별 화면](screenshots/hr-erp/README.md)
- pnpm check와 단위 검사 105건이 통과했다. 전체 회귀에서 로그인 요청 429와 보험 고지 입력의 모호한 테스트 선택자를 확인해 공통 로그인 재시도와 정확한 입력 라벨을 적용했다. 재실행한 pnpm test:platforms에서 PostgreSQL 통합 121건, Chromium 149건이 통과했고 Windows 실창과 설치형 PWA 검사도 완료됐다. 최종 처분 전표번호와 입금액 표시 변경은 별도 격리 PostgreSQL 121건과 관련 브라우저 4건으로 재검증했다. 2026-12-11에 로그와 원격 커밋을 대조했다.

## 2026-12-11 퇴직금, 부분 납품/청구 및 복리후생 예산

성공 기준은 확인한 퇴직 케이스의 산정 근거와 확정 금액을 다시 조회할 수 있고, 수주를 여러 번 나누어 납품/청구해도 품목 수량, 로트, 매출원가, 채권을 원천 문서와 대사할 수 있는 것이다. 직원은 복리후생의 당월/연도 한도, 접수 금액, 승인액과 잔액을 확인하고 초과 신청할 수 없어야 한다.
- ERPNext develop을 526cd784d6까지 fast-forward하고 v16.63.0 태그를 확인했다. 최신 소스에서 DocType 정의 536개와 Sales Invoice/Delivery Note 변경 범위를 확인했다.
- 0027 적용 후 로컬 포털에서 가상 전용 사원을 채용/퇴직 처리하고 임금 귀속 4개 구간, 상여/연차 안분과 일 통상임금 근거로 일반 퇴직금 7,868,434원을 확정했다. 재사용한 공공 예제의 1,080일 근속과 92일 평균임금 산정기간이 일치했다. 실지급, 원천세 및 IRP 이체를 수행하지 않는다.
- 가상 원가검증실에서 제어카드 10개 수주를 같은 LOT에서 4개와 3개로 나눠 납품했다. 3장 청구액 합계 1,200원, 매출원가 560원, 해당 품목 재고 240원과 3개 미납/1개 미청구를 대사했다.
- E007 월 도서비 100,000원 정책을 만들고 첫 요청 60,000원에서 부분 승인 40,000원, 후속 요청 20,000원을 접수해 잔액 40,000원을 확인했다. 세 흐름은 웹/Windows WebView2/390px 설치형 PWA에서 같은 값으로 조회했다. [플랫폼별 화면](screenshots/hr-erp/README.md)
- 전사 퇴직/급여 관리와 급여 읽기 권한을 모두 가진 계정에만 퇴직금 메뉴를 표시한다. 사번/이름으로 퇴직 건을 검색할 수 있고 다른 페이지를 조회해도 직접 링크로 선택한 확정 건을 유지한다. 390px에서 판매 문서번호가 잘리지 않도록 번호 열 너비를 검증했다.
- pnpm test:platforms 재실행에서 PostgreSQL 통합 128건, Chromium 151건과 Windows 실창/설치형 PWA가 통과했다. 검색/권한/표시 보완 후 전체 PostgreSQL 통합 129건과 관련 브라우저 9건이 통과했다. 주기 한도를 기간 내 심사 중 금액과 승인 누계 미만으로 낮추는 경우를 추가 검증해 복리후생/급여 통합 8건을 통과했다. 최종 pnpm check, 단위 116건이 통과했고 Drizzle 기준과 0027 마이그레이션이 일치했다.

## 2026-12-11 효력일별 급여 기준 및 반품/크레딧

성공 기준은 효력일별 기본급을 귀속월별로 선택하고, 월중 변경은 구간을 검토한 뒤 반영하며 과거 확정본을 보존하는 것이다. 조직의 지급일 기준은 달력 보정 전후를 보여주고 담당자가 확인한 지급일을 사용한다. 반품은 원납품의 재고/LOT/원가를 대사하고, 크레딧은 원청구 및 실제 수납을 보존하면서 배부와 환불로 연결한다.
- 0028은 재직/휴직 사원의 사원 원장 기본급을 서울 전환일과 입사일 중 늦은 날짜로만 초기화한다. 이후 기존 사원의 월급은 효력일별 원장에서 변경한다. 사원관리 배치 편집/붙여넣기에서도 기존 월급은 읽기 전용으로 유지하고 신규 행의 초기 기본급만 입력할 수 있도록 했다.
- 로컬 포털에서 E007의 2027-01-11 기본급을 4,000,000원으로 예약했다. 10일까지의 3,070,000원과 21일의 새 기준으로 계산된 1월 안분 후보는 3,700,000원이다. 조직 기준은 2월 말일인 28일에서 직전 근무일인 26일을 추천했다. 이전 확정 명세가 변하지 않았음을 확인했다.
- 가상 원가검증실에서 원가 100원/3개 출고 후 미청구 1개와 기청구 1개를 반품했다. LOT 2개와 원가 33원/34원이 복귀했고, 200원 청구/150원 수납에 크레딧 100원을 발행해 미수 50원을 반제하고 50원을 환불했다. 회계 원장과 반품/원청구 참조, 재고 67원과 잔여 크레딧 0원을 확인했다. [세 플랫폼 업무 화면](screenshots/hr-erp/README.md)
- 조직 발령 전후 조회를 확인하며 새 조직 담당자가 이전 조직의 기본급 구간을 볼 수 있는 경로를 발견했다. 월별 적용 조직과 급여 원천 조직을 모두 대조해 타조직 기간의 레거시 월급, 근거 금액/ID, 미리보기, 확정 및 대장 조회를 차단했다. 별도 PostgreSQL 8건으로 실제 발령 전후, 전사 담당자 및 직원 본인 과거 확정 명세 보존을 확인했다.
- 사원 상세에서 선택한 사원의 급여 기준으로 이동하는 회귀를 3190 포털에서 확인했다. 휴일 보정은 조직 달력의 명시적 근무/휴무를 우선하고, 연속 휴일과 윤년 말일까지 확인했다.
- 사원 월급의 생성 전용 편집 규칙에 맞춰 일괄편집, 붙여넣기, 테마별 숫자 입력 높이 테스트를 보완했다. 지급일정의 조직/지급월 선택에는 명시적인 접근성 이름을 붙였다. 퇴직자 검색 회귀에서 사번 접미사 1이 10~19까지 실제로 일치하는 조건을 발견해 검사용 사번 자릿수를 통일했다. 대상 업무 PostgreSQL/브라우저 재검사 및 3190 사원 상세 진입 검사를 실행했다.
- 최종 pnpm check, 단위 검사 130건이 통과했다. 수정된 검색/지급일 선택 및 사원 편집 경로를 포함한 pnpm test:platforms에서 격리 PostgreSQL 135건, Chromium 157건, Windows WebView2와 설치형 PWA 단계까지 종료 코드 0으로 완료했다. 검사용 자원과 로컬 포털은 별도 Compose 프로젝트로 구분했다.

## 2026-12-11 Claude 개발 인계

성공 기준은 검증된 제품 기준을 유지하고, 교대근무 중간 작업을 복원할 수 있게 보존하며, 다음 담당자가 로컬 환경과 남은 인수 사례를 바로 찾을 수 있게 하는 것이다.

- `git ls-remote origin refs/heads/main`으로 제품 커밋 `da692f8`을 대조했다. 교대 화면 초안 한 파일을 로컬 브랜치 `codex/wip-overnight-handoff-20261211`의 `8f62ed1`에 보존했다. `git diff --exit-code da692f8 -- apps packages crates tests scripts`로 main의 해당 경로가 제품 기준과 일치하는지 확인했다.
- 인계 시점에 `pnpm check`(아키텍처 417개 소스 포함), `pnpm test`(21개 파일 130건), `pnpm build`가 통과했다. 빌드 중 의존성의 `use client` 지시문 경고가 출력됐다. 직전 플랫폼 로그에서 DB 135건, Chromium 157건과 Windows/PWA 단계 결과를 대조했다.
- `docker compose ls`에서 로컬 시연 서비스 7개가 실행 중이었다. `Invoke-WebRequest`로 3190 로그인 페이지, 가상 관리자 로그인, 해당 세션의 본인 조회와 로그아웃에서 각각 HTTP 200을 확인했다. [Claude 인계서](CLAUDE_HANDOFF_2026-12-11.md)

## 2026-12-11 자정을 넘는 교대의 근무일/달력일 추적

성공 기준은 익일 퇴근 근무표를 배정하고, 익일 타각 정정/승인, 주/월 집계, 두 달력월의 마감, 휴가와 급여 근거에서 같은 교대를 근무일 기준과 서울 달력일 기준으로 각각 추적하는 것이다. 기존 근무표와 마감 스냅샷, 확정 급여는 그대로 읽혀야 한다.

- 근무표 계약에 `endDayOffset`, `breakStartDayOffset`, `breakEndDayOffset`(0 또는 1, 생략 가능)을 추가했다. 교대 길이는 최대 24시간이다. 정정 타각은 `dayOffset`, 휴가 신청은 `startDayOffset`/`endDayOffset`을 받는다. 0029 마이그레이션은 휴가 신청에 두 열과 0/1 검사만 추가한다.
- 같은 교대의 타각은 출근일에 귀속한다. 자정 이후 타각은 전날 근무표가 익일 퇴근일 때만 전날 교대로 묶고, 그 밖에는 기존처럼 검토 대상으로 남긴다. 야간 시간은 실근로 중 서울 22:00~06:00에 속한 분이다. 근무일 집계와 다를 때만 `calendarWorkedMs`, `calendarNightWorkedMs`, `sourceWorkDates`를 기록하므로 주간근무만 있는 기존 월의 집계 버전은 바뀌지 않는다.
- 익일 퇴근 근무일의 정정/승인과 근무표 배정은 두 달력월의 마감을 모두 확인한다. 다른 근무일의 교대에 속하는 정정 타각, 익일 근무표가 없는 날의 익일 타각, 앞뒤 근무표의 퇴근/출근 시각이 겹치는 배정을 거절한다. 전월 말일 교대가 열려 있거나 정정 대기 중이면 다음 달 마감도 막는다.
- 급여 계산 스냅샷의 근태 근거에 `nightWorkedMinutes`, `calendarWorkedMinutes`, `calendarNightWorkedMinutes`를 선택 필드로 남긴다. 수당 산식은 정하지 않았다.
- 인수 사례 기대값/실제값: 21:00~익일 06:00, 휴게 00:30~01:30은 실근로 480분, 시작일 180분/익일 300분, 야간 420분. 12월 31일 22:00~1월 1일 06:00, 휴게 02:00~02:30은 실근로 450분, 12월 120분/1월 330분, 퇴근 전 12월 마감 409. 예정 휴게 01:00~02:00과 승인 휴가 00:30~02:30은 인정 휴가 60분, 실근로 420분, 야간 360분. 모두 단위/통합 검사의 실제값과 일치했다.
- 격리 PostgreSQL 통합 2건에서 12월 31일 교대의 익일 퇴근 정정, 같은 요청 재전송과 동시 승인 시 정정 타각 1건, 다른 조직 404, 본인 승인 403, 1월 먼저 마감 후 12월 31일 정정 409, 두 달 마감 스냅샷, 1월 급여 근거(근무일 450분, 달력일 780분, 야간 780분), 익일 휴가 신청/승인과 마감 후 취소 409를 확인했다.
- 실행 결과: `pnpm check` 통과(아키텍처 417개 소스). `pnpm test` 22개 파일 138건 통과(신규 8건). `pnpm build` 통과. 별도 Compose 프로젝트의 `pnpm test:integration` 53개 파일 137건 통과. `scripts/test-clients.ps1 -Stage Web`에서 PostgreSQL 137건과 Chromium 158건이 통과했다(신규 월말 익일 교대 E2E 포함). [통합 로그](../output/overnight/integration.log), [Web 단계 로그](../output/overnight/web-platforms.log)
- `scripts/test-clients.ps1 -Stage Devices`에서 Windows 실창 사원 검색/상세 수정/재조회, 알림 수신과 복원, 설치형 PWA 390px 터치 편집이 통과했다(종료 코드 0, 검사 전용 컨테이너/볼륨/이미지 정리). 이 단계는 공통 기기 흐름이며 교대 화면 자체는 포함하지 않는다. [Devices 단계 로그](../output/overnight/devices-platforms.log)
- `pnpm api:check`는 Rust `ax-server` OpenAPI 비교용이며 이 셸에 cargo가 없어 실행하지 못했다. 이번 변경은 Rust 경로를 바꾸지 않았다.
- 남은 항목: 3190 로컬 포털 반영과 Windows 실창/390px PWA의 교대 화면 캡처, 소속 근태의 일별 타각 화면(달력일 기준 표시)에서 익일 교대 구분, 근무제(선택/탄력) 배정의 익일 근무, 야간/연장 수당 산식, 4시간 휴게 미사용 요청 이력.

## 2026-12-11 병렬 업무 4건 통합과 로컬 포털 반영

성공 기준은 서로 다른 파일을 수정한 병렬 작업 4건을 교대 작업 위에 마이그레이션 순서대로 통합하고, 전체 회귀와 세 플랫폼 실제 화면을 확인한 뒤 로컬 포털에 반영하는 것이다. 각 작업의 상세 근거는 해당 문서에 있다.

- 퇴직소득세와 퇴직금 지급 전표: 국세청 사례(20년 근속, 1억원)의 근속연수공제 40,000,000원부터 산출세액 1,120,000원까지 원 단위로 일치했다. 가상 사례 세전 7,868,434원은 산출세액 68,842원, IRP 3,000,000원 이전 시 이연 26,247원, 원천징수 42,590원/4,250원, 현금 4,821,594원이며 차변 5110과 대변 2300/2210/2220 합계가 같다. [지원 범위와 출처](payroll/SEVERANCE_TAX.md)
- 매출 세금계산서: 청구 210원에서 1개 반품 후 환입 수정분 공급가액 -105원/부가세 -10원, 발행 합계 105원/11원이 청구와 크레딧 기준 대사와 일치했다. 매출 청구 전표가 부가세예수금을 따로 전기하지 않는 기존 차이를 문서에 남겼다. [지원 범위](sales/TAX_INVOICE.md)
- 조직개편안: 변경 6건을 한 안으로 예약하면 효력일 전날과 당일 조직도가 각각 기존/신규 구조로 조회되고, 취소 시 원래대로 돌아온다. 효력일 도래 적용은 Worker가 1분마다 수행한다. [규칙](hr/REORGANIZATION.md)
- MES 부적합: 완제품 10개(1,000원) 중 3개 격리, 1개 폐기(손실 100원), 2개 재작업(보조자재 60원 추가) 후 재검사 합격 시 완제품 9개 960원, 재고자산 원장 1,050원이 창고 잔액과 일치했다. [처리 기준](manufacturing/NONCONFORMANCE.md)
- 통합 시 각 브랜치의 0029 마이그레이션을 0030 퇴직소득세, 0031 세금계산서, 0032 조직개편, 0033 부적합으로 다시 생성했다. 각 SQL은 원래 브랜치 SQL과 같다. schema export와 en.json 번역 키는 충돌 없이 합쳤다. 세금계산서 작업에서 누락된 포털 경로 `/sales-tax-invoices`를 Caddy에 추가했다.
- 첫 전체 회귀 중 병합이 끝난 worktree가 Docker 빌드 맥락과 vitest 경로에 섞이는 것을 발견해 중단했다. 검사 전용 이미지 3개를 정리하고, 사용자 확인 후 worktree 4개와 브랜치를 삭제했으며 `.dockerignore`에 `.claude`를 추가했다.
- 최종 `pnpm check`(아키텍처 440개 소스)와 단위 164건이 통과했다. `scripts/test-clients.ps1 -Stage All`에서 격리 PostgreSQL 57개 파일 142건, Chromium 161건, Windows 실창과 설치형 PWA 단계가 통과했다(종료 코드 0, 검사 전용 자원 정리). [회귀 로그](../output/overnight/merged-platforms.log)
- 3190 반영 전 `pg_dump`로 로컬 DB를 `output/overnight/backup/ax_local-before-0029.dump`에 백업했다. `pnpm start`로 0029~0033을 적용해 마이그레이션 34개, 기존 사원 26명을 확인했고 `pnpm seed:business`로 퇴직 계정 3개를 추가했다. 로그인, 퇴직금, 세금계산서, 부적합, 조직, 내 인사정보, 휴가 경로가 HTTP 200이다.
- 3190에서 교대 흐름을 웹(4월 30일), Windows WebView2(5월 31일), 390px 설치형 PWA(11월 30일)로 실행해 배정, 익일 정정, 승인, 마감, 다음 달 달력일 근거를 확인했다. Windows 첫 실행은 5월 달력일 합계에 웹 검증의 5월 1일 넘어온 330분이 포함되는 것을 고려하지 않은 검증 스크립트 기대값 때문에 실패했고, 서버 월 합계와 비교하도록 고친 뒤 통과했다. [실제 화면](screenshots/overnight/README.md)
- 퇴직소득세, 세금계산서, 조직개편, 부적합 화면의 세 플랫폼 실제 캡처는 아직 하지 않았다. 각 작업의 남은 항목(홈택스 끝수 대조, 시행령 원문 재대조, 다른 화면의 폐지 부서 구분, 로트별 원가)은 해당 문서에 있다.

## 2026-12-13 병렬 업무 4건 추가 통합, 전체 회귀와 로컬 포털 0034~0037 반영

성공 기준은 추가 병렬 작업 4건과 화면 결함 수정을 합친 main이 전체 회귀를 통과하고, 로컬 포털(3190)에 0034~0037을 반영한 뒤 신규 화면을 1440px와 390px로 점검하는 것이다.

- 통합한 작업: 국가 공휴일 일괄 반영(0034, [기준](attendance/NATIONAL_HOLIDAYS.md)), 사원 과세 프로필과 지방소득세, 급여 계정 매핑(0035, [기준](payroll/LOCAL_INCOME_TAX.md)), 연차 사용촉진(0036, [기준](attendance/LEAVE_PROMOTION.md)), 공급사 견적 비교와 구매 반품(0037, [기준](purchasing/RFQ_RETURNS.md)). 각 마이그레이션은 12월 11일 기록의 재생성 절차로 번호를 맞췄고, 신규 포털 경로 `/leave-promotion`, `/purchase-rfqs`, `/purchase-returns`를 Caddy 목록에 넣었다(연차 사용촉진 브랜치에는 경로가 빠져 있었다).
- 로그인 화면에서 CI 매뉴얼에 없는 상단 띠와 외곽 테두리를 없앴다(3ecb84c). 신규 화면의 잘림, 여백, 상태 안내 결함을 고쳤고(ae47b6a), 로트 추적에서 구매 반품 수불의 원천 문서가 `-`로 보이던 문제를 `PR-` 번호 표시로 고쳤다(d3f289c, `tests/integration/purchasing-rfq-returns.test.ts`에 단언 추가).
- 12월 11일 wave8 실제 화면 캡처(퇴직소득세, 세금계산서, 조직개편, 부적합의 웹, Windows, PWA)를 커밋했다. 이때 3190에 만든 가상 데이터는 퇴직 건 QA-SEVTAX-W8(전표 JV-00000030), 세금계산서 TI-00000001/TI-00000002, 취소한 조직개편안 W8, 부적합 QA-NC8이다. [실제 화면](screenshots/wave8/README.md)
- 12월 11일 연차 사용촉진 작업 에이전트가 공유 임시 파일 때문에 검사 프로젝트 이름 `ax-paytax-16891`을 재사용해 자원을 남겼다. 12월 13일 사용자 확인 후 해당 프로젝트를 `down --volumes --remove-orphans`로 정리하고 전용 이미지 1개를 지웠으며, 병합이 끝난 worktree 5개를 삭제했다.
- 첫 최종 회귀 2회는 메모리 부족과 PC 종료로 중단됐다. 중단된 검사 프로젝트 `ax-check-web-57b7bbb827`의 컨테이너, 볼륨, 네트워크, 이미지 4개를 정리한 뒤 다시 실행했다.
- `scripts/test-clients.ps1 -Stage All`: 격리 PostgreSQL 61개 파일 151건, Chromium 161건, Windows 실창(사원 수정, 알림)과 설치형 PWA 390px 단계가 통과했다(종료 코드 0, 검사 전용 자원 자동 정리). [회귀 로그](../output/wave9/regression-final2.log)
- `pnpm check`(아키텍처 470개 소스)와 `pnpm exec vitest run tests/unit`(29개 파일 210건)이 통과했다.
- 3190 반영 전 `pg_dump`로 `output/wave9/backup/ax_local-before-0034.dump`를 남겼다(마이그레이션 34개, 사원 27명). `pnpm start` 후 마이그레이션 38개, 사원 27명을 확인했다. `pnpm seed:business`는 호스트에서 `APP_PROFILE`이 없어 거부됐고, 기존 방식대로 `migrate` 컨테이너에서 실행해 2310 계정을 만들었다. 로그인, 세금계산서, 퇴직금, 부적합, 연차 사용촉진, 견적 비교, 구매 반품, 로트 추적, 근로시간제, 사원별 급여 기준 경로가 HTTP 200이다.
- 3190 신규 화면 14개를 1440px와 390px로 자동 점검했다(`output/wave9/ui-audit.mjs`, [결과](../output/wave9/ui-audit/report.json)). 처음에는 점검 스크립트가 화면마다 로그인해 로그인 제한(분당 30회, 429)에 걸렸고, 사용자별 세션을 재사용하도록 고친 뒤 28개 화면이 끝까지 실행됐다. 문서 가로 넘침과 이름 없는 컨트롤은 없었다. 남은 화면 결함:
  - 로트 추적의 조회 품목 필터, 품목 추적 개시 선택, 빈 상태 문구와 구매 반품의 선택 안내 문구가 패널 안쪽 여백 없이 테두리에 붙는다.
  - 로트 추적과 부적합 목록의 품목 열이 좁아 1440px에서도 `코드 / 이름`이 말줄임된다. 390px 로트 추적은 날짜 열도 말줄임된다.
  - 첫 실행에서 로그인 화면 리소스 404가 한 번 기록됐으나 다시 열었을 때 재현되지 않았다.

## 2026-12-14 README 개편과 로트/구매/부적합 화면 여백, 열 폭 수정

성공 기준은 README를 현재 소스와 작업 기록 기준으로 새로 쓰고, 12월 13일 점검에서 남긴 패널 여백 누락과 품목 열 말줄임을 고친 뒤 전체 회귀를 통과하는 것이다.

- README를 업무 모듈 표(경로, 상세 문서), 구조와 의존 규칙, 처음 실행, 테스트 계정, 기존 DB 갱신, 테스트와 검증, Windows/PWA, 문서 안내, 현재 상태 순서로 다시 썼다. 본문의 상대 링크 52개가 git 추적 파일인지, 금지 문자가 없는지 node로 확인했고, 언급한 `package.json` 스크립트와 Caddy 경로가 실제로 있는지 대조했다. HANDOFF의 `README.md#검사` 앵커를 `#테스트와-검증`으로 바꿨다(6f2e832).
- 패널 여백: 로트 추적, 구매 반품, 공급사 견적 비교는 `GridPanel` 안의 필터, 양식, 안내 문구에 안쪽 여백이 없어 테두리에 붙었다. `.lotWorkspace`의 패널 직속 요소 중 제목, 표 영역, 안에 들어간 표 패널을 뺀 나머지에 제목과 같은 16px 좌우 여백과 마지막 요소 아래 여백을 주었다. 견적 비교 화면은 자동 점검이 잡지 못했으나 캡처에서 같은 결함을 확인해 함께 고쳤다.
- 품목 열: 1440px 반쪽 패널(567px)은 부적합 목록 열의 최소 폭 합만으로 차서 품목에 줄 폭이 없었다. 로트 추적(로트 마스터가 있는 줄)과 부적합 화면의 목록/양식 패널 비율을 901px 이상에서 3:2로 바꾸고, 품목 열 최소 폭 200px, 로트 마스터 날짜 열 104px를 지정했다. 3190 실측 기준 품목 글자 폭은 196px(TRACE-BOARD / 추적용 통신 기판), 날짜는 88px다.
- 테스트를 먼저 추가했다. `purchasing.spec.ts`의 선택 안내 여백 단언은 수정 전 3190에서 1px로 실패하고 수정 후 통과했다. `lot-trace.spec.ts`(1440px 품목 셀과 필터/개시 선택 상자 여백, 390px 제조일)와 `nonconformance.spec.ts`(1440px 품목 셀) 단언을 추가했다.
- `pnpm start`로 3190을 다시 빌드하고 `output/wave9/ui-audit.mjs`를 재실행했다. 로트 추적과 부적합의 셀 잘림이 사라졌고, 남은 항목은 390px 매출 세금계산서 거래처명 말줄임(표 안 가로 스크롤)과 첫 로그인 화면 로드에서 한 번 기록되는 리소스 404다. 404는 별도 탐침에서 재현되지 않아 원인을 확인하지 못했다.
- `scripts/test-clients.ps1 -Stage All`: 격리 PostgreSQL 61개 파일 151건, Chromium 162건, Windows 실창과 설치형 PWA 390px 단계 통과(종료 코드 0, 검사 전용 자원 0개). `pnpm check`(아키텍처 470개 소스), 단위 29개 파일 210건 통과. [회귀 로그](../output/wave9/regression-ui.log)

## 2026-12-14 보안 점검 반영과 공용 규칙 통합

성공 기준은 인증/API, 데이터 처리, 배포 설정 보안 점검과 하드코딩/중복 점검에서 나온 항목을 고치고, 같은 규칙을 모듈마다 다시 만든 코드를 공용 모듈로 모은 뒤 회귀를 통과하는 것이다.

- 점검: 읽기 전용 점검 6건(인증/권한/API 115개 라우트, 입력/파일/메일/채팅, 배포/의존성, 서버 하드코딩, 중복/구조, 화면 하드코딩)을 병렬로 돌렸다. critical/high는 의존성 외에 없었고, 코드 medium 3건(감사 기록 행 범위, 채팅 WebSocket Origin, xlsx 수식 주입)과 설정 medium 3건(사설 HTTPS 헤더, 사설 배포의 공개 비밀값, base compose 포트)을 확인했다.
- 공용 모듈(c6fe25e, `tests/unit/shared-helpers.test.ts` 먼저 작성): `packages/core`의 `document-number`, `time-zone`, `search`, `spreadsheet`, `packages/server`의 `errors`, `runtime`.
- 보안 수정(5513d77, 02606b4):
  - 채팅 WebSocket, same-origin 검사, better-auth가 `appOrigin()`을 쓴다. local/test 밖에서 `APP_ORIGIN`이 없으면 기동하지 않는다(전에는 WebSocket이 Origin 없는 연결을 통과시켰다). OIDC client secret 기본값도 local/test에서만 쓴다.
  - 감사 기록 조회를 `packages/server/audit/service.ts`로 옮기고 전사 범위 계정만 조회하게 했다(`tests/integration/audit-scope.test.ts`).
  - 비인증 `runtime-config`는 local/test에서만 프로필을 알려 준다.
  - 사원 검색 ILIKE 2곳에 와일드카드 이스케이프를 적용하고, 같은 이스케이프를 복사한 6곳을 `likeContains`로 바꿨다.
  - 사원명부와 급여 대사표 xlsx의 자유 입력 셀에 `spreadsheetText`를 적용했다. `tests/unit/payout-report.test.ts`가 조직 셀 누락을 먼저 실패로 잡았다.
  - 업로드 파일명에서 C1 제어 문자, 따옴표, 세미콜론을 빼고, 채팅 멘션 후보를 50개로 제한했다.
  - 사설 HTTPS 게이트웨이에 HSTS 등 보안 헤더를 붙이고 `AX_AUTH_SECRET`, `AX_FIXTURE_PASSWORD`를 필수로 했다. base compose의 web, oidc 포트를 127.0.0.1에만 연다.
  - 문서 4곳과 `scripts/test-clients.ps1`의 평문 시험 비밀번호를 compose 값 참조로 바꿨다. 스크립트가 compose 설정에서 읽은 값이 기존 값과 같은지 확인했다.
  - pnpm overrides(cross-spawn, exceljs의 uuid/unzipper)와 @typescript-eslint 8.75.0, tsx 4.23.15(최신 4.23.16은 `minimumReleaseAge` 1일 미달)로 `pnpm audit`이 critical 1, high 3, moderate 5, low 1에서 moderate 2(drizzle-kit 개발 전용 esbuild, exceljs archiver glob)로 줄었다. unzipper 0.12.5의 선택적 `@aws-sdk/client-s3` require 때문에 Next 빌드가 실패해 exceljs를 `serverExternalPackages`에 넣었다.
  - 미사용 `LoginSlogan.tsx`와 `--brand-cobalt` 토큰 3개를 지웠다.
- 공용화(worktree 3개 병렬, a86adae 기준이라 main에 3-way로 합침):
  - 문서 번호 13개 Service(0c7ec41). 생성 문자열은 같다.
  - 업무 시간대(3605283): `core/attendance`의 `seoulDate`, Service별 Intl 날짜 포맷터, `lotDate`, `inventoryDate`를 `businessDate`로 합치고, SQL의 'Asia/Seoul'은 바인딩 파라미터, '+09:00'은 `businessUtcOffset`으로 바꿨다.
  - 업무 오류(306b772): 파일별 `invalid/conflict/missing/denied/forbidden` 헬퍼와 기본 코드 인라인 `new ApiError`를 `errors.ts` 호출로 바꿨다. 병합 전에 파일별 사용자 정의 코드 보존 검사로 approvals, projects의 `VERSION_CONFLICT` 누락 2건을 찾아 고쳤고, 에이전트가 남긴 미사용 import 20건을 정리했다.
- 첫 회귀(`output/wave9/regression-security.log`)에서 통합 2개 파일이 실패했다. 급여 대사표는 기대값이 수식 주입 방지 결과로 바뀐 것이라 갱신했다. 근태 정정은 오류 공용화 때 `never` 함수였던 `invalid()` 한 곳에 `throw`가 빠져, 다른 근무일 교대에 속한 타각 정정이 통과하던 회귀였다. 복구하고(d8b666c) `throw` 없는 공용 오류 함수 호출이 0건인지 전수 검사했다.
- 재회귀(`output/wave9/regression-security2.log`): 격리 PostgreSQL 62개 파일 통과. Chromium은 154번까지 진행하던 중 PC 메모리 부족으로 Claude Code가 상위 명령을 중지했다. 그 사이 실패 2건(부적합 격리/특채, 구매 저장 중 401)이 있었고, 검사 컨테이너가 `--rm`으로 끝나 최종 요약은 남지 않았다. 남은 검사 프로젝트 `ax-check-web-a1b41647ff`의 컨테이너, 볼륨, 네트워크와 이미지 4개를 정리했다. Windows 실창과 PWA 단계는 이번에 실행하지 못했다.
- `pnpm start`로 3190을 다시 빌드한 뒤 실패한 2건을 3190에서 단독 실행해 통과했다. 컨테이너 안에서 exceljs 로드와 xlsx 쓰기를 확인했고, 로그인, 준비 상태, 부적합, 구매 반품 경로가 HTTP 200이다(마이그레이션 38개).
- `pnpm check`(아키텍처 476개 소스), 단위 31개 파일 221건 통과.
- 3차 회귀(메모리 여유 13.6GB 확인 후): `./scripts/test-clients.ps1 -Stage All`(`output/wave9/regression-security3.log`)에서 격리 PostgreSQL 62개 파일 152건, Chromium 162건 통과(2차 실패 2건 포함). Devices 단계는 `tool-env.ps1`을 읽지 않고 실행해 `cargo`를 찾지 못했고, `. ./output/migration-261203/tool-env.ps1; ./scripts/test-clients.ps1 -Stage Devices`(`output/wave9/regression-security3-devices.log`)로 다시 돌려 WebView2 기기 승인, Windows 실창 저장/재조회, Windows 알림, 모바일 터치, 설치형 PWA 390px 단계가 exit 0으로 통과했다. 검사 프로젝트는 스크립트가 정리했다.
- 고치지 않은 항목과 이유: 메일 외부 수신자 제한(그룹웨어 메일은 외부 발송이 목적, 사내 정책이 정해지면 추가), Dockerfile `tools` 단계 root 실행(local/CI 전용, 운영 `runtime` 단계는 이미 비root), receipt-reader 역할 비밀번호(내부 네트워크 전용 local/test 고정값, 좁은 SELECT 권한), CSP `style-src 'unsafe-inline'`(인라인 스타일 제거가 선행돼야 함), 다운로드 파일명(`Content-Disposition`은 이미 고정 이름 또는 검증된 월만 쓴다), `/api/me` 권한 노출(화면 계산용 설계). 화면의 상태 라벨 맵은 화면마다 enum과 문구가 달라 중복이 아니고, 화면 권한 문자열은 `Permission` 타입으로 컴파일 시 검사된다. 큰 파일 분리(사원 화면 1575줄, 급여 Service 1248줄, DataGrid 961줄)는 동작 변경 위험이 커서 별도 작업으로 남겼다.

## 2026-12-14 Rust 백엔드 단일화 0.2 HTTP 동등성 하네스

성공 기준은 Caddy 앞에서 HTTP로만 시험하는 하네스(`tests/api`)와 next/rust 기록 비교(`scripts/api-diff.mjs`)가 동작하고, `test:api`가 Next 기준선에서 통과하며, 요청 크기와 응답 시간의 사전 측정으로 spec D11 한도 조정 필요 여부를 확인하는 것이다.

- 하네스: `api.as`, `api.createUser`, `api.via`, `Client.request`, `expectUpstream`, `db`(ax_e2e). 요청과 응답은 `output/api-record/<AX_RECORD_SIDE>/<시험 파일명>.jsonl`에 남는다. `api-diff.mjs`는 임의로 만든 기록 2쌍(정규화 대상만 다른 쌍, 메시지와 세션 토큰 일치가 틀린 쌍)으로 일치와 실패 판정을 확인했다.
- `scripts/test-clients.ps1 -Stage Web`(`output/task-0.2/web-stage.log`): 격리 PostgreSQL 62개 파일 152건, `test:api` 1개 파일 3건, Chromium 162건 통과(종료 코드 0). `test:api`는 integration 다음, e2e 앞에서 실행한다.
- 사전 측정: Caddy access log(JSON)를 켠 격리 Compose(`output/task-0.2/perf-run.ps1`, 종료 코드 0)에서 `pnpm test:integration`(62개 파일 152건)과 `pnpm e2e`(162건)를 한 번씩 돌렸고, `output/task-0.2/perf-aggregate.mjs`로 `output/perf-baseline.json`을 만들었다. `/api/*` 요청 3310건에서 요청 본문 최대는 1411 B(`POST /api/severance`), 응답 시간 최대는 0.41 s(`GET /api/mail`)였다. 2 MiB의 50%나 30 s의 50%를 넘는 경로가 없어 D11 한도는 바꾸지 않았다.
- 측정 한계: integration은 Service를 직접 호출하므로 Caddy를 지나지 않아 로그에 잡히지 않는다. 요청 크기는 `Content-Length` 헤더 값이라 chunked 업로드는 0으로 계산된다. `GET /api/chat/live`는 WebSocket(101)이라 연결 유지 시간(최대 62 s)을 응답 시간에서 제외했다.

## 2026-12-14 Rust 백엔드 단일화 1.3 인증 엔드포인트

성공 기준은 `/api/auth/*` 전체가 Rust(`ax_auth::router`)에서 Better Auth 1.7.7과 같은 응답을 내고, `tests/api/auth.test.ts`가 Next(Caddy)와 Rust(`api.via("rust")`) 양쪽에서 통과하며 `api:diff auth`가 차이 0, next와 rust를 오가는 이어받기 시험이 양방향으로 통과한 뒤 Caddy를 rust로 돌리는 것이다.

- 순서: Next 기준선(`auth.test.ts` 16건) 통과, `crates/auth/tests/routes.rs` 10건 작성 후 컴파일 실패 확인(`output/rust-1.3/red-compile.log`), 구현 후 통과, `AX_RECORD_SIDE=rust`로 16건 통과, `node scripts/api-diff.mjs auth` 결과 `auth: next와 rust 기록 64건 일치`.
- api-diff 정규화 추가(단위 시험 먼저): sign-in/email `token`과 get-session `session.token`의 DB 대조, `session.id` 형식, IdP `code`, device/token `expires_in`(604799 또는 604800), approve/deny `userCode`, `x-ax-test-race` 묶음 정렬. 첫 비교에서 `userCode` 6건 차이가 나와 규칙을 더했다.
- `tests/api/auth-handoff.test.ts` 12건(양방향 6건씩): 갱신 대상 세션(DB 7일, Max-Age=604800 쿠키 1개, disableRefresh는 그대로), 상대가 쓴 expires_at 시간대, rememberMe=false 미갱신, OIDC 시작/콜백 분리, 기기 코드 발급/선점/승인/교환 교차, 거절과 만료 응답.
- Next 측정: 저장된 비밀번호 해시가 `salt:key` 형식이 아니면 sign-in/username, sign-in/email 모두 500 빈 본문이다. Rust도 같게 했다.
- Caddy `@rust`에 `/api/auth /api/auth/*`를 넣고 `node scripts/caddy-order.mjs` PASS. `pnpm test:api`(4개 파일 34건)가 rust 전환, next 복원, rust 재전환에서 모두 통과했다.
- `openidconnect`가 필수로 쓰는 rsa의 RUSTSEC-2023-0071은 공개키 검증에만 쓰여 `deny.toml`에서 사유와 함께 제외했다. `utoipa-axum`은 utoipa 5와 맞는 0.2.0을 쓴다.
- `scripts/test-clients.ps1 -Stage Web` 첫 실행에서 e2e `chat-live` 1건이 로그인 429로 실패했다. Caddy를 거친 `auth.test.ts`의 sign-in 요청이 test 컨테이너 IP 버킷(60초 30회)을 써서, 같은 IP로 바로 이어 도는 e2e 로그인이 막힌 것이다. dev 스택에서 `test:api` 직후 e2e 앞 18건을 돌려 Next와 Rust 양쪽에서 같은 실패를 재현했고, `auth.test.ts`가 마지막 sign-in 뒤 60초를 기다리게 고친 뒤 통과했다(52c4b89).
- 재실행 `scripts/test-clients.ps1 -Stage Web`(`output/task-1.3/test-clients-web-2.log`, 종료 코드 0): 격리 PostgreSQL 62개 파일 152건, `test:api` 4개 파일 34건, Chromium 162건 통과.
- `scripts/test-clients.ps1 -Stage Devices`(`output/task-1.3/test-clients-devices.log`, 종료 코드 0): WebView2 기기 코드/브라우저 SSO 승인, Windows 실창, Windows 알림, 모바일 터치, 설치형 PWA 390px 단계 통과.
- `cargo test --workspace` 79건, `pnpm check` 통과.

### 1.3 검토 수정 1차

- `additionalData` 키 덮어쓰기: Better Auth `generateState`처럼 `errorURL`, `newUserURL`, `link`, `serverContext`, `requestSignUp`, `idTokenNonce`, `oauthState`를 본문 값으로 덮어쓰고 값이 없으면 지운다. 전에는 본문에 `errorCallbackURL`이 없을 때 공격자가 넣은 `additionalData.errorURL`이 state에 남아 state mismatch 때 그 주소로 리디렉션됐다. 빈 `errorCallbackURL`은 `error.errorURL || errorURL`처럼 기본 오류 주소로 간다(전에는 빈 500).
- JWKS 다시 받기: id_token 서명 검증이 실패하면(모르는 kid 포함) JWKS를 다시 받아 한 번만 다시 검증한다. 다시 받기는 첫 회는 바로, 이후는 30초에 한 번(jose `createRemoteJWKSet` 기본 cooldown)이다.
- `GET /api/auth/error`: dev 스택 Next에서 잰 값은 302, `Location: /?error=..`(코드가 `['A-Za-z0-9_-]`가 아니거나 비면 `UNKNOWN`, 설명은 있으면 그대로), 본문과 Content-Type 없음이다(production이고 `onAPIError`가 없어서). Rust도 같게 구현했다. HTML 오류 화면은 Node 개발 모드에서만 나오는 의도된 차이다.
- 시험 먼저: `crates/auth/tests/oidc.rs`(시험용 Ed25519 IdP를 띄우는 새 시험 바이너리) 3건과 `routes.rs` `/error` 1건이 구현 전 실패(`output/rust-1.3/fix1-red.log`), 구현 후 통과(`output/rust-1.3/fix1-green.log`). `additionalData` 안의 키 순서는 본문을 serde_json Map으로 읽어 이름순이다. 저장값이라 응답에는 드러나지 않는다.
- `auth.test.ts` 17건: errorURL 리디렉션의 Location(`/api/auth/error?...`)을 따라가 302 `/?error=..`를 확인한다. Caddy를 next로 돌린 기준선 auth/auth-handoff 29건, `AX_RECORD_SIDE=rust` 17건, Caddy rust 29건 통과. `node scripts/api-diff.mjs auth`: `auth: next와 rust 기록 69건 일치`.
- `cargo test --workspace` 84건, `pnpm check` 종료 코드 0. 공유 하네스와 Caddy는 바꾸지 않아 Web 단계 전체는 다시 돌리지 않았다.

## 2026-12-14 Rust 백엔드 단일화 1.4 요청 컨텍스트와 역할 정책

성공 기준은 `ax_auth::context::resolve`가 TS `resolveRequestContext`와 같은 세션에서 같은 `actorId`와 같은 401/403을 내고, `ax_auth::policy`가 TS `policyForRole`/`projectEmployee`와 같은 결과를 내며, 입고 장부가 Next 내부 위임 없이 `context::resolve`로 동작해 `receipt-parity.mjs`가 통과하고, 요청마다 `correlationId`와 `x-request-id`가 하나의 값인 것이다.

- 두 provider 사용자 수(Step 1): 사용자 local DB(`ax-platform-pilot`)는 조회하지 않았다. 격리 DB(Compose 프로젝트 `ax-t14-db`, `pnpm migrate`, `pnpm boss-init`, `pnpm seed` 직후의 `ax_e2e`)에서 0명이었다(`output/task-1.4/two-provider-count.log`). seed는 credential 계정 11개만 만들고 local-oidc 계정은 SSO 로그인 때 생기므로, 실제 local DB 값은 소유자가 아래 읽기 전용 SQL로 직접 확인해야 한다.

  ```sql
  BEGIN READ ONLY;
  SELECT count(*) AS two_provider_users
  FROM (
    SELECT user_id FROM account
    WHERE provider_id IN ('local-oidc', 'credential')
    GROUP BY user_id
    HAVING count(DISTINCT provider_id) = 2
  ) AS linked;
  COMMIT;
  ```

- 의도된 동작 변경(spec D2): TS `packages/server/auth/context.ts`와 Rust 모두 업무 account를 `ORDER BY account.created_at, account.id`로 고른다. TS `getDesktopReviewer`가 `resolveRequestContext`를 쓰므로 Rust `/api/auth/device` 승인자 조회에도 같은 정렬을 넣었다.
- 같은 시험 데이터(`crates/auth/tests/fixtures/context-scenario.sql`)와 기대값(`context-cases.json`, 9건: 두 provider 사용자 3가지 정렬, 비활성, 지원하지 않는 범위, 업무 계정 없음 3가지, 없는 세션)을 TS `tests/integration/request-context.test.ts`와 Rust `crates/auth/tests/context.rs`가 함께 쓴다. TS 시험은 정렬 추가 전 3건 실패(`output/task-1.4/red-ts-context-full.log`), 추가 후 9건 통과. Rust도 정렬을 빼면 3건 모두 실패했다(`output/task-1.4/red-context-no-order.log`).
- 역할 정책: `pnpm exec tsx scripts/policy-vectors.mjs`가 역할 10개와 정책 없는 역할 1개의 권한/필드 권한, 사원 투영 44건(역할 11 x 화면/출력 x 행 2)과 급여 조회 감사 여부를 `crates/auth/tests/fixtures/policy-vectors.json`에 쓴다. `crates/auth/tests/policy.rs` 4건이 같음을 확인하고 `attendance.self` 파생 6개와 `chat.use`를 따로 검사한다.
- 입고 장부: `/api/internal/receipt-access` 호출과 `AUTHORITY_ORIGIN`을 지웠다. Rust가 TS 순서(요청 컨텍스트, page 검증, 업무 계정 재확인, `purchase.order.create`, 발주 조직 범위)와 메시지를 그대로 쓴다. page 검증은 JS `Number()`와 Zod 4 메시지를 맞췄다(44개 입력, Node에서 잰 값). DB 오류는 TS처럼 500 `INTERNAL`이고, 위임 실패용 503은 OpenAPI 계약에서 빠졌다(`pnpm api:generate`).
- correlationId(0.1 검토 이월): 공통 계층이 요청마다 UUID를 만들어 요청/응답 `x-request-id`, 추적 span `request_id`, `ApiProblem.correlation_id`, `Actor.correlation_id`에 같은 값을 쓴다. 클라이언트가 보낸 `x-request-id`는 덮어쓴다. `crates/kernel/tests/layers.rs`가 모든 오류 응답(패닉, 504, 503, 413, 422, 401, 403)에서 본문과 헤더가 같은지 보고, `request_span.rs`가 패닉 로그 줄의 span과 이벤트에 같은 값이 있는지 본다.
- 격리 Compose `ax-t14-parity`(`output/task-1.4/parity.log`, 종료 코드 0): purchasing e2e 4건으로 입고 행을 만든 뒤 `node tests/integration/receipt-parity.mjs` 15개 입력 통과(hr-admin 403, page 오류 422, 구매 담당자 1행). Caddy 경유 `/api/purchase-receipts` 401은 `X-AX-Upstream: rust`, 서버가 만든 `x-request-id`와 본문 `correlationId`가 같았고, `/api/internal/receipt-access`는 404였다. 프로젝트 자원과 이미지를 정리했다.
- `cargo test --workspace` 94건(auth 52, kernel 36, server 6), `pnpm check`(경계 477파일) 종료 코드 0, `pnpm test` 32개 파일 237건 통과.
- `scripts/test-clients.ps1 -Stage Web`(`output/task-1.4/test-clients-web.log`, 종료 코드 0): 격리 PostgreSQL 63개 파일 161건(새 `request-context.test.ts` 9건 포함), `test:api` 4개 파일 35건, Chromium 162건 통과.

## 2026-12-14 Rust 백엔드 단일화 1.5 공통 조회와 화면 인증 호출

성공 기준은 `/api/me`, `/api/runtime-config`, `/api/health/live`, `/api/health/ready`, `/api/desktop-reviewer`를 Rust(`crates/groupware`)가 Next와 같은 HTTP 계약으로 처리하고(`pnpm api:diff me` 차이 0), Caddy 전환 전후와 next 복귀 상태에서 `pnpm test:api`가 통과하며, 화면이 better-auth 클라이언트 없이 `apps/web/app/auth-client.ts`(fetch)로 로그인, SSO 시작, 로그아웃을 하는 것이다.

- 격리 Compose `ax-t15-dev`(검사 후 `down --volumes --remove-orphans`, 작업 이미지 제거). Next 기준선 `tests/api/me.test.ts` 16건 통과(기록 34건), Rust 구현 전 `AX_RECORD_SIDE=rust` 16건 모두 실패(404), 구현 후 16건 통과, `node scripts/api-diff.mjs me`: `next와 rust 기록 34건 일치`.
- `/api/me` permissions는 TS `policyForRole`의 Set 삽입 순서 그대로다(디자인 시스템 화면이 이 순서로 나열한다). `ax_auth::policy::ordered_permissions`가 이 순서를 만들고 `crates/auth/tests/policy.rs`가 역할 10개와 정책 없는 역할 1개의 TS 배열 순서와 같음을 확인한다. api-diff는 정렬 없이 비교한다(검토 1차 수정, 처음에는 api-diff에서 정렬했다).
- `auth-handoff.test.ts` 양방향 2건 추가(비활성 계정 `/api/me` 403, 갱신 시점 세션의 `/api/me`는 DB `expires_at`만 7일로 늘리고 Set-Cookie 없음). 구현 전 next에서 rust 방향 2건 404 실패, 구현 후 16건 통과.
- `ax_auth::context::desktop_reviewer`를 새로 두고 `/api/auth/device` 승인자 훅과 `/api/desktop-reviewer`가 함께 쓴다. `Config.file_root`(`FILE_ROOT`, 기본 `/data/files`)를 추가했다.
- Caddy `@rust`에 네 경로와 하위 경로를 넣었다(`node scripts/caddy-order.mjs` PASS). 전환 후 `pnpm test:api` 5개 파일 55건, next로 되돌린 상태 55건, 다시 rust 55건 통과. next 복귀 첫 실행은 `auth.test.ts` 기기 연결 2건이 429였다. `/device` 레이트리밋(300초 5회)이 test 컨테이너 IP 버킷이고 Caddy가 X-Forwarded-For를 덮어써 시험이 버킷을 나눌 수 없다. api 재시작(메모리 버킷 초기화) 후 통과했고, 새 스택에서 도는 Web 단계는 영향이 없다.
- e2e `session-handoff.spec.ts`: Caddy가 `/api/me`를 next로 보낼 때 로그인한 브라우저 세션을 저장(`AX_HANDOFF_PHASE=before`, 통과)하고 rust로 전환한 뒤 같은 세션으로 사원관리 24건과 같은 actorId를 확인(`after`, 통과). 평소 e2e에서는 건너뛴다.
- `cargo test --workspace` 104건(auth 52, groupware 9, kernel 37, server 6), `pnpm check`(경계 477파일) 종료 코드 0, `pnpm test` 33개 파일 245건 통과.
- `scripts/test-clients.ps1 -Stage Web`(`output/task-1.5/test-clients-web.log`, 종료 코드 0): 격리 PostgreSQL 63개 파일 161건, `test:api` 5개 파일 55건, Chromium 162건 통과와 1건 건너뜀(session-handoff). `-Stage Devices`(`output/task-1.5/test-clients-devices.log`, 종료 코드 0): WebView2 기기 코드/브라우저 SSO 승인, Windows 실창, 알림, 모바일, PWA 검사 통과.

## 2026-12-14 Rust 백엔드 단일화 2.1 멱등 명령, 감사, 버전

성공 기준은 Rust 커널 `command::run`이 TS `approvals/service.ts` `command()`와 같은 키(`actor_id, operation, request_id`), 같은 해시(sha256(JSON.stringify)), 같은 오류(409 `IDEMPOTENCY_KEY_REUSED`, 403 권한 변경)로 동작하고, 실패 감사가 롤백 뒤에도 남으며, TS 호출 지점에서 채집한 해시 입력 벡터를 Rust 직렬화가 바이트 단위로 재현하는 것이다.

- `crates/kernel/src/{command.rs,audit.rs,version.rs}`: `command::{stringify, digest, lookup, store, run}`, `audit::{AuditEvent, AuditOutcome, write, write_failure}`, `version::check`(409 `VERSION_CONFLICT`). `serde_json`에 `preserve_order`(Zod shape 순서 유지)와 `float_roundtrip`(JS `JSON.parse`와 같은 실수 반올림)을 켰고, 커진 `Value` 때문에 `ApiProblem.details`를 `Box`로 바꿨다(`pnpm api:check` 변화 없음).
- `scripts/command-vectors.mjs`: 0.2절 표의 command 경유 55개 호출 지점과 인라인 멱등 10개 모듈, benefits와 exports를 실제 Zod 스키마로 파싱해 해시 입력을 만들고 `crates/kernel/tests/fixtures/command-vectors/<모듈>.json`(27개 모듈, operation 137개, 사례 351개: 기본 164, optional 생략 71, null 57, 배열 반전 53, default 4, 대소문자 섞인 UUID 정렬 2)과 `json-vectors.json`(숫자, 이스케이프, 한글, 중첩 배열 8건)을 쓴다.
- `cargo test -p ax-kernel --test command`: 구현 전 `unresolved imports ax_kernel::audit, command, version`로 실패, 구현 후 12건 통과. 처음 구현에서 `123456789012345678901234`가 1ULP 다르게 읽혀 `float_roundtrip`을 켰다.
- `tests/api/command-handoff.test.ts`: 격리 Compose `ax-t21-web`(검사 후 `down --volumes --remove-orphans`, 작업 이미지 6개 제거)에서 Next 단독 기준 4건 통과(`projects.*` 재전송, Next끼리 동시 요청, 다른 본문 409, 저장 해시 = sha256(JSON.stringify(projectCommand.parse(body)))). Rust 쪽 8건과 Caddy 확인 1건은 `upstreams.json`에서 `/api/projects`가 rust일 때만 실행한다(Task 3.1). upstreams만 rust로 바꿔 돌리면 9건 모두 실패(rust 404)함을 확인했다. 전체 `pnpm test:api` 6개 파일 59건 통과, 9건 건너뜀.
- `cargo test --workspace --locked` 123건 통과, `pnpm check` 종료 코드 0, `pnpm test` 33개 파일 244건 통과. 공유 하네스, Caddy, Compose는 바꾸지 않아 `scripts/test-clients.ps1 -Stage Web`은 실행하지 않았다.
- 정정(검토 수정 2회 뒤 최종 상태): 위 123건, 4건/9건은 첫 구현 시점 값이다.
  - 요청 ID 원문 키: `command::{lookup, store, run}`의 `request_id`를 `&str`로 바꿔 TS처럼 원문(대소문자 그대로)을 키로 쓴다. 형식 검증은 `validate::is_uuid`(Zod `z.uuid()`와 같은 판정)로 HTTP 경계에서 한다.
  - garde 경로: `Valid<T>`가 오류 경로의 필드 이름을 camelCase로 바꿔 Zod 경로와 맞춘다(`orderLines[1].taxDetail.itemCode`).
  - 최종 `cargo test --workspace --locked` 128건 통과, `pnpm check` 종료 코드 0, `pnpm test` 33개 파일 244건 통과. 격리 `ax-t21-web2`의 `command-handoff.test.ts`는 5건 통과, 10건 건너뜀(전체 `pnpm test:api` 60건 통과, 10건 건너뜀).

## 2026-12-14 Rust 백엔드 단일화 2.2 재인가 쓰기 커널과 잠금

성공 기준은 `write::authorized_write`가 TS `approvalActor` + `approvalWrite`처럼 actor 잠금(`pg_advisory_xact_lock(hashtextextended(<actorId>, 0))`, TS와 같은 소문자 하이픈 UUID 문자열), `app_users` FOR SHARE 재조회, active/authz_version/현재 역할 정책 대조, 롤백 뒤 실패 감사(403/404 DENIED, 그 밖 FAILED)를 하고, 같은 키 동시 명령이 업무 함수를 한 번만 실행하며, `lock::sha256_key`가 TS 키 식과 같은 값을 내고, `lock-inventory.mjs`가 TS 잠금 목록과 Rust 대응을 대조하는 것이다.

- `crates/kernel/src/lock.rs`: `xact_text`(TS와 같은 SQL), `sha256_key`(SHA-256 앞 8바이트 signed BE). `crates/kernel/src/write.rs`: `RowLock`, `RolePolicy`, `reload`, `has`, `require_grant`, `authorized_write`. 역할 정책은 ax-auth 소유라 커널이 import하지 않고 호출 측이 `RolePolicy` 함수(`|role: &str| ax_auth::policy::for_role(role).permissions`)를 넘긴다. 재조회 Actor의 `permissions`는 현재 역할 정책이다.
- 계획 시그니처와 다른 점: `authorized_write`의 클로저는 `AsyncFnOnce(Tx, Actor)`가 아니라 `FnOnce(Tx, Actor) -> Future`다. rustc 1.100.1이 `Tx`(수명 인자 있음)를 받는 `AsyncFnOnce` 클로저의 Future를 Send로 증명하지 못해("implementation of `AsyncFnOnce` is not general enough") axum 핸들러에서 쓸 수 없기 때문이다. 같은 이유로 2.1 `command::run`(`AsyncFnOnce(&mut Tx)`)도 Send 문맥에서 컴파일되지 않는다(시험용 탐침으로 확인, 아래 판정 반영에서 해결). `reload`는 `RolePolicy` 인자를 더 받고, 오류 문구가 모듈마다 달라 `Option<Actor>`(없음/비활성은 `None`)를 돌려준다.
- `node scripts/lock-vectors.mjs`: employees/service.ts와 exports/processor.ts의 키 식에서 템플릿을 읽어 TS와 같은 `createHash(...).readBigInt64BE(0)`로 6개 벡터(일괄 편집, 대문자 요청 ID, 출력, 빈 문자열, 한글, `abc`)를 `crates/kernel/tests/fixtures/lock-vectors.json`에 썼다. 음수/양수 키를 모두 포함한다.
- `node scripts/lock-inventory.mjs`: 종료 코드 0. TS `pg_advisory*` 13곳(잠금 12, 출력 worker 해제 1), Rust `lock::` 1곳(`crates/kernel/src/write.rs` actor 잠금). `upstreams.json`에 `/api/maintenance`, `/api/sales/returns`를 rust로 임시 추가하면 maintenance, inventory, finance.period 3개 누락으로 종료 코드 1(`output/task-2.2/lock-inventory-red.log`, 파일은 원복).
- `cargo test -p ax-kernel --test write`: 구현 전 `unresolved imports ax_kernel::lock, ax_kernel::write`로 실패(`output/task-2.2/red-kernel.log`), 구현 후 13건 통과. actor 잠금 줄을 임시로 빼면 `actor_lock_uses_ts_actor_id_text`와 `concurrent_same_key_commands_run_business_once`(뒤 요청이 PK 위반 500) 2건이 실패했다(`output/task-2.2/red-no-lock.log`).
- 시험 내용: 다른 연결에서 TS SQL 그대로 `pg_try_advisory_xact_lock(hashtextextended(<id::text>, 0))`가 false(대문자 문자열은 다른 키), 같은 요청 ID 동시 `command::run` 2개는 업무 함수 1회와 같은 결과, 권한 버전 변경/비활성/계정 없음 403 "현재 업무 권한을 확인하세요.", 역할 변경과 세션 권한 없음 403 "이 작업을 수행할 권한이 없습니다.", 모두 DENIED 감사 1행(actor, correlation_id, action = operation, `[]`, `[]`, web). 클로저의 409/500은 FAILED, 404/403은 DENIED이고 업무 행과 트랜잭션 안 감사는 롤백된다. 같은 키 다른 본문 409는 FAILED.
- DB 시험은 격리 Compose `ax-t22-db`(`output/task-2.2/db-port.yaml`로 test-db 포트만 열고 Drizzle 마이그레이션 38개 적용)에서 실행했다. `.sqlx` 4개 추가.
- `cargo test --workspace --locked` 141건 통과(`output/task-2.2/cargo-test-workspace.log`), `pnpm check` 종료 코드 0, `pnpm test` 33개 파일 244건 통과. HTTP 경로, 하네스, Caddy, Compose는 바꾸지 않아 `test:api`와 `scripts/test-clients.ps1 -Stage Web`은 실행하지 않았다.

### 2.2 컨트롤러 판정 반영

- `command::run`을 소유권 전달로 바꿨다: `run(tx: Tx, actor, operation, request_id: &str, payload, changed_fields, f) -> (Tx, Result<Value, ApiProblem>)`, `f: FnOnce(Tx) -> Fut`, `Fut: Future<Output = (Tx, Result<Value, ApiProblem>)> + Send`. 전에는 `AsyncFnOnce(&mut Tx)`라 axum 핸들러(Send 필요)에서 컴파일되지 않았다. 2.1 커널 시험 3곳과 write.rs 시험을 새 형태로 고쳤다.
- `crates/kernel/tests/write.rs` `axum_handler_runs_authorized_command`: `Router`(`PgPool` 상태, `Extension<Actor>`)에 `authorized_write` 안에서 `command::run`을 부르는 핸들러를 등록하고 두 번 호출한다. 200, 같은 결과, 업무 행 1개다. 라우터 등록이 컴파일되는 것으로 Send를 증명한다.
- 접근 범위: TS `approvalActor`는 `app_users.data_scope`(제약 없는 varchar(20))를 그대로 통과시키고, 요청 시점 `contextFromRow`만 ALL/ORG/SELF 밖을 403으로 막는다. Rust `context::resolve`는 이미 TS와 같다(변경 없음). `write::reload`는 다섯 범위 밖 값을 막지 않고 새 `DataScope::Unsupported`로 넘긴다. 업무 코드의 문자열 비교처럼 어떤 알려진 범위와도 같지 않다. `unknown_data_scope_passes_through_like_ts`가 `REGION`, `org`, `ORG_TREE`, `CUSTOM`을 확인한다.
- 시험 먼저: 새 시그니처로 고친 시험은 구현 전 컴파일 실패(`output/task-2.2/fix1-red.log`), 구현 후 `--test write --test command` 15건, 15건 통과(`fix1-green.log`).
- 격리 `ax-t22-db`(Drizzle 마이그레이션 38개)에서 `cargo test --workspace --locked` 143건 통과(`fix1-cargo-test-workspace.log`), `pnpm check` 종료 코드 0, `pnpm test` 33개 파일 244건 통과, `node scripts/lock-inventory.mjs` 종료 코드 0. 검사 뒤 `down --volumes --remove-orphans`로 정리했다.
- 후속(검토 승인 뒤): `lock-inventory.mjs`는 Rust 주석을 지우고 잠금을 잡는 호출(`lock::xact_*`, `lock::session*`)만 대응으로 센다. `lock::sha256_key`는 키 계산이라 세지 않고, `let` 키 변수는 그 식을 잠금 인자로 본다. 헤더에 한계(actor 잠금은 커널에서 한 번 충족, `authorized_write` 없이 트랜잭션을 여는 모듈은 검토자가 확인)를 적었다. `tests/unit/lock-inventory.test.ts` 3건: 옛 규칙에서 주석과 `sha256_key`만 있는 사례가 실패(`output/task-2.2/fix2-red.log`), 고친 뒤 통과. `authorized_write`의 `required` 사용 규칙을 문서 주석에 적었다. `node scripts/lock-inventory.mjs` 종료 코드 0, `pnpm check` 종료 코드 0, `pnpm test` 34개 파일 247건 통과, `cargo test -p ax-kernel --test write` 15건 통과.

## 2026-12-14 Rust 백엔드 단일화 3.1 프로젝트(파일럿, ax-ops::projects)

성공 기준은 `/api/projects` GET(`projectsWorkspace`)과 POST(`applyProjectCommand`)를 Rust(`crates/ops`)가 Next와 같은 HTTP 계약으로 처리하고(`pnpm api:diff projects` 차이 0), `tests/api/projects.test.ts`가 Next, Rust 직접, Caddy 전환 뒤, next 복귀 상태에서 통과하며, `command-handoff.test.ts`의 Next와 Rust 인계 사례, `projects.spec.ts`, `lock-inventory.mjs`가 전환 뒤 통과하는 것이다.

- `tests/api/projects.test.ts`(15건): `tests/integration/projects.test.ts` 흐름을 `api.createUser` 계정(SALES_MANAGER 3명, PURCHASER 1명, ORG 범위, 1명은 다른 조직, ALL 범위 1명 추가)으로 옮겼다. 목록 응답을 기록 비교할 수 있게 시험 전용 조직 2개와 사원 4명을 만들고 끝나면 지운다. 조회 조건과 명령 본문의 Zod 422(기대값은 시험이 `projectCommand`/`projectQuery.safeParse`로 계산), 요청 출처 403, JSON 422, 401, 업무 오류 404/409/422 문구, 감사 결과(DENIED/FAILED/SUCCESS 건수), 30건 쪽 나눔, ALL 범위 분기, operation별 0.6 멱등 사례(공백 제거와 정의 밖 키는 같은 해시, 대소문자만 다른 UUID와 다른 본문은 409)를 넣었다. 원본 통합 시험은 TS 서비스를 직접 부르므로 그대로 둔다.
- 격리 Compose `ax-t31-dev`: Next 기준선 15건 통과(`output/task-3.1/next-run-1.log`), 구현 전 `AX_RECORD_SIDE=rust` 15건 모두 실패(`red-rust.log`), 구현 후 15건 통과(`rust-run-1.log`), `node scripts/api-diff.mjs projects`: `next와 rust 기록 114건 일치`(`api-diff.log`).
- `crates/ops`: `projects/{mod.rs,routes.rs,service.rs,dto.rs}`, SQL은 `projects/sql/{workspace,command}/*.sql` 12개(`query_file!` 한 파일 한 문장). 쓰기는 `write::authorized_write` 안에서 `scope`(`require_grant` 포함), ORG 조직 문자열 대조, `command::run` 순서다. 조회는 REPEATABLE READ에서 `write::reload(RowLock::None)` 뒤 범위, 조회 조건 순서다.
- `dto.rs`: Zod 4 판정과 메시지를 직접 구현했다(커널 `Valid<T>`는 인증 전에 본문을 검사하고 garde 메시지가 Zod와 달라 쓰지 않았다). `hash_input`은 parse 결과의 serde 직렬화(키 순서 = Zod shape 순서)다. `cargo test -p ax-ops` 4건: 구현 전 4건 실패(`red-ops.log`), 구현 후 통과. 커밋된 벡터와 `command-vectors.mjs projects`로 다시 만든 벡터 모두 바이트 단위로 같다(재생성 파일은 번호만 달라 되돌렸다).
- 커널: `write::RowLock::None`(TS `approvalActor(tx, ctx)` 조회 경로, 잠금 없음) 추가. `reload_without_lock_does_not_wait_for_row_lock` 시험을 먼저 써 컴파일 실패를 확인했다(`red-kernel.log`). `.sqlx` 13개 추가.
- Caddy `@rust path`에 `/api/projects`(정확 경로만), `upstreams.json` rust. `caddy adapt` 종료 코드 0, `node scripts/caddy-order.mjs` PASS. 전환 뒤 Caddy 경유 `projects.test.ts` + `command-handoff.test.ts` 30건 통과(인계 rust 사례 10건 포함, 건너뜀 0). next 복귀 상태 20건 통과, 10건 건너뜀, 다시 rust. `pnpm e2e tests/e2e/projects.spec.ts` 1건 통과. `node scripts/lock-inventory.mjs` PASS.
- 검사 뒤 `ax-t31-dev`를 `down --volumes --remove-orphans`로 정리하고 작업 이미지 6개를 지웠다.
- `cargo test --workspace --locked` 147건 통과(`cargo-test-workspace.log`), `pnpm check` 종료 코드 0(경계 477파일), `pnpm test` 34개 파일 247건 통과.
- `scripts/test-clients.ps1 -Stage Web` 1차(`test-clients-web.log`, 종료 코드 1): 격리 PostgreSQL 63개 파일 161건, `test:api` 7개 파일 85건 통과, Chromium 161건 통과, 1건 실패, 1건 건너뜀. 실패는 `nonconformance.spec.ts`의 1440px 품목 셀 말줄임 검사(`NC-F-903a0946 / 부적합 완성품`의 scrollWidth)로, 무작위 접미사 글자 폭에 따라 달라지는 화면 검사이고 이번 변경(`/api/projects`)과 경로가 겹치지 않는다. 2차(`test-clients-web-2.log`, 종료 코드 0): 63개 파일 161건, `test:api` 7개 파일 85건, Chromium 162건 통과, 1건 건너뜀(session-handoff). 2차는 작업 상태 행 버전 증가를 `checked_add`로 바꾼 뒤의 코드다.

### 3.1 검토 수정 1차

- 커널로 올렸다(동작 변경 없음): `http::{assert_json, read_json_or_null}`(413, UTF-8 BOM 제거 포함, TS와 다른 입력은 모듈 문서 한 곳에 적었다: `1e400`, 짝 없는 서로게이트, 잘못된 UTF-8, 128단계 이상 중첩은 null 본문 422, 2 MiB 초과는 413), `validate::{Fields, received, expect_object, js_trim, js_number, is_iso_date}`(Zod 필드 빌더: string, uuid, optional_uuid, trimmed, pattern, iso_date, one_of, int, checked_int), `write::approval_actor`(무잠금 재조회와 권한 버전 403), `db::db_error`(pub). `JsonBody`는 `assert_json`을 쓴다. ax-server `receipts.rs`의 `js_number` 복사본을 지우고 커널 것을 쓴다. `RowLock::None`은 `RowLock::Unlocked`로 바꿨다.
- projects 쓰기 `authorized_write`의 `required`를 `&[Permission::ProjectsManage]`로 채웠다(조회 `scope`의 `require_grant`는 그대로). 상태, 문구, DENIED 감사는 기존 HTTP 시험(원본 흐름 감사 건수 포함)으로 같음을 확인했다.
- OpenAPI: projects(`projectsWorkspace`, `applyProjectCommand`)와 Task 1.5 me 라우트(`/api/me`, `/api/runtime-config`, `/api/desktop-reviewer`, `/api/health/live`, `/api/health/ready`)를 `utoipa::path` + `routes!`로 등록하고 ax-server `modules()`가 `Contract`에 합친다. `/openapi.json` 응답과 `packages/api-client/openapi.json`이 같다. 스키마 타입과 핸들러의 문서 주석은 계약에 설명이 들어가지 않도록 일반 주석으로 바꿨다(ApiProblem 관례).
- `tests/api/projects.test.ts` 17건(2건 추가, 1건 보강): SELF 범위 조회와 쓰기의 조직 권한 403(쓰기는 DENIED 감사 1건), 깨진 JSON 본문의 null Zod 422, BOM이 붙은 본문 200. 하네스에 원문 본문 `RawBody`를 더했다(기록은 `{ raw }`). 조회 경로 권한 버전 403은 두 조회 사이에 버전이 바뀔 때만 나와 HTTP로 결정적으로 재현할 수 없어 커널 `approval_actor_reloads_without_lock_and_checks_authz_version`으로 시험했다.
- 커널 단위 시험 13건 추가(`tests/validate.rs` 8, `tests/http.rs` 4, `tests/write.rs` 1).
- 격리 `ax-t31-dev`: Next(Caddy 임시 next) 17건, Rust 직접 17건 통과, `api-diff projects` 119건 일치. Caddy 경유 전체 `pnpm test:api` 7개 파일 87건 통과(projects 17, command-handoff 15, 건너뜀 0). `pnpm e2e tests/e2e/projects.spec.ts` 1건 통과.
- `cargo test --workspace --locked` 155건 통과(`fix1-cargo-test-workspace.log`. 3.1 본문의 147건은 잘못 센 값이고 같은 방식으로 다시 세면 142건이다), `pnpm check` 종료 코드 0, `pnpm api:check` 종료 코드 0, `pnpm test` 34개 파일 247건 통과, `node scripts/lock-inventory.mjs` PASS. Caddy와 Compose는 바꾸지 않아 Web 단계는 다시 돌리지 않았다.

## 2026-12-15 Task 3.2 감사 조회 (ax-groupware::audit)

성공 기준은 `GET /api/audit`를 Rust(`crates/groupware/src/audit`)가 Next와 같은 HTTP 계약으로 처리하고(`pnpm api:diff audit` 차이 0), `tests/api/audit.test.ts`가 Next, Rust 직접, Caddy 전환 뒤에 모두 통과하는 것이다.

- `tests/api/audit.test.ts`(12건): 401, audit.read 없음 403 "감사 기록 권한이 없습니다", 조직 범위 403 "감사 기록은 전사 범위 계정만 조회할 수 있습니다"(권한이 범위보다 먼저), 전체 열 camelCase 키와 값 형식, 100행 최신순, 포함 경계와 밀리초 절삭, 오프셋 없는 옛 형식, 잘못된 from/to는 500 INTERNAL. audit_events는 추가만 되는 표라 고정 id와 2001, 2002년 고정 시각의 행을 넣고 항상 그 범위를 감싸 조회한다(다른 시험의 감사 행과 섞이지 않는다).
- 잘못된 from/to는 `new Date(...)`가 Invalid Date가 되어 drizzle이 던진 RangeError를 errorResponse가 500 INTERNAL로 바꾼다. Next 기준선(`next-run-1.log`)에서 12건 통과로 고정했다.
- `js_date.rs`: V8 `new Date(string)` 중 ES 날짜 시간 문자열(연장 연도, 날짜 뒤 Z, 2월 31일 같은 일 넘김, 24시, 밀리초 밖 자리 절삭, 범위 8.64e15)과 옛 형식 `Y-M-D`, `Y/M/D`, `Y.M.D`, `M/D/Y`, `Y-M`(+ 시각, Z/GMT/UTC/오프셋)을 재현한다. 값은 `TZ=UTC node`로 잰 표(`output/task-3.2/js-dates.txt`)와 단위 시험으로 대조한다. 월 이름, 요일, AM/PM, 괄호 주석 같은 나머지 옛 형식은 지원하지 않아 Invalid Date(500)로 본다. 오프셋 없는 시각은 컨테이너 시간대 UTC로 읽는다.
- `service.rs`: `actor.permissions`의 audit.read, `data_scope == All` 판정(TS `can`, `ctx.dataScope`). 경계 문자열은 JS `toISOString` 형식으로 만들어 `$1::text::timestamptz`로 비교한다(drizzle이 보내는 값과 같다). 시각 열은 SQL `to_char`로 UTC 밀리초 3자리 문자열로 낸다.
- SQL `audit/sql/list.sql` 1개(`query_file_as!`), `.sqlx` 1개. OpenAPI `listAuditEvents`, 스키마 `AuditEvents`, `AuditEvent`를 등록해 `packages/api-client`를 다시 만들었다(`pnpm api:generate`, `pnpm api:check` 통과).
- 격리 Compose `ax-t32-dev`: Next 기준선 12건, 구현 전 `AX_RECORD_SIDE=rust` 12건 모두 실패(`red-rust.log`), 구현 후 Rust 직접 12건 통과(`rust-run-1.log`), `node scripts/api-diff.mjs audit`: `next와 rust 기록 55건 일치`(`api-diff.log`).
- Caddy `@rust path`에 `/api/audit`(정확 경로), `upstreams.json` rust. `node scripts/caddy-order.mjs` PASS. 전환 뒤 Caddy 경유 `audit.test.ts` + `me.test.ts` 28건 통과, `pnpm e2e tests/e2e/audit-layout.spec.ts tests/e2e/auth-and-workspace.spec.ts` 7건 통과, Caddy 경유 전체 `pnpm test:api` 8개 파일 99건 통과. next 복귀(Caddyfile, upstreams next)에서 `audit.test.ts` 12건 통과한 뒤 rust로 되돌렸다. 쓰기 operation이 없어 `command-handoff.test.ts`에 더한 것은 없다.
- `cargo test --workspace --locked` 162건 통과, `pnpm check` 종료 코드 0(api:check 포함), `pnpm test` 34개 파일 247건 통과, `node scripts/lock-inventory.mjs` PASS. 429 레이트리밋은 나오지 않았다.

## 2026-12-15 Task 3.3 홈, 내 정보와 읽기 선행 이식 (ax-groupware::home)

성공 기준은 `GET /api/home`, `GET|PUT /api/home/mode`, `GET /api/my-profile`, `GET /api/my-profile/view`를 Rust(`crates/groupware/src/home`)가 Next와 같은 HTTP 계약으로 처리하고(`pnpm api:diff home` 차이 0), `tests/api/home.test.ts`가 Next, Rust 직접, Caddy 전환 뒤에 모두 통과하는 것이다.

- `tests/api/home.test.ts`(17건): 화면 방식 조회와 저장, Zod strictObject 422(빠진 값, 잘못된 값, 모르는 키, 깨진 JSON), 다른 Origin 403, JSON 아닌 Content-Type, 익명 401, BOM 본문, 역할별 `/api/home` 모양(급여 열 권한, 법인 키 없음), 결재 대기 미리보기 3건 순서, readSection 실패(검토자 결재 행과 사원 초안을 280000년으로 두어 `failed.approvals`, `failed.education`이 true이고 data가 null), 비활성 계정 5개 경로 403, `/api/my-profile` 본인과 권한 없는 역할 403, `/api/my-profile/view` 프로필 요약. 서비스 수준 403 "업무 계정 정보가 변경되었습니다"는 요청 사이 경쟁이 있어야 나와 HTTP로 재현하지 않는다(시험 머리 주석).
- 새 crate `ax-org`(`organization::overview`, Directory와 SelfOnly), `ax-approval`(`approvals::list`, `education::latest_draft`), `ax-auth::accounts`(`home_mode`, `set_home_mode`). 의존은 kernel < auth < org < approval, groupware는 org, approval을 쓴다. 법인 배정은 `(now() AT TIME ZONE $2)::date`에 TS `businessTimeZone`과 같은 `ax_kernel::time::BUSINESS_TIME_ZONE`("Asia/Seoul")을 묶는다. 조회는 TS처럼 REPEATABLE READ READ ONLY 트랜잭션과 잠금 없는 재조회(`write::reload` Unlocked, `write::approval_actor`)를 쓴다.
- 커널: `validate::Fields::strict`(Zod 4 모르는 키 이슈를 필드 이슈 뒤, JS 키 순서로), `time::js_iso_string`(JS `toISOString`, 범위 8.64e15 밖은 None, 홈은 500), `time::BUSINESS_TIME_ZONE`. 기대값은 Node와 Zod로 잰 값이다.
- Rust 통합 시험: `crates/org/tests/overview.rs` 4건(본인 보기, Asia/Seoul 오늘 시작 법인 포함과 내일, 취소 제외, 관리 목록 정렬과 ALL 범위 조건, emp.read 403), `crates/approval/tests/read.rs` 5건(대기와 처리 결재함, 20건 페이지와 hasNext, 다른 조직 결재 단계 제외, 내 신청 유형, 403 문구, 280000년 500, 제출된 초안 제외). 시간대 바인드를 "UTC"로 바꾸면 `corporation_is_latest_active_assignment_on_business_date`가 실패하는 것을 확인하고 되돌렸다(`output/task-3.3/mutation-tz.log`).
- D9: `apps/web/app/home/loadWorkspaceHome.ts`, `apps/web/app/my-profile/loadMyProfile.ts`를 `apps/web/app/loadApi.ts`(쿠키와 authorization 전달, `AX_API_ORIGIN`, 없으면 개발 `http://127.0.0.1:3391`, 운영 `http://api:8081`) fetch로 바꾸고 `WorkspaceHome`, `MyProfile` 타입을 `packages/contracts/home.ts`, `packages/contracts/my-profile.ts`로 옮겼다. 컨테이너에서 web:3000의 `/`, `/?system=hr`, `/my-profile`을 세 계정과 익명으로 확인했다(`output/task-3.3/d9-check.log`, 익명은 307 /login).
- SQL 12개(`query_file!` 계열), `.sqlx` 12개. OpenAPI `homeWorkspace`, `homeMode`, `updateHomeMode`, `myProfileSelf`, `myProfileView`(태그 home)를 등록해 `packages/api-client`를 다시 만들었다(`pnpm api:generate`, `pnpm api:check` 통과).
- 격리 Compose `ax-t33-dev`: Next 기준선 17건 3회 통과, 구현 전 `AX_RECORD_SIDE=rust` 17건 모두 실패(`red-rust.log`), 구현 후 Rust 직접 17건 통과(`rust-run-1.log`, `rust-run-2.log`), `node scripts/api-diff.mjs home`: `home: next와 rust 기록 59건 일치`(`api-diff.log`, `api-diff-2.log`).
- Caddy `@rust path`에 `/api/home /api/home/* /api/my-profile /api/my-profile/*`, `upstreams.json` rust. `node scripts/caddy-order.mjs` PASS, `caddy adapt` 종료 코드 0. 전환 뒤 네 경로 모두 `x-ax-upstream: rust`(`upstream-check.log`), Caddy 경유 `home.test.ts` + `me.test.ts` 33건 통과, `pnpm e2e tests/e2e/home.spec.ts tests/e2e/hr-shortcuts.spec.ts tests/e2e/groupware-entry.spec.ts tests/e2e/profile-nav.spec.ts` 11건 통과, Caddy 경유 전체 `pnpm test:api` 9개 파일 116건 통과. 첫 전체 실행은 로그인 레이트리밋 429로 auth 시험 7건이 실패해(`test-api-all-429.log`) api 컨테이너를 재시작하고 다시 돌렸다. next 복귀(Caddyfile, upstreams next)에서 `home.test.ts` 17건 통과한 뒤 rust로 되돌렸다. `PUT /api/home/mode`는 app_users 단일 UPDATE라 command_results operation이 없어 `command-handoff.test.ts`에 더한 것은 없다.
- `cargo test --workspace --locked` 173건 통과, `pnpm check` 종료 코드 0(check:rust, api:check 포함, 아키텍처 경계 479개 파일), `pnpm test` 34개 파일 247건 통과, `node scripts/lock-inventory.mjs` PASS.

### Task 3.3 검토 수정 1차

- 접수 번호는 `ax_kernel::rules::document_number(DocumentKind::ApprovalReceipt, n)`을 쓴다(중복 함수 삭제, 출력 같음). 권한 판정은 `ax_auth::policy::can`으로 바꿨다(동작 같음).
- `crates/auth/tests/accounts.rs` 3건(원본 home-mode.test.ts:50-57 이식): 정상 계정 읽기, 쓰기 성공, 비활성 계정과 권한 버전이 오른 계정은 읽기, 쓰기 모두 403 "업무 계정 정보가 변경되었습니다"이고 home_mode는 그대로다. 변이 확인: `home_mode.sql`, `set_home_mode.sql`의 `authz_version = $2`, `active = 1`을 각각 항상 참으로 바꾼 4가지 모두 시험 1건이 실패하고, 되돌리면 3건 통과한다(`output/task-3.3/fix1-mutation-accounts.log`). `query_file!`은 SQL 파일만 바뀌면 다시 컴파일하지 않아 변이마다 `accounts.rs`를 touch했다.
- 시스템 홈: `GET /api/home/system`(Next `apps/web/app/api/home/system/route.ts`가 `workspaceHome(ctx, false)`, Rust `homeSystemWorkspace`)은 결재 목록을 부르지 않는다. `/?system=` 로더가 이 경로를 쓴다. `AX_API_ORIGIN`이 빈 문자열이면 기본 주소를 쓴다. `home.test.ts`는 18건(시스템 홈 대조 1건 추가, 깨진 결재 행에서도 시스템 홈은 `failed.approvals=false`, 401과 비활성 403 경로 추가). 같은 제출 시각 결재의 id를 접수 번호로 고정해 실행마다 순서가 같게 했다(고정 전 api-diff가 이 두 행 순서로 8건 달랐다).
- `compose.groupware.yaml`: `api`에 demo 환경(OIDC_ISSUER `http://oidc.localhost:8188/default`)을 주고 `web`이 `api`에 `service_started`로 의존한다(api에 healthcheck가 없다). `docker compose -f compose.yaml -f compose.groupware.yaml --profile local config`에서 api OIDC_ISSUER가 수정 전 `http://host.docker.internal:8090/default`, 수정 후 demo issuer다. 격리 프로젝트 `ax-t33-gw`(이미지 이름 바꿈, 호스트 포트 없음)로 기동해 SSO 계정 org-manager, hr-admin, education-reviewer로 로그인한 뒤 `/api/home`, `/api/my-profile/view` 200, 웹 `/` 200(접근 불가 화면 아님)을 확인했다. 같은 스택에서 수정 전 환경의 api는 같은 세션에 403 "업무 계정이 없습니다"였다(`fix1-gw-sso-check.log`). 확인 뒤 `down --volumes --remove-orphans`.
- `crates/server/Dockerfile`이 새 crate(`crates/approval`, `crates/org`)를 복사하지 않아 운영 이미지 빌드가 workspace member 누락으로 실패할 수 있었다. 두 COPY를 더하고 위 기동에서 이 Dockerfile로 release 빌드가 성공했다.
- 검사: `cargo test -p ax-auth -p ax-approval -p ax-groupware -p ax-org` 75건 통과, `cargo test --workspace --locked` 176건 통과, `pnpm check` 0(아키텍처 480개 파일), `pnpm test` 34개 파일 247건, `home.test.ts` Next 18건, Rust 직접 18건 2회, `node scripts/api-diff.mjs home`: `home: next와 rust 기록 68건 일치`(Rust 2회 모두), Caddy 경유 home + me 34건, 전체 `pnpm test:api` 9개 파일 117건, e2e 4 spec 11건, `node scripts/lock-inventory.mjs` PASS. 로그인 레이트리밋 429가 두 번 나와(전체 test:api 1건, Rust 직접 1회) api 컨테이너를 재시작하고 다시 돌렸다.

## 2026-12-15 Task 3.4 파일과 사원 단건 읽기 선행 이식 (ax-groupware::files)

성공 기준은 `GET|POST /api/employees/[id]/files`, `GET /api/files/[id]/content`, `DELETE /api/files/[id]`를 Rust(`crates/groupware/src/files`)가 Next와 같은 HTTP 계약으로 처리하는 것이다. `pnpm api:diff files`는 차이가 0이어야 하고 내려받기는 바이트 sha256으로 비교한다. `tests/api/files.test.ts`는 Next, Rust 직접, Caddy 전환 뒤에 모두 통과해야 한다.

- `tests/api/files.test.ts`(13건)는 다음을 확인한다.
  - 익명 401과 다른 Origin 403의 순서, 권한별 403 문구 4개.
  - 422: multipart가 아닌 요청, `multipart/form-data`에 `;`가 없는 요청, `file` 항목이 없거나 문자열인 요청("파일을 선택하세요").
  - 500: 깨진 multipart, 빈 본문, boundary 없음. Node 24.21 `formData()`와 같다.
  - 413 FILE_TOO_LARGE: 본문 5 MiB + 32 KiB 초과, 파일 5 MiB + 1, 빈 파일. 없는 사원은 크기보다 404가 먼저다.
  - 확장자, MIME, magic byte 검사, 200자 자르기.
  - 고정 시험 파일 면제와 그 밖의 격리.
  - DB 행, object_key, 디스크 0600, 링크 수 1, 임시 파일 없음.
  - 목록, 내려받기 헤더(`filename*=UTF-8''` encodeURIComponent, nosniff).
  - `file.download STARTED`, `file.upload`, `file.delete`, `employee.sensitive_read` 감사.
  - 격리와 만료된 면제 파일의 내려받기 403.
  - 삭제 DELETE_PENDING과 다시 삭제.
  - 파일명 정제, 행 범위 404와 403, EXPORT 첨부 404.
  - uuid가 아닌 경로 id 500. 대문자, 중괄호, 하이픈 없는 id는 200이다.
  - 감사 트리거로 row_version을 올렸을 때 409 CONFLICT "파일 상태가 변경됐습니다. 다시 시도하세요".
  - Caddy에서 `GET /api/employees/<id>`가 next로 간다.
- `tests/api/harness.ts`는 Buffer 본문을 `{bytes, sha256}`로 기록하고, `^`로 시작하는 `upstreams.json` 키를 정규식으로 본다.
- `ax-org::employees`에 다음을 추가했다.
  - `get_employee(pool, actor, id, for_export)`: 투영하고, 급여 읽기 권한이 있으면 호출마다 `employee.sensitive_read` 감사를 남긴다.
  - `scope_filter`, `read_scope`.
  - `current_salary_sql()`: basis.ts:9-17 조각, `$tz` 바인드.
- `ax-groupware::files`에 다음을 추가했다.
  - 목록, 업로드, 내려받기, 삭제.
  - 삭제는 읽은 `row_version` 조건 UPDATE이고 0행이면 409다. advisory lock과 command_results는 쓰지 않는다.
  - `apply_scan_result(pool, id, ScanVerdict)`.
  - 경로 id는 Postgres `uuid_in`과 같은 형식만 받는다. 그 밖의 id는 TS 순서(권한, 범위) 뒤 500이다.
- `ax-groupware::storage::FsStorage`는 다음을 한다.
  - put은 키 검사, 표식 검사, `create_new` 0600 임시 파일, sha256, 크기 검사, 표식 재검사, 하드 링크 게시 순서다. 임시 파일은 언제나 지운다.
  - get, delete를 제공한다. delete는 ENOENT를 무시한다.
  - `new_object_key`를 제공한다.
- 커널을 다음과 같이 바꿨다.
  - `BoundedMultipart`는 part 머리글을 undici 7.29.1 `formData()`처럼 읽는다. filename*가 filename보다 우선하고, 따옴표 값은 %0A, %0D, %22만 풀고, type은 소문자로 바꾸며 범위 밖 바이트가 있으면 빈 문자열이다. 기대값은 Node 24.21로 쟀다(`output/task-3.4/formdata-vectors.log`).
  - `AuditOutcome::Started`를 더했다.
  - `layers::upload`는 응답 뒤 남은 요청 본문을 업로드 시간 한도 안에서 버리며 읽는다. 첫 Caddy 경유 실행에서 Content-Length 초과 413 요청이 502였다(`caddy-rust-run.log`). Caddy 로그는 `write: broken pipe`였다. hyper가 읽지 않은 본문을 두고 연결을 닫았기 때문이다. Node http 서버는 남은 본문을 버리며 읽는다. 시험 `early_rejection_drains_the_rest_of_the_upload_body`는 수정 전 401에서 0바이트를 읽어 실패했고(`red-drain.log`), 수정 뒤 401, 403, 413 모두 본문 끝까지 읽어 통과했다.
- 서버 연결과 계약:
  - 업로드 라우터(`ax_groupware::upload_router`, `layers::upload` 5 MiB + 32 KiB, 30초 503)는 `layers::standard` 밖에서 합치므로 2 MiB 한도와 504를 받지 않는다. 계약은 두 라우터를 합친 것이다.
  - OpenAPI는 `listEmployeeFiles`, `uploadEmployeeFile`, `downloadEmployeeFile`, `deleteEmployeeFile`(태그 files)이다.
- SQL 6개(`query_file!` 계열), `.sqlx` 6개.
- Rust 시험:
  - `crates/groupware/tests/storage.rs`는 Windows에서 7건 통과했다. `rust:1.100-bookworm` 컨테이너(Linux)에서는 unix 전용 0600, 링크 수 1, 심볼릭 링크 거절 3건을 더해 10건 통과했다(`linux-storage-test.log`).
  - `crates/groupware/tests/files_scan.rs` 2건은 CLEAN, FAILED, INFECTED 결과, 다시 부름, 삭제 뒤, 면제, 없는 id를 확인한다.
  - 단위 시험: pg_uuid, sanitize, encodeURIComponent(Node 값).
  - 커널 layers는 16건이다.
- 격리 Compose `ax-t34-dev` 결과:
  - Next 기준선 13건 2회 통과(`next-run-5.log`, `next-run-6.log`).
  - 구현 전 Rust는 12건 실패(`red-rust.log`).
  - Rust 직접 13건 2회 통과(`rust-run-1.log`, `rust-run-2.log`).
  - `node scripts/api-diff.mjs files`: `files: next와 rust 기록 84건 일치`(`api-diff.log`, `api-diff-2.log`).
- Caddy 전환:
  - `@rust path`에 `/api/files/*`를 넣었다. 같은 `route` 안 rust 프록시 뒤에 `@rust_re path_regexp ^/api/employees/[^/]+/files$` 프록시를 두었다(Task 4.3에서 지운다). `upstreams.json`도 바꿨다.
  - `scripts/caddy-order.mjs`는 마지막 next 앞의 rust 프록시를 여러 개 받고, 각 프록시에 path 또는 path_regexp가 있어야 한다. 수정 전에는 새 Caddyfile에서 실패했다. 수정 뒤 PASS이고 `caddy adapt` 종료 코드는 0이다.
  - 업로드, 목록, 내려받기, 삭제는 `x-ax-upstream: rust`, `GET /api/employees/<id>`는 next다(`upstream-check.log`).
  - Caddy 경유 `files.test.ts` 13건 통과(`caddy-rust-run-2.log`).
  - `pnpm e2e tests/e2e/workspace-system.spec.ts` 4건 통과. 이 spec은 첨부 목록을 `page.route`로 흉내 낸다.
  - Caddy 경유 전체 `pnpm test:api` 10개 파일 130건 통과.
  - next 복귀(Caddyfile, upstreams를 직전 커밋으로)에서 `files.test.ts` 13건이 통과했고, 그 뒤 rust로 되돌렸다.
- `cargo test --workspace --locked` 193건 통과. `pnpm check` 종료 코드 0(check:rust, api:check 포함, 아키텍처 480개 파일). `pnpm test` 34개 파일 247건 통과. `node scripts/lock-inventory.mjs` PASS.
- 남은 차이:
  - Next는 내려받기에 Content-Length 없이 chunked로 보낸다. Rust는 brief대로 Content-Length를 보낸다. api:diff는 이 헤더를 비교하지 않는다.
  - `file.upload` 감사 대상은 경로 id 원문이고 `employee.sensitive_read`는 정규화된 uuid다. 대문자나 중괄호 id일 때만 문자열이 다르다.
  - multipart `Content-Transfer-Encoding`과 중복 Content-Disposition, 깨진 본문의 세부 분할은 undici와 다를 수 있다.

### Task 3.4 검토 수정 1차

- 업로드 본문 drain
  - 응답은 바로 보낸다. 핸들러가 다 읽지 않은 본문은 배경 작업이 읽는다. 한도는 이미 읽은 것을 포함해 5 MiB + 32 KiB(조각 단위)와 5초다. 그 뒤 본문을 버리고 hyper가 연결을 닫는다. 이전에는 인증 전 거절에도 최대 30초 동안 끝까지 읽은 뒤 응답했다.
  - 커널 시험:
    - 한도 안 5 MiB 본문의 401과 403: 응답 뒤 끝까지 읽는다.
    - 익명 401에 끝없는 본문: 1초 안에 응답하고 한도까지만 읽는다.
    - Content-Length 초과 413: 한도까지만 읽는다.
    - 멈춘 본문: 5초 뒤 버린다.
  - 수정 전 구현에서 4건이 실패했다. 끝없는 본문 시험은 끝나지 않아 실행을 멈췄다(`output/task-3.4/fix1-red-kernel.log`).
  - Caddy 경유 익명 업로드(4, 6, 20 MiB, 각 3회)는 모두 2-11 ms에 401이었다. Caddy 오류 로그는 0이었다(`fix1-oversize-probe.log`). 한도를 넘는 본문은 잘리므로 앞단이 502를 낼 수 있지만, 이 측정에서는 나오지 않았다.
- 업로드 시간 한도 범위
  - TS route.ts:29-37처럼 `BoundedMultipart`가 본문을 읽기 시작할 때부터 30초를 센다(`deadline`). 본문 읽기는 503 RETRY다.
  - 저장의 쓰기 단계는 `FsStorage::put_until`(fs.ts:93-98 `pipeline` signal)로 `TimedOut`, 500이다.
  - 인증, insert, 감사는 한도 밖이다. 계층 전체를 감싸던 30초 timeout은 뺐다.
  - 저장, insert, insert 실패 뒤 객체 삭제는 `layers::spawn_in_request`(요청 ID 유지)로 따로 실행한다. 그래서 요청이 끊겨도 끝까지 하고 고아 객체를 남기지 않는다.
  - `crates/groupware/tests/files_upload.rs`: insert에 1초 트리거를 걸고, 진행 중에 요청을 abort한다. 수정 전에는 객체가 남고 행이 0이었다(`fix1-red-cancel.log`). 수정 뒤에는 객체 하나에 행 하나다.
  - 커널 시험: 본문 뒤 31초 처리는 200이다. 한도는 본문 읽기부터 30초다.
- multipart `Content-Transfer-Encoding`
  - undici 7.30.1(Node 24.22.1)처럼 마지막 머리글 값의 앞뒤 공백, 탭을 뺀 값이 정확히 `base64`인 part를 Node `Buffer.from(text, "base64")` 규칙으로 푼다. 잘못된 문자는 건너뛰고, `=`에서 멈추고, URL-safe를 받고, 끝 묶음을 처리한다.
  - quoted-printable, 7bit, 대문자 `BASE64` 등은 TS처럼 원문 그대로다. 커널 시험 30개 벡터는 Node로 잰 값이다.
  - 남은 차이: 콜론 앞 공백(`Content-Transfer-Encoding :base64`)과 VT 같은 제어 문자가 든 머리글은 multer(httparse)가 거절해 500이다. undici는 받는다.
- `files.test.ts` 15건(+2): base64 PNG 201(면제, sha256과 내려받기 바이트가 고정 시험 파일과 같다), quoted-printable PDF 원문 201, `BASE64` 422. 한도 안 5 MiB 본문의 익명 401, 다른 출처 403, 권한 없는 403을 3회 되풀이한다.
- `tests/api/upstreams.json`: `/api/files` 키를 `^/api/files/`로 바꿨다. Caddy는 `/api/files/*`만 rust로 보낸다.
- 결과
  - Next 기준선(Caddy를 `6e5f5d2`로 잠시 되돌림): 15건 2회 통과.
  - Rust 직접: 15건 2회 통과. `node scripts/api-diff.mjs files`: `files: next와 rust 기록 99건 일치`(2회).
  - Caddy 경유: 15건 3회 통과, 502는 0. 3회차 첫 시도는 로그인 429였다. api 컨테이너를 재시작하고 다시 돌렸다(`fix1-caddy-run-3-429.log`).
  - Upstream은 업로드, 목록, 내려받기, 삭제가 rust, `GET /api/employees/<id>`가 next다.
  - Caddy 경유 전체 `pnpm test:api`: 10개 파일 132건 통과. `pnpm e2e tests/e2e/workspace-system.spec.ts`: 4건 통과.
  - `cargo test -p ax-kernel -p ax-groupware -p ax-org` 통과(커널 layers 22건, storage 8건, files_upload 1건, files_scan 2건). Linux 컨테이너 storage: 11건 통과.
  - `cargo test --workspace --locked`: 201건 통과. `pnpm check`: 종료 코드 0(아키텍처 480개 파일).
  - `pnpm test`: 34개 파일 247건 통과. `node scripts/lock-inventory.mjs`: PASS. `scripts/test-clients.ps1 -Stage Web`은 코디네이터가 맡아 돌리지 않았다.

## 2026-12-15 Task 3.5 메일 이관 (ax-groupware::mail)

- 경로: `GET /api/mail`, `POST /api/mail`, `POST /api/mail/open`. TS `packages/server/mail/{service.ts,account.ts,imap.ts}`와 두 route의 순서를 그대로 옮겼다.
  - 보내기: `mailCompose.parse`(422), `mailAccount`(403/503), 한 트랜잭션에서 actor advisory 잠금, `app_users` FOR SHARE 재조회, `mail.use` 재확인, `sent_mail(owner_id, request_id)` 비교(내용이 다르면 409 `IDEMPOTENCY_KEY_REUSED`) 또는 `submitting` 예약. 새 예약만 SMTP로 보내고, 상태와 `mail.send` 감사(SUCCESS/FAILED/UNKNOWN, `["state"]`)를 한 트랜잭션에 쓴다. SMTP와 두 번째 트랜잭션은 `layers::spawn_in_request`로 돌려 요청이 끊겨도 끝까지 한다.
  - 요청 ID는 원문 그대로 `$2::text::uuid`로 넘긴다(TS와 같다).
  - SMTP는 lettre(`Tls::None`은 시험 사서함, `secure`는 Wrapper, 그 밖은 STARTTLS 필수, 20초). 분류: 4xx/5xx 응답, 클라이언트 판단 오류, 연결 거절, DNS 실패, 봉투 주소 오류는 failed, 그 밖(시간 초과, 끊김, TLS)은 unknown.
  - 받은편지함은 async-imap과 mail-parser. 연결과 명령 실패는 503 `MAIL_UNAVAILABLE`, uidValidity 불일치와 없는 uid는 404, 10 MiB 초과는 413 `MAIL_TOO_LARGE`.
  - 커널: `Config`에 `mail_config_file`(`AX_MAIL_CONFIG_FILE`, 빈 값은 없음)과 `mail_fixture`(`AX_MAIL_FIXTURE == "1"`), `AuditOutcome::Unknown`.
  - Zod 4.6 메시지와 길이(코드 포인트)를 재현했다. 단위 시험 기대값은 Node 24, Zod 4.6.6으로 쟀다(`output/task-3.5/zod-verify.ts`).
  - SQL 6개, `.sqlx` 6개, OpenAPI `listMail`, `sendMail`, `openMail`(태그 mail).
- 시험: `tests/api/mail.test.ts` 4건, `tests/api/command-handoff.test.ts`에 `mail.send` 요청 ID 인계(Next 단독, next/rust 동시 20회).
  - `scripts/api-diff.mjs`: `/api/mail` 기록의 받은편지함 id(`uidValidity:uid`)를 `<inbox-key>`로 정규화한다. greenmail uidValidity가 실행마다 다르다.
- 격리 Compose `ax-t35-dev` 결과:
  - Next 기준선 4건 2회 통과, 기준선끼리 api-diff 64건 일치. 구현 전 `AX_RECORD_SIDE=rust` 4건 모두 실패(`red-rust.log`).
  - Rust 직접 4건 통과(`rust-run-1.log`). `node scripts/api-diff.mjs mail`: `mail: next와 rust 기록 64건 일치`.
  - Caddy `@rust path`에 `/api/mail /api/mail/*`, `upstreams.json` rust. `node scripts/caddy-order.mjs` PASS, `caddy adapt` 종료 코드 0. `GET /api/mail`, `GET /api/mail?box=sent`, `POST /api/mail`, `POST /api/mail/open` 모두 `x-ax-upstream: rust`(`upstream-check.log`).
  - Caddy 경유 `mail.test.ts` 4건과 `command-handoff.test.ts` 18건 통과(rust 인계 사례 포함, 건너뜀 0).
  - next 복귀(Caddyfile, upstreams를 직전 커밋으로)에서 `mail.test.ts` 4건 통과, 그 뒤 rust로 되돌렸다.
  - `pnpm e2e tests/e2e/groupware-mail.spec.ts tests/e2e/groupware-entry.spec.ts tests/e2e/flow-draft-nav.spec.ts` 11건 통과.
  - Caddy 경유 전체 `pnpm test:api` 11개 파일 139건 통과. 첫 실행은 로그인 429로 auth 9건이 실패해(`test-api-all-429.log`) api 컨테이너를 재시작하고 다시 돌렸다.
- `cargo test --workspace --locked` 213건 통과. `pnpm test` 247건 통과. `node scripts/lock-inventory.mjs` PASS(Rust 잠금 2곳).
- `pnpm check`: 종료 코드 0(check:rust, cargo deny, api:check 포함, 아키텍처 480개 파일). lettre `builder` 기능의 `quoted_printable 0.5.2`가 0BSD라 `deny.toml`에 이 crate 한정 예외를 두었다(0BSD 전역 허용은 하지 않는다).
- `scripts/test-clients.ps1 -Stage Web`: 종료 코드 1. integration 161건, test:api 139건 통과. e2e는 161건 통과, 1건 건너뜀, `chat-live.spec.ts:70` 1건 실패다. 실패 원인은 자체 로그인의 429(`X-Retry-After: 58`)다. 같은 IP 로그인 버킷을 test:api 뒤쪽 파일과 앞선 e2e가 함께 썼다. 단독 실행은 통과했다(`e2e-chat-live.log`).
- 남은 차이:
  - nodemailer 10은 ECONNREFUSED를 ESOCKET으로 바꿔 TS 실행에서는 연결 거절이 unknown이다. Rust는 brief대로 failed다.
  - STARTTLS 미지원, 맞는 인증 방식 없음 같은 lettre 클라이언트 오류는 failed다. 서버가 AUTH를 알리지 않으면 nodemailer 10.6.1은 인증 없이 보내지만, lettre는 자격 증명이 있으면 인증 방식 없음 오류로 보내지 않는다(failed).
  - HTML만 있는 메일의 텍스트 변환은 mail-parser 규칙이다(mailparser html-to-text와 다를 수 있다).
  - Message-ID는 RFC 2047 해독을 하지 않는다.
  - 커널 `Fields::trimmed`는 UTF-16 단위로 센다. 메일은 코드 포인트로 직접 센다.

### Task 3.5 검토 수정 1차

- 받는 주소: lettre `Address` 검사가 Zod `z.email()`보다 좁았다.
  - Zod가 받는 30개 벡터(Node 24, Zod 4.6.6, `output/task-3.5/email-vectors.ts`) 가운데 lettre가 7개를 거절했다. 수정 전 시험이 이를 확인했다.
  - 거절한 것: `a@c-.de`, `a@c-.d-.ef`, 64자를 넘는 local part, 63자를 넘는 label, 70자 TLD.
  - 이 주소는 TS에서는 보내지고 Rust에서는 failed였다.
  - 수정: `is_email`을 통과한 주소는 `Address::new_dangerous`로 만든다. 봉투(`Envelope`)는 직접 준다. 이제 30개 모두 메시지가 되고, 봉투와 To 머리글은 받은 주소 그대로다.
  - 남은 차이: lettre는 메시지를 만들 때 From 머리글을 다시 검사한다. 그래서 보내는 주소(설정 값)가 lettre 규칙 밖이면 failed다.
- `AX_EXTRA_CA_FILE`: IMAP rustls 루트와 lettre `TlsParameters`에 webpki 루트와 함께 더한다(auth `routes/oidc.rs`처럼 PEM 묶음을 읽는다).
  - 읽기나 해석에 실패하면 IMAP은 503이다. SMTP는 연결 전이므로 failed다.
  - Node `NODE_EXTRA_CA_CERTS`는 경고만 내고 무시한다.
  - 시험은 시험 전용 CA 인증서로 했다(공개 인증서뿐).
- SMTP 시간 한도: lettre(async)는 `timeout`을 TCP 연결에만 쓴다. 인사말을 보내지 않는 서버에서는 300 ms 한도를 줘도 상대가 끊을 때(10초)까지 기다렸다(수정 전 시험 실패).
  - 수정: 연결은 8초(nodemailer `connectionTimeout`)다. 연결 뒤 대화 전체는 20초(`socketTimeout`)로 묶고, 넘으면 unknown이다.
  - 시험: 닫힌 포트는 failed, 말없는 서버는 unknown이다(300 ms 한도에서 5초 안에 끝난다).
- IMAP 열기: UID FETCH 응답에서 요청한 UID의 FETCH만 쓴다(정보와 본문 모두).
  - 다른 메일의 FETCH(UID 9)를 앞에 끼워 넣는 IMAP 서버 시험을 만들었다. 수정 전에는 그 FETCH를 골라 413이었다. 수정 뒤에는 요청한 메일을 연다.
- 문서: 서버가 AUTH를 알리지 않으면 nodemailer 10.6.1은 인증 없이 보낸다. lettre는 자격 증명이 있으면 인증 방식 없음 오류로 보내지 않는다(failed). 처음 기록은 반대였다.
- 결과
  - `cargo test -p ax-groupware -p ax-kernel`: 141건 통과(메일 단위 20건).
  - 격리 `ax-t35-dev` Rust 직접 `mail.test.ts` 4건, 2회 통과. `node scripts/api-diff.mjs mail`: `mail: next와 rust 기록 64건 일치`(2회).

## 2026-12-15 Task 3.6 채팅과 WebSocket 이관 (ax-groupware::chat)

- 경로: `GET /api/chat`(queryChat), `POST /api/chat`(changeChat), `PUT /api/chat`(markChatRead), WebSocket `GET /api/chat/live`(chatLive). TS `packages/server/chat/service.ts`, `apps/web/app/api/chat/route.ts`, `apps/worker/chat-gateway.ts`의 순서를 옮겼다.
  - 명령: `chatCommand.parse`(422), `app_users` FOR UPDATE 재조회(`write::reload`, 403 "채팅을 사용할 권한이 없습니다."), 보관 권한(403), 요청 ID 재전송(권한 버전 403, 다른 해시 409 CONFLICT "이미 사용한 요청 ID입니다.", 같으면 저장 결과와 방 참여 확인), 실행, `command_results` 저장, 성공 감사(source groupware), 같은 트랜잭션의 `pg_notify('ax_chat_events', ...)`.
  - 해시 입력 `[employeeId, cmd]`는 `crates/kernel/tests/fixtures/command-vectors/chat.json` 7건과 바이트 단위로 같다.
  - TS 채팅은 advisory 잠금이 없어 Rust도 `lock::xact_text`를 쓰지 않는다. 같은 계정 명령은 `app_users` FOR UPDATE로 직렬화된다. `node scripts/lock-inventory.mjs` PASS.
  - WebSocket: axum `ws`(tungstenite 0.29)와 `sqlx::PgListener`. Origin과 경로 정확 일치(403), LISTEN 없음 503, cookie/authorization만 넘겨 401/403 거절, ready 먼저, 받은 메시지 1008, 1024바이트 초과 1009, 오류 4401/4403/1011, 대기 바이트 256 KiB 초과 1013, LISTEN 끊김과 대기 128개 이상 1012, 20초 ping과 pong 없으면 끊기, 이벤트마다 세션 재확인(403 "채팅 계정이 변경되었습니다.").
  - LISTEN은 5초 안에 연결하고 끊기면 모든 연결을 1012로 닫은 뒤 1초 뒤 다시 연결한다. 연결 시 `chat_listen`, 업그레이드 시 `ws_upgrade` tracing 이벤트.
  - 공개 `ax_groupware::chat::prune_expired(pool)`(Phase 9 worker용).
  - 커널 `Fields::fail_path`(배열 원소 경로 `[key, index]`). Zod 4.6.6 메시지(코드 포인트 길이, 배열 길이 오류 우선, `>0`, 판별자)를 단위 시험으로 고정했다(`output/task-3.6/zod-probe*.ts`).
  - SQL 22개, `.sqlx` 22개, OpenAPI 4개(태그 chat).
- Node 게이트웨이: handleUpgrade 성공 콜백에 `chat_ws_ready` 로그를 더했다. `apps/web/next.config.ts`의 `rewrites()`를 지웠다. Worker 게이트웨이(`apps/worker/index.ts:18`)는 Phase 9까지 둔다.
- 시험: `tests/api/chat.test.ts` 8건, `command-handoff.test.ts`에 chat 5개 operation 인계. Rust 통합 시험 `crates/groupware/tests/chat_delivery.rs` 3건, `chat_prune.rs` 2건(TS `chatDelivery` 7곳, `pruneExpiredChat` 2곳 이전).
- 격리 Compose `ax-t36-dev` 결과:
  - Next 기준선 8건 2회 통과, 기준선끼리 api-diff 188건 일치. 구현 전 `AX_RECORD_SIDE=rust` 8건 모두 실패(`red-rust.log`).
  - Rust 직접 8건 통과(`rust-run-1.log`). `node scripts/api-diff.mjs chat`: `chat: next와 rust 기록 188건 일치`.
  - Caddy `@rust path`에 `/api/chat /api/chat/*`, `upstreams.json` rust. `node scripts/caddy-order.mjs` PASS, `caddy adapt` 종료 코드 0. `GET /api/chat`, `POST`, `PUT`, `GET /api/chat/live`(426) 모두 `x-ax-upstream: rust`(`upstream-check.log`).
  - Caddy 경유 `chat.test.ts`와 `command-handoff.test.ts` 43건 통과(건너뜀 0).
  - `pnpm e2e tests/e2e/chat-live.spec.ts tests/e2e/shared-chat.spec.ts tests/e2e/group-chat.spec.ts` 3건 통과. api `ws_upgrade` 0에서 15, worker `chat_ws_ready` 0.
  - 되돌림: Caddyfile에서 두 경로를 빼자 upstream next, 같은 e2e 3건 통과, worker `chat_ws_ready` 16, api `ws_upgrade` 15 그대로(ready는 spec이 확인한다). 그 뒤 rust로 복원했다.
  - rewrite 삭제 뒤 이미지를 다시 빌드하고 같은 e2e 3건 통과(api `ws_upgrade` 15에서 31, worker `chat_ws_ready` 0).
  - 이제 next로 되돌리려면 Caddy `@rust path`에서 두 경로를 빼는 것과 함께 `apps/web/next.config.ts`의 `/api/chat/live` rewrite(`ax-chat-events:3011`)를 되살려야 한다. rewrite가 없으면 Next는 `/api/chat/live`를 404로 답한다.
  - Caddy 경유 전체 `pnpm test:api` 12개 파일: 첫 실행 로그인 429로 9건 실패(`test-api-all-429.log`). api 재시작 뒤 157건 통과, auth.test.ts 7건 429 실패(`test-api-all-429-2.log`). api 재시작 뒤 `auth.test.ts` 단독 17건 통과(`test-api-auth.log`).
- `cargo test --workspace --locked` 236건 통과. `pnpm test` 247건 통과. `pnpm check` 종료 코드 0(아키텍처 480개 파일, cargo deny ok, sqlx prepare --check, api:check).
- `scripts/test-clients.ps1 -Stage Web`: 종료 코드 1. integration 161건 통과. test:api 164건 중 157건 통과, `auth.test.ts` 7건이 로그인 429로 실패해 e2e는 돌지 않았다. 실행 순서는 chat, files, projects, command-handoff, home, auth였고, 같은 60초 창에 chat 시험의 로그인이 더해졌다. 검사 프로젝트 자원은 스크립트가 지웠다.
- 남은 차이:
  - `/api/chat/live`에 GET 밖의 메서드는 axum 405다(Node는 업그레이드가 아니면 426).
  - `bufferedAmount`는 송신 대기열에 넣고 아직 쓰지 않은 텍스트 바이트로 센다(tungstenite는 쓰기 버퍼 크기를 드러내지 않는다).
  - 1009(1024바이트 초과)는 단위나 e2e 시험이 없다.

### Task 3.6 harness 레이트리밋과 검토 수정 1차

- harness(커밋 7ced4f3): `api.as`는 sign-in 429에 `x-retry-after` + 1초 뒤 두 번까지 다시 보낸다. `/api/auth/sign-in/*` 시도 시각은 tmpdir 파일에 남는다. `auth.test.ts`는 시작 전에 마지막 시도 뒤 61초를 기다린다. `scripts/test-clients.ps1 -Stage Web`: 종료 코드 0(integration 161, test:api 166, e2e 162 통과, 1 건너뜀).
- 커널 `Fields::trimmed` 길이를 UTF-16 단위에서 코드 포인트로 바꿨다(Zod 4.6 `util.codePointLength`). 이 변경은 projects 제목에 영향이 있다: 이모지 61-120자 제목은 이제 Next와 같이 200이다. chat은 로컬 도우미 대신 커널 `trimmed`를 쓴다.
  - 남은 `encode_utf16().count()` 3곳은 Zod 검사가 아니라 그대로 둔다: auth `js_len`(Better Auth의 JS `length` 비교), mail `imap.rs` Message-ID(u 플래그 없는 JS 정규식 `{1,498}`), seed 비밀번호(JS `length >= 8`).
  - mail `dto.rs`의 `length`는 한 필드에 여러 오류를 쌓는 검사라 커널 `trimmed`(오류 하나)와 다르다. 바꾸지 않았다(이미 코드 포인트다).
- 실시간: 업그레이드 확인 뒤 등록 전에 LISTEN을 잃었으면 등록하면서 1012로 닫는다. Cookie 머리글이 여러 개면 Node처럼 "; "로 잇는다. LISTEN은 API 풀과 같은 접속 옵션의 1개짜리 풀을 따로 쓴다.
- 시험: kernel `trimmed_counts_code_points`, chat `emoji_lengths_match_zod_probe`, live `register_closes_when_listen_was_lost`, 통합 시험 `chat_live.rs`(Origin, 쿼리 403, 다른 경로 404, 세션 없음 401, Cookie 두 개). `projects.test.ts`에 이모지 121자 422와 120자 200을 더했다.
- 결과: `cargo test -p ax-kernel -p ax-groupware -p ax-ops` 통과. 격리 `ax-t36-dev`에서 Next(Caddy 임시 next)와 Rust 직접으로 `chat.test.ts`와 `projects.test.ts` 26건씩 통과. `api-diff chat` 188건, `projects` 122건 일치. `pnpm check` 종료 코드 0.

### 내 정보 e2e 간헐 실패 원인 조사와 수정 (2026-12-15)

- 성공 기준: (1) 실패 경로를 증거로 특정한다. (2) 수정 전 실패하는 회귀 시험을 만든다. (3) 수정 뒤 그 시험과 `cargo test --workspace --locked`, fmt, clippy가 통과한다.
- 증거
  - `output/ax-check-web-1d0a0b6036/traces`(day-work), `output/ax-check-web-c3ac0e1271/traces`(overnight-shift)의 error-context 화면에는 `alert: 요청을 처리하지 못했습니다`만 있었다. `/my-profile`은 Caddy `@portal` 경로라 Next `loadApi`가 아니라 포털 SPA(`apps/web-portal/Profile.tsx`)가 `/api/my-profile/view`를 직접 부른다.
  - 두 trace.zip 네트워크 기록: 로그인 뒤 `/`가 보낸 `GET /api/home`이 `page.goto("/my-profile")`로 끊겼고(-1), 이어진 `GET /api/my-profile/view`가 rust 500(3 ms)이었다. 같은 세션의 `/api/me`는 200이었다.
- 원인: 클라이언트가 끊으면 axum이 핸들러 future를 버린다. sqlx 0.8.6 `PgTransactionManager::begin`은 BEGIN 응답을 기다리다 버려지면 `transaction_depth`가 아직 0이라 `Rollback` 가드가 ROLLBACK을 넣지 않는다. 연결은 서버에서 열린 트랜잭션인 채로 풀에 돌아가고, 그 연결을 받은 다음 요청은 세션 확인 쿼리 뒤 조직 개요의 `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`에서 `25001 must be called before any query`로 500이 된다.
- 수정: `ax_kernel::db::begin`이 `pool.begin()`을 별도 tokio 작업에서 끝낸다. 부른 쪽이 버려지면 그 작업의 `Tx`가 버려지며 ROLLBACK된다. 요청 경로의 `pool.begin()` 13곳을 이 함수로 바꿨다(migrate, seed CLI는 그대로).
- 실행한 명령과 결과(격리 `ax-dbg-myprof`, test-db만 127.0.0.1:55433, 끝에 `down --volumes --remove-orphans`로 정리)
  - `cargo test -p ax-kernel --test db --locked`(`crates/kernel/tests/db.rs`): 수정 전(`db::begin`이 `pool.begin()`과 같을 때) 3회 모두 실패, `25001 SET TRANSACTION ISOLATION LEVEL must be called before any query`(`output/debug-my-profile/red-db-test.log`). 수정 뒤 5회 통과(`green-db-test-1..5.log`).
  - `cargo test --workspace --locked`: 240건 통과, 실패 0(`cargo-test-workspace.log`). `cargo fmt --all --check` 종료 코드 0. `cargo clippy --workspace --all-targets --locked -- -D warnings` 종료 코드 0.
  - 실서버 재현(`output/debug-my-profile/repro.mjs`): 같은 DB에 `ax-server migrate`, `seed` 뒤 Windows에서 `ax-server serve`를 띄우고 org-manager로 `/api/home`을 보내 0-11 ms 안에 끊은 다음 `/api/my-profile/view`를 1500회 불렀다. 수정 전 HEAD(06d1b5b) 바이너리: view 500 153건, api 로그 `SET TRANSACTION ISOLATION LEVEL must be called before any query` 156건. 수정 바이너리: view 200 1500건, DB 오류 0.
  - Web 단계 전체(`scripts/test-clients.ps1 -Stage Web`)는 이번에 다시 돌리지 않았다.

### 요청 경로 pool.begin 사용을 clippy로 막기 (2026-12-15)

- 루트 `clippy.toml` `disallowed-methods`: `sqlx_core::pool::Pool::{begin, begin_with, try_begin, try_begin_with}`, `sqlx_core::connection::Connection::begin`, `sqlx_core::acquire::Acquire::begin`. 이유 문구는 모두 `요청 경로는 ax_kernel::db::begin을 쓴다 (sqlx 0.8.6 BEGIN 취소 시 열린 트랜잭션 연결)`.
- 예외: `db::begin`(허용하는 유일한 곳), `server/src/migrate.rs`, `seed/accounts.rs`, `seed/business.rs`(일회 실행 CLI)에 `#[expect(clippy::disallowed_methods, reason = ...)]`. 시험 파일 3개(`auth/tests/session.rs`, `kernel/tests/command.rs`, `kernel/tests/write.rs`)는 기존 allow 줄에 더했다.
- `db::begin`: `tokio::spawn` 대신 `layers::spawn_in_request`(요청 ID)와 `in_current_span`(추적 span)을 쓴다. 작업 패닉(JoinError)은 `sqlx::Error::WorkerCrashed`로 바꾼다. 호출 측 `db_error`가 500으로 바꾼다.
- lint 확인: `db.rs`에 다섯 가지 호출을 임시로 넣고 `cargo clippy --workspace --all-targets --locked -- -D warnings`를 돌렸다. 종료 코드 101, 기존 `pool.begin()`까지 6개 항목 모두 `use of a disallowed method`로 걸렸고 이유 문구가 6번 나왔다. 설정 경고(경로 해석 실패)는 0이었다(`output/debug-my-profile/clippy-probe.log`). 임시 호출은 지웠다.
- 결과(격리 `ax-dbg-myprof` test-db, 마이그레이션 38개, 끝에 `down --volumes --remove-orphans`): `pnpm check:rust` 종료 코드 0(fmt, clippy `-D warnings`, cargo deny `advisories ok, bans ok, licenses ok, sources ok`, sqlx prepare --check). `#[expect]` 4곳이 미충족 경고 없이 통과했으므로 그 자리에서도 lint가 걸린다. `cargo test --workspace --locked` 240건 통과, 실패 0. `cargo test -p ax-kernel --test db` 3회 통과.

## 2026-12-15 Task 4.1 조직, 조직 기준, 법인 이관 (ax-org::{organization, org_master})

- 경로: `GET/POST /api/organization`, `GET/POST /api/org-master`, `GET/POST /api/org-master/corporations`. TS `packages/server/organization/service.ts`, `packages/server/org-master/{service,corporations}.ts`, 계약 `packages/contracts/{organization,org-master,corporations}.ts`의 순서를 옮겼다.
  - `GET /api/organization`은 Task 3.3 `overview(.., OverviewView::Directory)`를 그대로 쓴다. 관리 목록 모양은 `tests/api/organization.test.ts`의 strict 스키마로 Next와 Rust 양쪽에서 고정했다.
  - `POST /api/organization`: 본문 오류면 `organization.update FAILED`(대상 없음) 감사 뒤 Zod 422. 인라인 멱등(advisory 잠금 없음): `app_users`(요청 계정, 계정 연결이면 대상 계정)를 id 순서로 FOR UPDATE, 이전 결과(권한 버전 403, 다른 해시 409 `IDEMPOTENCY_KEY_REUSED`, 같으면 저장 상태와 본문), 요청 시점 권한 버전 403, 업무 오류(404, 409, 422)는 `{code, message}`로 저장하고 같은 트랜잭션에 FAILED 감사. 본인 계정 연결 성공은 권한 버전 + 1로 저장한다. 트랜잭션 오류는 롤백 뒤 대상만 담은 DENIED/FAILED 감사.
  - `ax_auth::accounts::link_employee(tx, account_id, employee_id, expected_row_version)`: 행 버전 기대값 + 1, 권한 버전 + 1.
  - `ax_org::org_master::require_org_master(actor, current)`(Task 4.2가 쓴다): 둘 다 전사 범위가 아니면 403, 다음 `org.master.manage`.
  - 부서 저장과 법인 변경은 `write::authorized_write` + `command::run`. 잠금 `lock::xact_text(tx, "org.master.hierarchy")`, `lock::xact_text(tx, "org.corporation.catalog")`. 본문 오류는 세부 없는 422(권한 확인 전), 조회 조건 오류도 계정 재확인 전 422다. TS처럼 본문 UUID는 원문 문자열로 비교한다(대문자 id는 TS와 같이 다르게 본다).
  - 커널 `time::server_time(tx)`(`date_trunc('milliseconds', clock_timestamp())`, TS `serverTime`).
  - 해시 입력은 `command-vectors/organization.json` 2건, `org-master.json`의 `org.master.save` 2건과 `org.corporation.*` 7건과 바이트 단위로 같다.
  - lock 벡터: `scripts/lock-vectors.mjs`가 org-master `service.ts`, `corporations.ts`의 `hashtextextended('<상수>', 0)`에서 문자열 두 개를 꺼내 `form: "hashtextextended"`(key 없음)로 기록한다. 커널 `write.rs`는 sha256 6건만 키를 대조하고, `crates/org/tests/lock_keys.rs`가 Rust 호출 문자열과 대조한다.
  - SQL 25개, `.sqlx` 25개, OpenAPI 6개 operation(태그 organization, org-master).
- 시험: `tests/api/organization.test.ts` 13건, `org-master.test.ts` 6건, `corporations.test.ts` 6건, `command-handoff.test.ts`에 org 6개 operation 인계. Rust `crates/org/tests/organization_update.rs` 2건(HTTP로 만들 수 없는 요청 시점 권한 버전 불일치), `lock_keys.rs` 1건, DTO와 Zod 판정 단위 시험, `ax-auth` `link_employee` 1건, 커널 `server_time` 1건.
- 환경: 이 호스트에는 Rust 도구가 없어(`cargo` 없음) cargo 단계는 `rust:1.100-bookworm`에 clippy, rustfmt, sqlx-cli 0.8.6, cargo-deny를 더한 임시 이미지에서 저장소를 마운트해 돌렸다. `pnpm check`의 `check:rust`와 `api:check`는 같은 명령을 컨테이너에서 나눠 실행했다(아래).
- 격리 Compose `ax-t41-dev` 결과:
  - Next 기준선: organization 13건, org-master 6건, corporations 6건 통과. command-handoff Next 41건 통과, 12건 건너뜀(정리 순서 FK 오류를 고친 뒤).
  - 구현 전 `AX_RECORD_SIDE=rust` 25건 모두 실패(`red-rust.log`).
  - Rust 직접 25건 통과. 같은 DB 상태에서 Next(Caddy 임시 next) 25건과 Rust 25건을 연달아 돌려 `node scripts/api-diff.mjs`: `organization: next와 rust 기록 94건 일치`, `org-master: 75건 일치`, `corporations: 106건 일치`.
  - 처음 비교에서 org-master 동시 순환 경주(`org-master-cycle`)의 이긴 쪽이 뒤 시험 목록에 남아 1건 달랐다. 경주 시험 끝에 두 부서를 지우게 고쳤다. e2e가 만든 부서가 목록에 섞이는 차이는 같은 상태에서 연달아 돌려 없앴다.
  - Caddy `@rust path`에 정확 경로 `/api/organization /api/org-master /api/org-master/corporations`만 넣었다. `upstreams.json`은 `/api/org-master/chart`, `/api/org-master/reorganizations`(next)를 `/api/org-master`(rust)보다 앞에 둔다. `node scripts/caddy-order.mjs` PASS, `caddy adapt` 종료 코드 0. Caddy 경유 세 경로 `x-ax-upstream: rust`, chart, reorganizations, `/api/org-master/corporations/x`는 next(`upstream-paths.log`).
  - Caddy 경유 3개 파일 25건과 command-handoff 53건 통과(건너뜀 0).
  - `pnpm e2e tests/e2e/organization.spec.ts tests/e2e/org-master.spec.ts tests/e2e/corporations.spec.ts tests/e2e/pay-schedules.spec.ts` 4건 통과.
  - 되돌림: Caddyfile과 upstreams.json을 이전으로 돌리자 세 경로 upstream next, API 66건 통과(rust 인계 12건 건너뜀), 같은 e2e 4건 통과. 그 뒤 rust로 복원했다.
  - Caddy 경유 전체 `pnpm test:api` 15개 파일 210건 통과.
- `node scripts/lock-inventory.mjs` 종료 코드 0(org-master 잠금 3곳 모두 Rust 대응).
- 컨테이너 cargo: `cargo test --workspace --locked` 256건 통과, 실패 0. `cargo fmt --all --check && cargo clippy --workspace --all-targets --locked -- -D warnings && cargo deny check && cargo sqlx prepare --workspace --check -- --all-targets` 종료 코드 0(`advisories ok, bans ok, licenses ok, sources ok`). api:check: `cargo run --locked --quiet -p ax-server -- openapi` 출력으로 `scripts/api-contract.mjs`와 같은 비교 종료 코드 0.
- 호스트: `pnpm format:check && pnpm lint && pnpm typecheck && pnpm architecture` 종료 코드 0(480개 파일). `pnpm test` 247건 통과.
- `scripts/test-clients.ps1 -Stage Web`(다른 test 스택 없이 단독): 종료 코드 0. integration 161건, test:api 15개 파일 210건, e2e 162건 통과(1건 건너뜀).

## 2026-12-15 Task 4.2 조직도, 조직개편 이관 (ax-org::reorganization, ax-rules)

- 경로: `GET /api/org-master/chart`, `GET/POST /api/org-master/reorganizations`. TS `packages/server/org-master/{reorganization,reorganization-tables}.ts`, `packages/core/reorganization.ts`, 계약 `packages/contracts/reorganization.ts`의 순서를 옮겼다.
  - 새 크레이트 `ax-rules`(`crates/rules/src/reorganization.rs`): 검증, 적용, 되돌리기, 겹침, 조직도, 비교 행. 부서와 사원 순서는 `IndexMap`(JS Map 삽입 순서), 날짜는 `YYYY-MM-DD` 문자열 비교, 조직도 정렬은 컨테이너 Node(en-US ICU)의 `localeCompare`를 ASCII 표와 대소문자 3차 비교로 재현했다(호스트 Node는 ko-KR이라 벡터는 `"en-US"`를 명시해 만들었다).
  - `ax_org::reorganization::{chart, directory, change}`: 조회는 읽기 전용 REPEATABLE READ에서 계정 재조회 뒤 `org_master::require_org_master`. 조회 조건 422는 계정 확인 전이다(조직도는 법인 조회와 같은 `parse_query`, "기준일과 부서를 확인하세요.", 개편안은 "조직개편안을 다시 선택하세요."). 변경은 `write::authorized_write` + `command::run`, 본문 오류는 세부 없는 422 "조직개편안 입력값을 확인하세요."(권한 확인 전, 감사 없음), 행 버전 불일치는 409 `VERSION_CONFLICT`.
  - 잠금은 Task 4.1과 같은 `lock::xact_text(tx, "org.master.hierarchy")`(reorganization/mod.rs 한 곳). operation `org.reorganization.{save|confirm|cancel}`, 해시 입력은 `command-vectors/org-master.json`의 8건과 바이트 단위로 같다.
  - `pub async fn ax_org::reorganization::apply_due(pool: &PgPool) -> Result<u32, ApiProblem>`: `(clock_timestamp() at time zone $1)::date` 기준 효력일이 된 예약을 20건까지 개편안마다 별도 트랜잭션으로 적용한다(부서 신설/변경/폐지와 변경 전 값, `employees` 소속, `hr_appointments` 발령 이력, APPLIED 또는 FAILED, `org.reorganization.apply` worker 감사). 스케줄러는 붙이지 않았다(Phase 9). 그동안 효력일 적용은 기존 TS worker가 맡고 같은 잠금 키로 Rust 변경과 차례로 돈다.
  - 재사용: `org_master`의 `parse_query`, `today`, `iso`(YYYY-MM-DD 형식기), `policy`, Zod 빌더 `code`, `nullable_uuid`, `nullable_version`을 `pub(crate)`로 열었다. 새 형식기는 만들지 않았다.
  - SQL 28개, `.sqlx` 28개, OpenAPI 3개 operation(`orgMasterChart`, `orgMasterReorganizations`, `orgMasterChangeReorganization`, 태그 org-master).
- 시험: `tests/api/reorganization.test.ts` 8건(원본 흐름, 오류 4건, 멱등 3건), `command-handoff.test.ts`에 reorganization 3개 operation 인계. Rust `crates/rules/tests/reorganization.rs` 7건, `ax-org` 단위 5건(해시 벡터, Zod 키 순서, 거부 27가지, 전날 계산, UTF-16 자르기), `crates/org/tests/reorganization_apply.rs` 2건(적용 성공과 과거 조직도, 이후 발령으로 FAILED), `lock_keys.rs`에 reorganization 쌍 추가. 변이 확인: 적용 때 저장하는 부서 이름을 바꾸면 `reorganization_apply`가 실패했다.
- lock 벡터: `scripts/lock-vectors.mjs` textCases에 `reorganization.ts`를 더해 9건, 커널 `write.rs`의 개수 기대값을 9/3으로 올렸다.
- 격리 Compose `ax-t42-dev` 결과(호스트 Rust 도구 `output/migration-261203/tool-env.ps1`):
  - Next 기준선: reorganization 8건 통과, command-handoff 56건 통과 6건 건너뜀(rust 인계).
  - 구현 전 `AX_RECORD_SIDE=rust` 8건 모두 404 실패.
  - Rust 직접 8건 통과. Caddy 임시 next로 Next 8건, rust로 복원 뒤 Rust 8건을 연달아 돌려 `pnpm api:diff reorganization`: `reorganization: next와 rust 기록 174건 일치`.
  - Caddy `@rust path`의 `/api/org-master /api/org-master/corporations`를 `/api/org-master /api/org-master/*`로 합치고 `upstreams.json`의 chart, reorganizations를 rust로 바꿨다. `node scripts/caddy-order.mjs` PASS, `caddy adapt` 종료 코드 0. Caddy 경유 `GET /api/org-master/chart`, `GET/POST /api/org-master/reorganizations`, corporations, `/api/org-master` 모두 `x-ax-upstream: rust`(`upstream-check.log`).
  - Caddy 경유 reorganization, org-master, command-handoff 76건 통과(건너뜀 0). 전체 `pnpm test:api` 16개 파일 227건 통과.
  - `pnpm e2e tests/e2e/reorganization.spec.ts tests/e2e/org-master.spec.ts tests/e2e/organization.spec.ts` 3건 통과.
  - 되돌림: Caddyfile과 upstreams.json을 이전으로 돌리자 chart, reorganizations upstream next, reorganization과 command-handoff 64건 통과(rust 인계 6건 건너뜀), e2e reorganization, org-master 2건 통과. 그 뒤 rust로 복원하고 upstream rust를 다시 확인했다.
- `node scripts/lock-inventory.mjs` 종료 코드 0.
- 호스트: `cargo test --workspace --locked` 266건 통과, 실패 0(첫 실행에서 커널 lock 벡터 개수 기대값 1건이 실패해 고쳤다). `pnpm check` 종료 코드 0(Prettier, lint, typecheck, 480개 파일 경계, check:rust의 `advisories ok, bans ok, licenses ok, sources ok`와 sqlx prepare --check, api:check). `pnpm test` 34개 파일 247건 통과.
- `scripts/test-clients.ps1 -Stage Web`은 돌리지 않았다(Caddy 변경은 org-master 경로 합치기뿐이고 harness, compose 변경 없음).

## 2026-12-15 Task 4.3 사원 조회, 일괄 저장과 급여 기준 근거 이관 (ax-org::employees, ax-pay)

- 경로: `GET /api/employees/{id}`(UUID 검사 없음, DB가 받지 않는 값은 500), `POST /api/employees/batch`, `POST /api/employees/query`. TS `packages/server/employees/service.ts`, `packages/server/payroll-profiles/basis.ts`, 계약 `packages/contracts/employees.ts`, `apps/web/app/api/employees/{[id],batch,query}/route.ts`를 옮겼다.
  - `ax_org::employees`: `query.rs`(`EmployeeQuery::parse`, `query_employees`, 건수 상한 10001, 정렬 두 칸 CASE, 급여 SQL 조각 공유), `batch.rs`(`BatchSaveRequest::parse`, `save_batch`, `retire`), `ports.rs`(`PayrollSalaryPort`, `InitialSalary`), `routes.rs`(`getEmployee`, `saveEmployeeBatch`, `queryEmployees`, 태그 employees).
  - 본문 검사는 Zod 4.6에서 잰 벡터(`crates/org/tests/fixtures/employee-zod.json`, batch 65건, query 23건)와 경로, 메시지가 같다. 커널 `validate::Fields`에 Zod 중단 오류 추적(`abort`, `aborted`), `nest`, `sized`(코드 포인트 길이)를 넣었다. refine, superRefine은 중단 오류가 없을 때만 본다.
  - `employee.batch`: `lock::sha256_key("<actorId>:employee.batch:<requestId>")`를 새 `lock::xact_key`(`pg_advisory_xact_lock($1::bigint)`)로 잡고 `SET LOCAL lock_timeout = '5s'`, `write::reload`(app_users FOR UPDATE) 뒤 `command_results`를 직접 조회, 저장한다. 행 오류 422, 충돌 409 결과도 저장해 재전송에 같은 상태로 돌려준다.
  - TS의 23505 -> 422, 55P03 -> 503 분기는 drizzle `DrizzleQueryError`가 code를 감춰 실제로는 500이다. Rust도 측정한 대로 500이다(계획 문구와 다름, 보고서 우려 사항).
  - 새 크레이트 `ax-pay`: `payroll_profiles::basis::{initialize_payroll_salary, resolve_payroll_salary}`, `adapters::PayrollSalaryAdapter`. ax-org는 ax-pay에 의존하지 않는다. `crates/server/src/state.rs`의 `AppState.payroll_salary`로 주입한다.
  - 커널: `http::read_json`(BOM 제거, 깨진 JSON 500), `validate::pg_uuid`(groupware에서 옮김). groupware 첨부는 `ax_org::employees::path_id`를 쓴다.
  - `crates/server/Dockerfile` COPY에 `crates/pay`와 Task 4.2에서 빠진 `crates/rules`를 넣었다.
  - SQL 12개, `.sqlx` 13개(get.sql 별칭 변경 1건 포함), OpenAPI 3개 operation.
- 시험: `tests/api/employees.test.ts` 19건(목록 5, 상세 3, 일괄 저장 10, 멱등 1), `command-handoff.test.ts`에 employee.batch 인계(등록, 수정과 삭제). Rust `ax-org` 단위 5건 추가(해시 벡터 3건, Zod 벡터 88건, email/급여 정규식, rows.sql 급여 조각), `crates/org/tests/employees_retire.rs` 1건, `lock_keys.rs`에 employee.batch 템플릿 대조, `crates/pay/tests/basis.rs` 3건(TS `payroll-profiles.test.ts` basis 부분과 범위, 0원, 역순 기간, 급여 없음, 미래 입사일). 커널 validate 3건, http 1건, write 1건(`xact_key`) 추가.
- lock 벡터: `scripts/lock-vectors.mjs`에 bigint 형식 `employee.batch bigint`를 더해 10건, 커널 `write.rs` 기대값 10/3/7/bigint 1(C 커밋).
- `pnpm exec tsx scripts/command-vectors.mjs employees`로 다시 만든 벡터(값은 카운터만 다름)에도 해시 대조 통과, 커밋된 fixture는 그대로 두었다.
- 격리 Compose `ax-t43-dev` 결과(호스트 Rust 도구 `output/migration-261203/tool-env.ps1`):
  - Next 기준선: employees 19건 통과(두 번), command-handoff와 함께 83건 통과 4건 건너뜀(rust 인계).
  - 구현 전 `AX_RECORD_SIDE=rust` 19건 모두 404 실패(`output/task-4.3/red-rust.log`).
  - Rust 직접 19건 통과. Caddy 임시 next(Caddyfile과 upstreams.json을 HEAD로)로 Next 19건, rust로 복원 뒤 Rust 19건을 연달아 돌려 `pnpm api:diff employees`: `employees: next와 rust 기록 121건 일치`. Rust 직접 기록과 Next 기록도 121건 일치.
  - Caddy `@rust path`에 `/api/employees/*`를 넣고 `@rust_re` matcher와 프록시를 지웠다. `upstreams.json`은 `"/api/employees": "rust"`. `node scripts/caddy-order.mjs` PASS. Caddy 경유 `POST /api/employees/query`, `POST /api/employees/batch`, `GET /api/employees/<id>`, `GET /api/employees/<id>/files` 모두 `x-ax-upstream: rust`(`upstream-check.log`).
  - `tests/api/files.test.ts`의 "사원 단건 조회는 next에 남는다"가 rust에서 실패해 기대값을 rust로 바꿨다. files, command-handoff, employees 102건 통과(건너뜀 0). 전체 `pnpm test:api` 17개 파일 252건 통과.
  - e2e `batch-save`, `employee-detail-edit`, `employee-draft-nav`, `grid-state-overlap`, `auth-and-workspace`, `workspace-system` 6개 파일 23건 통과.
  - 되돌림: Caddyfile과 upstreams.json을 HEAD로 돌리자 `/api/employees/query` upstream next, 첨부는 rust. employees와 command-handoff 83건 통과 4건 건너뜀, e2e batch-save, employee-detail-edit 7건 통과. 그 뒤 rust로 복원하고 upstream rust를 다시 확인했다.
- 변이 확인: 급여 정규식 정수부 16자리를 15로 줄이자 ax-org 단위 2건이, 첫 구간 시작일을 효력일로 바꾸자 `basis.rs` 1건이 실패했다. 원래대로 되돌렸다.
- `node scripts/lock-inventory.mjs`: `PASS: rust로 넘긴 모듈의 TS 잠금은 모두 Rust 대응이 있다`.
- 호스트: `cargo test --workspace --locked` 280건 통과, 실패 0. `pnpm check` 종료 코드 0(check:rust의 `advisories ok, bans ok, licenses ok, sources ok`, sqlx prepare --check, api:check 포함). `pnpm test` 34개 파일 247건 통과.
- `scripts/test-clients.ps1 -Stage Web`은 돌리지 않았다(Caddy 변경은 사원 경로뿐이고 harness, compose 변경 없음).

## 2026-12-15 Task 4.4 인사 기준과 발령, 인사기록카드 이관 (ax-org::{hr_register, personnel})

- 경로: `GET/POST /api/hr-register`, `GET/POST /api/personnel`. TS `packages/server/{hr-register,personnel}/service.ts`, 계약 `packages/contracts/{hr-register,personnel}.ts`, `apps/web/app/api/{hr-register,personnel}/route.ts`를 옮겼다.
  - `ax_org::hr_register`(`hrRegisterRead`, `saveHrRegister`), `ax_org::personnel`(`personnelRead`, `changePersonnel`). 둘 다 인라인 멱등이다: 계정 `app_users` FOR NO KEY UPDATE, `command_results` 직접 조회와 저장(성공만), advisory 잠금 없음. 오류면 롤백 뒤 별도 연결로 DENIED(403)/FAILED 감사.
  - 본문과 조회 조건 검사는 Zod 4.6에서 잰 벡터(`crates/org/tests/fixtures/hr-personnel-zod.json`, hrRegister 61, hrRegisterQuery 28, personnel 92, personnelQuery 24)와 경로, 메시지가 같다. 해시는 `command-vectors/{hr-register,personnel}.json` 4건, 6건과 바이트 단위로 같다.
  - 공통 조각: 커널 `validate::Fields::{positive, checked_positive}`, `crates/org/src/common.rs`(`search_params`, `optional`, `not_object`, `nested`)로 옮기고 employees, organization, org_master, reorganization의 사본을 바꿨다(동작 같음, 별도 커밋).
  - SQL 21개, `.sqlx` 21개 추가, OpenAPI 4개 operation.
- 시험: `tests/api/hr-register.test.ts` 11건, `tests/api/personnel.test.ts` 14건, `command-handoff.test.ts`에 hr.register(basis.create, appointment.apply)와 personnel.change(create, approve) 인계 4사례. Rust ax-org 단위 8건(해시 2, Zod 벡터 4, 식별번호 정규식 1 포함), `crates/org/tests/personnel_access.rs` 3건(요청 시점 권한 축소, 오래된 권한 버전), 커널 validate 1건.
- 격리 Compose `ax-t44-dev` 결과(호스트 Rust 도구 `output/migration-261203/tool-env.ps1`):
  - Next 기준선: `sh output/task-4.4/dc.sh run --rm test pnpm test:api tests/api/hr-register.test.ts`(11건), `tests/api/personnel.test.ts`(14건), `tests/api/command-handoff.test.ts -t hr.register`(4건) 통과.
  - 구현 전 `AX_RECORD_SIDE=rust` 25건 모두 404 실패(`output/task-4.4/red-rust.log`).
  - Rust 직접 25건 통과. Caddy HEAD(next) 경유 기록과 Rust 직접 기록을 `AX_RECORD_ROOT=output/task-4.4/rec-caddy-next node scripts/api-diff.mjs <모듈>`로 비교: `hr-register: next와 rust 기록 125건 일치`, `personnel: next와 rust 기록 143건 일치`. 전환 뒤 Caddy 경유 기록과도 같은 건수로 일치(`output/task-4.4/caddy-pair`).
  - Caddy `@rust path`에 `/api/hr-register /api/personnel`, `upstreams.json`에 두 경로 rust. `node scripts/caddy-order.mjs` PASS. Caddy 경유 GET/POST 네 요청 모두 `x-ax-upstream: rust`(`output/task-4.4/upstream-check.log`).
  - command-handoff, hr-register, personnel 105건 통과(건너뜀 0). 전체 `pnpm test:api` 19개 파일 289건 통과.
  - e2e `pnpm e2e tests/e2e/hr-register.spec.ts tests/e2e/personnel.spec.ts` 2건 통과.
  - 되돌림: Caddyfile과 upstreams.json을 HEAD로 돌리자 네 요청 upstream next, 세 파일 97건 통과 8건 건너뜀(rust 인계), e2e 2건 통과. 그 뒤 rust로 복원하고 upstream rust를 다시 확인했다.
- `pnpm exec tsx scripts/command-vectors.mjs hr-register personnel`로 다시 만든 벡터(카운터 값만 다름)에도 해시 대조 통과, 커밋된 fixture는 그대로 두었다.
- 변이 확인: personnel title 최대 길이 100을 101로 바꾸자 Zod 벡터 시험이 실패했다. 되돌렸다.
- `node scripts/lock-inventory.mjs`: `PASS: rust로 넘긴 모듈의 TS 잠금은 모두 Rust 대응이 있다`.
- 호스트: `cargo test --workspace --locked` 291건 통과, 실패 0. `pnpm check` 종료 코드 0. `pnpm test` 34개 파일 247건 통과.
- 남은 차이: 민감 열람 감사의 `changed_fields`는 TS NULL, Rust `[]`(커널 AuditEvent, groupware file 감사와 같은 선례).
- `scripts/test-clients.ps1 -Stage Web`은 돌리지 않았다(Caddy 변경은 두 경로뿐이고 harness, compose 변경 없음).


## 2026-12-15 Task 4.5 채용과 입사, 성과 평가 이관 (ax-org::{recruiting, performance})

- 경로: `GET/POST /api/recruiting`(M 경로), `GET/POST /api/performance`(W 경로, `workspaceRoute`). TS `packages/server/{recruiting,performance}/{service,tables}.ts`, 계약 `packages/contracts/{recruiting,performance}.ts`, `apps/web/app/api/{recruiting,performance}/route.ts`를 옮겼다.
  - `ax_org::recruiting`(`recruitingRead`, `changeRecruiting`): 인라인 멱등. 계정 `app_users` FOR NO KEY UPDATE, `command_results` 직접 조회와 저장(operation `recruiting.change`, 해시는 `recruitmentCommand.parse` 전체, 다른 해시 409 `RECRUITMENT_CONFLICT`), 오류면 롤백 뒤 DENIED(403)/FAILED 감사. 입사 처리는 같은 크레이트에서 `employees` 행을 만들고 그 전에 `lock::xact_text(tx, &format!("recruiting:{}", candidate.email))`를 잡는다.
  - `ax_org::performance`(`performanceRead`, `changePerformance`): `write::authorized_write`(actor 잠금, FOR SHARE 재조회, required 없음)와 `command::run`(operation `performance.{saveCycle,assign,submit,finalize}`, 해시는 safeParse 결과 전체, 다른 해시 409 `IDEMPOTENCY_KEY_REUSED`). 평가 필드 권한(`manages`), safeParse 422 "기간, 평가 기준 또는 점수를 확인하세요.", cycle 422 "평가 기간을 선택하세요.", 409 `PERFORMANCE_CONFLICT`.
  - 본문과 조회 조건 검사는 Zod 4.6 벡터(`crates/org/tests/fixtures/recruiting-performance-zod.json`, recruiting 136, recruitingQuery 21, performance 78, 생성기 `output/task-4.5/zod-vectors.ts`)와 같다. recruiting은 경로와 메시지까지, performance는 판정과 출력(TS가 세부를 버린다). 해시는 `command-vectors/recruiting.json` 7건, `performance.json` 9건(4 operation)과 바이트 단위로 같다.
  - 잠금 벡터: `scripts/lock-vectors.mjs`가 TS 파라미터 문자열 잠금 `hashtextextended(${"recruiting:" + candidate.email}, 0)`을 template과 가상 입력으로 기록한다(11건, 문자열 4건). 커널 `sha256_key_matches_ts_vectors` 개수 11/4, `crates/org/tests/lock_keys.rs` `recruiting_lock_key_matches_ts_template` 추가.
  - 공통 조각: `parse_id` 다섯 벌, `employees::batch::can_write`, `hr_register::basis_code`를 `crates/org/src/common.rs`의 `parse_id`, `can_write`, `upper_code`로 모았다(동작 같음, 별도 커밋).
  - SQL 32개(recruiting 12, performance 20), `.sqlx` 32개 추가, OpenAPI 4개 operation.
- 시험: `tests/api/recruiting.test.ts` 13건, `tests/api/performance.test.ts` 10건, `command-handoff.test.ts`에 recruiting.change(createPosting, hire)와 performance.{saveCycle, assign, submit, finalize} 인계 6사례. Rust ax-org 단위 6건(해시 2, Zod 벡터 3, 면접 시각 1), lock_keys 1건.
- 격리 Compose `ax-t45-dev` 결과(호스트 Rust 도구 `output/migration-261203/tool-env.ps1`):
  - Next 기준선: `sh output/task-4.5/dc.sh run --rm test pnpm test:api tests/api/recruiting.test.ts tests/api/performance.test.ts` 23건, `tests/api/command-handoff.test.ts -t recruiting.change` 6건 통과.
  - 구현 전 `AX_RECORD_SIDE=rust` 23건 모두 404로 실패(`output/task-4.5/red-rust.log`).
  - Rust 직접 23건 통과. 되돌림(HEAD Caddyfile, next) 기록과 Rust 직접 기록을 `AX_RECORD_ROOT=output/ax-t45-dev/suite/task-4.5/diff-e pnpm -s api:diff <모듈>`로 모듈마다 비교: `recruiting: next와 rust 기록 169건 일치`, `performance: next와 rust 기록 165건 일치`.
  - 첫 비교에서 performance 차이 14건은 모두 평가 두 건 조회(#139)의 순서였다. `ORDER BY id`가 무작위 UUID라 실행마다 순서가 바뀐다. 그 조회 하나를 기록하지 않게 시험을 고쳤다(단언은 id로 정렬해 그대로 본다).
  - Caddy `@rust path`에 `/api/recruiting /api/performance`, `upstreams.json`에 두 경로 rust. `node scripts/caddy-order.mjs` PASS, `caddy adapt` 종료 코드 0. Caddy 경유 23건 통과, 기록 recruiting 169건, performance 165건 모두 `x-ax-upstream: rust`.
  - command-handoff `-t recruiting.change` 18건 통과(Next 6, 인계 12). 전체 `pnpm test:api` 21개 파일 330건 통과.
  - e2e `pnpm e2e tests/e2e/recruiting.spec.ts tests/e2e/performance.spec.ts tests/e2e/performance-live.spec.ts`: 첫 실행에서 recruiting이 로그인 직후 `page.goto: Navigation to "http://portal:8080/recruiting" is interrupted by another navigation to "http://portal:8080/"`로 실패했다. 단독 재실행 통과, 세 파일 재실행 3건 통과. 로그인 뒤 홈 이동과 겹친 시험 경합으로 본다(API 응답과 무관).
  - 되돌림: Caddyfile과 upstreams.json을 HEAD로 돌리자 두 파일 23건 통과, 업무 요청 upstream next(로그인 `/api/auth`만 rust). 그 뒤 rust로 복원했다.
- 변이 확인: recruiting title 최대 100을 101로, performance 점수 상한 5를 6으로 바꾸자 각 Zod 벡터 시험이 실패했다. 되돌렸다.
- `node scripts/lock-inventory.mjs`: `PASS: rust로 넘긴 모듈의 TS 잠금은 모두 Rust 대응이 있다`(recruiting 잠금은 `crates/org/src/recruiting/service.rs`).
- 호스트: `cargo test --workspace --locked` 298건 통과, 실패 0. `pnpm check` 종료 코드 0. `pnpm test` 34개 파일 247건 통과.
- `scripts/test-clients.ps1 -Stage Web`(ax-t45-dev를 내린 뒤 단독): 종료 코드 0. 검사 프로젝트 `ax-check-web-e075711972`, integration 63개 파일 161건, test:api 21개 파일 330건, Chromium 162건 통과. 로그인 429 재시작 없음.
- 남은 차이: `performance.sensitive_read` 감사의 `changed_fields`는 TS NULL, Rust `[]`(커널 AuditEvent, Task 4.4와 같은 선례). 면접 시각의 UTC 연도가 1보다 작으면 TS는 DB가 ISO 문자열을 읽지 못해 500이고, Rust도 같은 자리에서 500을 낸다.

## 2026-12-15 Task 5.1 타각, 팀 근태, 근무 달력, 공휴일 이관 (ax-time, ax-rules)

- 경로(모두 W 경로, `workspaceRoute`): `GET/POST /api/attendance`, `GET /api/attendance/team`, `GET/POST /api/attendance/calendar`, `GET/POST /api/attendance/calendar/national-holidays`. TS `packages/server/attendance/{service,calendar,national-holidays,schedule,regime-plans}.ts`, `packages/server/leave/{calculation,settlement}.ts`, 계약 `packages/contracts/{attendance,day-work,national-holidays}.ts`를 옮겼다. `/api/attendance/work`, `/api/attendance/regimes`는 Task 5.2까지 Next다.
  - 새 크레이트 `crates/time`(ax-time). operation id `attendanceRead`, `attendancePunch`, `attendanceTeam`, `attendanceCalendar`, `attendanceSaveCalendar`, `attendanceNationalHolidays`, `attendanceApplyNationalHolidays`.
  - 타각: 재전송 비교, ACTIVE 확인, 마지막 타각과 다음 허용 타각, server_time 역행 확인, insert, 감사 `attendance.punch`를 TS 순서대로 재현. 본문 오류는 세부 없는 422 "타각 요청을 확인하세요.".
  - 근무 달력 저장(`attendance.calendar.save`)과 공휴일 반영(`attendance.calendar.national`): `write::authorized_write`와 `command::run`. 잠금 `lock::xact_text(tx, &format!("work-calendar:{org_id}"))`(요청 orgId 원문). 미리보기 version은 TS `digest({datasetVersion, year, rows})`와 같다.
  - ax-rules `attendance`, `day_work`, `national_holidays`(ax-rules가 ax-kernel에 의존). 벡터 `scripts/rule-vectors.mjs`(`crates/rules/tests/fixtures/{attendance,day-work,national-holidays}.json`), Zod 벡터 `scripts/time-zod-vectors.ts`(`crates/time/tests/fixtures/time-zod.json`).
  - 커널: `validate::{js_number_value, parse_id, Fields::exact}`, `version::next`. `trimmed`/`sized`는 문자열 형식 오류 뒤에도 배열과 `length` 키 객체에 Zod 길이 이슈를 낸다. ax-org `parse_id`, `next_version`은 커널 것을 쓴다.
  - 잠금 벡터 `work-calendar org` 추가(12건, 문자열 5건), 커널 개수 시험 갱신, `crates/time/tests/lock_keys.rs`.
  - SQL `.sqlx` 26개 추가, OpenAPI 7개 operation.
- 시험: `tests/api/attendance.test.ts` 9건, `work-calendar.test.ts` 7건, `national-holidays.test.ts` 7건, `command-handoff.test.ts` attendance 9사례. 단위 이관 `crates/rules/tests/{attendance,day_work,national_holidays,overnight_shift}.rs`(6, 9, 8, 4), `crates/time/tests/leave_calculation.rs` 4건, ax-time 단위 10건. TS 단위 시험은 TS 코드가 남아 있어 지우지 않았다(앞선 이관 선례).
- 격리 Compose `ax-t51-dev` 결과(호스트 Rust 도구 `output/migration-261203/tool-env.ps1`):
  - Next 기준선 23건, command-handoff Next 단독 3건 통과. 구현 전 `AX_RECORD_SIDE=rust` 23건 모두 404로 실패.
  - Rust(Caddy 경유) 23건 통과, command-handoff `-t attendance` 9건 통과(Next 3, 인계 6).
  - `api:diff`: `attendance: next와 rust 기록 102건 일치`, `work-calendar: next와 rust 기록 107건 일치`, `national-holidays: next와 rust 기록 99건 일치`.
  - 첫 비교에서 national-holidays 차이 28건은 모두 미리보기 version(실행마다 새 조직, 달력 id가 든 rows의 해시)이었다. 기록된 rows로 TS digest를 다시 계산하면 양쪽 24건 모두 각자 version과 같았다. `scripts/api-diff.mjs`에 이 경로만의 정규화를 더했다: 각 쪽 rows로 해시를 다시 계산해 다르면 실패, 같으면 발급 순번으로 바꾸고, 요청 본문은 발급된 값일 때만 같은 순번으로 바꾼다. 변조한 version은 실패로 잡힌다.
  - Caddy `@rust path`에 `/api/attendance /api/attendance/team /api/attendance/calendar /api/attendance/calendar/*`. `upstreams.json`에 work, regimes는 next, 나머지 rust. `node scripts/caddy-order.mjs` PASS. 4개 GET `x-ax-upstream: rust`, work와 regimes는 next.
  - e2e `pnpm e2e tests/e2e/attendance.spec.ts tests/e2e/work-calendar.spec.ts tests/e2e/profile-nav.spec.ts` 4건 통과.
  - 전체 `pnpm test:api`: 24개 파일 362건 통과(커널 길이 이슈 변경 회귀 없음).
- `node scripts/lock-inventory.mjs`: `PASS: rust로 넘긴 모듈의 TS 잠금은 모두 Rust 대응이 있다`(`crates/time/src/schedule.rs:19`).
- 호스트: `cargo test --workspace --locked` 345건 통과, 실패 0. `pnpm check` 종료 코드 0. `pnpm test` 136개 파일 988건 통과.
- `scripts/test-clients.ps1 -Stage Web`은 돌리지 않았다(Caddy 변경은 4개 경로뿐). 로그인 429 재시작 없음.
- 남은 메모: `list_regime_plans`는 BTreeMap을 돌려준다. Plan/WorkDay 키 순서는 Zod shape 순서라 5.2에서 jsonb 해시에 주의. 연도 `1e400`은 JSON으로 보낼 수 없어 벡터에서 뺐다. 타각 unique 위반은 TS처럼 500이다.

## 2026-12-16 Task 5.1 인수 리뷰와 회귀 검사

- 성공 기준은 공휴일 버전의 실제 해시, 행 직렬화 순서, 요청 재사용 여부를 비교하고, 생성된 근태 API 타입의 필수 키와 null 허용 여부가 TS 계약과 일치하는 것이다. 기존 근태 비교 기록과 공통 커널, HTTP 회귀를 확인한다.
- `2442de5..464bca4` 검토 결과, `scripts/api-diff.mjs`가 양쪽의 해시를 각각 검증한 뒤 행 키 순서를 무시했다. `pnpm exec vitest run tests/unit/api-diff.test.ts`에서 키 순서를 바꾸고 다시 계산한 버전을 통과시키는 실패를 재현했다. 공휴일 GET에 한해 정규화한 행의 직렬화 결과도 비교한다.
- 근태 OpenAPI의 필수 nullable 7개와 선택 non-null 4개를 고쳤다. `pnpm api:generate` 후 Node로 11개 필드를 대조했다. 타각 previousId와 공휴일 반영 orgId는 null을 허용하되 키를 생략할 수 없다.
- `AX_RECORD_ROOT=output/ax-t51-dev/suite/rust`에서 `node scripts/api-diff.mjs`로 attendance 102건, work-calendar 107건, national-holidays 99건 일치. `node scripts/lock-inventory.mjs`, `node scripts/caddy-order.mjs` 통과.
- `cargo test --workspace --locked` 첫 실행은 DB 연결 설정 없이 ax-approval read 5건 실패. 전용 Compose `ax-t51-sqlx-93dc56`의 test-db에서 `pnpm migrate` 후 345건 통과. `pnpm check` 종료 코드 0, `pnpm test` 136개 파일 992건 통과.
- 격리 Compose `ax-t51-review-e3af91` 이미지 빌드 후 `pnpm test:api tests/api/attendance.test.ts tests/api/work-calendar.test.ts tests/api/national-holidays.test.ts` 23건, `pnpm test:api tests/api/command-handoff.test.ts -t attendance` 9건, `pnpm e2e tests/e2e/attendance.spec.ts tests/e2e/work-calendar.spec.ts tests/e2e/profile-nav.spec.ts` 4건 통과.
- `list_regime_plans`는 날짜가 키인 BTreeMap이다. 5.2와 5.3은 날짜로 조회한다. 숫자 1e400은 원시 JSON에 쓸 수 있으나 커널에서 허용한 파서 범위 차이에 속한다.
- 같은 프로젝트의 `pnpm test:api` 전체 회귀 24개 파일 362건 통과. Phase 5 전체 Web 검사는 아직 실행하지 않았다.

## 2026-12-16 Task 5.2 일별 근무와 휴가 신청, HTTP 기준선

- 성공 기준은 일별 근무, 휴가, 야간 교대, 이월 4개 HTTP 파일의 Next 통과와 요청 재전송 시 업무 행, 감사, 저장 해시 확인이다. 시계를 고정해야 하는 이월 잔액, 만료 검사는 별도로 구분한다.
- `ax-t51-review-e3af91`의 test에 현재 tests/api를 읽기 전용으로 연결했다. `pnpm test:api tests/api/day-work.test.ts tests/api/leave.test.ts tests/api/leave-carry.test.ts tests/api/overnight-shift.test.ts` 4개 파일 9건 통과. `pnpm test:integration` 63개 파일 161건 통과(고정 시계 이월 원본 포함).
- `pnpm test:api tests/api/command-handoff.test.ts -t 'attendance|leave.change'` 14건 통과(5.1의 9건과 신규 Next 단독 5건). 아직 Next인 work와 leave의 혼합 인계 10건은 미실행이다.
- Next 반복 실행의 JSONL 두 벌을 Node에서 `scripts/api-diff.mjs`로 비교했다. 첫 비교에서 급여 프로필 ID가 해시에 포함돼 야간 교대의 급여 버전 2개가 달랐다. 시험 전용 프로필 ID를 고정한 뒤 다시 실행한 두 벌은 day-work 39건, leave 34건, leave-carry 15건, overnight-shift 43건이 일치했다. Next와 Rust 간 비교는 아직 실행하지 않았다.
- `pnpm check` 첫 실행의 command-handoff 서식 오류를 Prettier로 수정했다. 최종 `pnpm check` 종료 코드 0, `pnpm test` 992건 통과. `ax-t51-review-e3af91` 전용 자원을 확인해 `down --volumes --remove-orphans`로 내리고 참조가 없는 전용 이미지 6개를 제거했다.

## 2026-12-16 Task 5.2 C 휴가 잔액과 법정 발생분

- 성공 기준은 원본 휴가 잔액의 일반 부여분, 이월 예약/사용/만료, 법정 발생분과 수동 연차의 중복 차감 방지를 고정 시계로 검증하고, 기존 경로를 유지하는 것이다.
- 커널에 `Clock::Db`, `Clock::Fixed`를 추가했다. `cargo test --locked -p ax-kernel --test time`은 구현 전 Clock 부재로 컴파일 실패, 구현 후 7건 통과. `cargo check -p ax-time --locked`에서 SQLx 결과의 Debug 누락을 확인해 수정했다. `cargo sqlx prepare --workspace -- --all-targets`로 신규 쿼리 8개를 생성했다.
- `cargo test -p ax-server --test leave_carry --locked` 2건 통과. 이월 기한인 서울 자정 직전과 직후의 잔액, 예약 취소 후 만료분, 법정 발생분과 수동 부여분의 중복 차감 방지, 취소 이력과 만료 원장을 검증했다. 기존 SQLx 시험 기능과 마이그레이션 실행기를 재사용해 `crates/server/tests/leave_carry.rs`에 두었다. 테스트 데이터는 SQL로 준비했으며, 휴가 변경 서비스의 시계 주입 시험은 남아 있다.
- `cargo test --workspace --locked` 348건, `pnpm check` 종료 코드 0, `node scripts/lock-inventory.mjs` 통과. `pnpm test` 136개 파일 992건은 중지한 worktree 3개의 사본을 포함한다. `pnpm exec vitest run tests/unit --exclude '**/.claude/worktrees/**'`에서 현재 작업 폴더만 34개 파일 251건 통과.
- Node로 기준선 `output/ax-t51-review-e3af91/suite/task52/next`의 미마감 월 응답을 대조했다. plan 키를 Rust Plan 순서로 다시 구성하면 13건 중 12건이 원래 version과 달랐고 원래 키 순서는 13건 모두 일치했다. work 조회와 마감에서 jsonb로 읽은 근무표의 키 순서를 유지해야 한다.
- 전용 DB 프로젝트 `ax-t51-sqlx-93dc56`의 컨테이너, 네트워크, 볼륨 이름을 확인하고 `down --volumes --remove-orphans` 후 해당 자원이 없음을 확인했다. Task 5.2의 HTTP 경로는 아직 Next다.

## 2026-12-16 Task 5.2 일별 근무, 휴가 API 이관

- 성공 기준은 일별 근무와 휴가 조회/변경 4개 operation의 권한, 오류, 잠금, 감사, 해시가 Next와 일치하고 마감 버전과 이월 만료가 유지되는 것이다. HTTP 응답 비교, 혼합 인계, 관련 e2e, 전체 회귀 및 경로 복귀를 검증한다.
- `/api/attendance/work`와 `/api/leave`의 GET/POST를 ax-time에 구현했다. 사원 잠금, 조직 범위, 타각 정정과 마감, 휴가 재인가와 요청 ID, 잔액, 감사를 TS 순서와 대조했다. 근무표는 DB의 원래 plan 키를 유지하고 달력에 따라 weekdays와 daysOff만 교체한다. 마감된 날은 저장된 JSON과 버전을 유지한다.
- `pnpm exec tsx scripts/time-zod-vectors.ts`로 근무 명령 22개를 추가했다. 독립 리뷰에서 지적한 UTF-16 경계 사례를 `cargo test -p ax-time --locked --lib`로 재현했다. 시각에 두 단위 문자가 있으면 TS가 추가하는 plan 오류까지 일치하도록 고쳤다. 최초 SQLx 검사에서 정정일의 date/text 차이와 단위 시험의 boxed slice 타입을 수정했다.
- `pnpm exec tsx scripts/command-vectors.mjs leave`로 7개 operation의 26개 사례를 생성했다. 단독 생성 시 일련번호가 달라지므로 새 데이터로 `cargo test --locked -p ax-time --lib leave::dto::tests::hash_input_matches_ts_vectors`에서 leave.change 9개 직렬화와 해시를 대조한 뒤 기존 fixture를 복원했다. 기존 벡터도 통과했다.
- `ax-t52-sqlx-6bd173`에서 `pnpm migrate`, `cargo sqlx prepare --workspace -- --all-targets`(신규 41개), `pnpm api:generate` 실행. OpenAPI는 기존 경로와 스키마 변경 없이 경로 2개, operation 4개를 추가했다.
- `cargo test --locked -p ax-time -p ax-kernel`, `cargo test -p ax-server --test leave_carry --locked` 3건 통과. 고정 시계로 이월 동시성, 권한 축소 후 재전송, 승인, 만료, 취소, 이력과 감사까지 서비스에서 확인했다.
- `ax-t52-http-2d8c10`에서 `pnpm test:integration` 161건, `pnpm test:api`의 day-work, leave, leave-carry, overnight-shift, work-calendar 5개 파일 16건이 Next, Rust, Next 복귀에서 각각 통과했다. `pnpm test:api tests/api/command-handoff.test.ts -t 'attendance|leave.change'` 24건 통과. 새 operation 5개는 Next/Rust 동시 재전송을 각 20회 검증했다.
- 첫 응답 비교에서 휴가 승인과 마감의 처리 순서에 따라 서로 다른 409 문구가 나왔다. 승인 전 마감과 승인 잠금 대기 후 마감을 나눠 두 문구를 모두 단언했다. 관리자 조회 200, 다른 조직 조회 403도 추가했다. 비교 도구는 바꾸지 않았다.
- `node scripts/caddy-order.mjs`, `node scripts/lock-inventory.mjs` 통과. 복귀 후 Rust로 다시 전환했다. 격리 스택에서 Node fetch로 work와 leave는 rust, regimes, leave/accrual, leave/promotion은 next, 비인증 GET 401과 private, no-store를 확인했다. 신규 POST 두 경로는 교차 출처 403, 잘못된 콘텐츠 형식 422, 미인증 401 순서를 검증했다.
- `pnpm e2e tests/e2e/day-work.spec.ts tests/e2e/leave.spec.ts tests/e2e/overnight-shift.spec.ts tests/e2e/leave-accrual.spec.ts` Chromium 5건 통과. e2e 전 Next와 e2e 후 Rust 비교에서는 이월 시험이 생성한 정책으로 야간 교대의 정책과 잔액이 달랐다. 같은 DB 상태로 다시 실행해 `pnpm api:diff` 일치 확인. `output/ax-t52-http-2d8c10/suite/caddy-compare`(e2e 전 Caddy 양쪽), `suite/recheck`(e2e 후 Next와 Rust) 모두 day-work 39건, leave 37건, leave-carry 15건, overnight-shift 43건, work-calendar 107건으로 각각 241건 일치했다.
- `cargo test --workspace --locked` 357건, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `pnpm check` 통과. `pnpm test`가 표시한 170개 파일 1,241건은 다른 worktree 4개의 시험을 포함한다. `pnpm exec vitest run tests/unit --exclude '**/.claude/worktrees/**'`로 현재 작업 폴더만 34개 파일 251건 통과했다.
- `ax-t52-suite-9bf16a`에서 최종 이미지로 `pnpm test:api` 전체 28개 파일 386건 통과. 작업 전용 Compose 프로젝트 3개의 자원과 이름을 확인한 뒤 각각 `down --volumes --remove-orphans`를 실행했다. 참조 컨테이너가 없는 전용 이미지 12개를 제거했다. 다른 프로젝트는 보존했다.
- 독립 리뷰에서 지적한 UTF-16 오류와 관리자 조회 시험을 보완하고 재검토했다. `git diff --cached --check` 통과. Phase 5 전체 Web, Devices, P1 검사는 이번 Task에서 실행하지 않았다.

## 2026-12-17 Task 5.3 근로시간제

- 성공 기준은 조회, 배정, 정산이 TS와 같은 권한, 조직/기간 범위, 판정, 정산 버전, 요청 ID 멱등성과 감사 결과를 내는 것이다. 근태와 급여 HTTP 기준선, 교차 재전송, 규칙 벡터, Caddy 전환과 복귀, 관련 e2e와 전체 회귀로 검증한다.
- `45fb29a` 기준 격리 Compose `ax-t53-http-91fc62`에서 `pnpm test:integration` 63개 파일 161건 통과. 전환 전 Rust 직접 호출은 조회, 배정, 정산 3개 모두 404였다.
- `pnpm test:api tests/api/work-regimes.test.ts tests/api/work-regime-payroll.test.ts` Next 기준선 10건 통과. Next 반복 실행의 기록을 `scripts/api-diff.mjs`로 대조해 88건, 43건 일치. 미확정 정산 응답의 원래 배정, 일별 근거와 계산 결과로 version 18건을 다시 계산해 확인했다. 배정으로 발급한 ID는 재전송, 감사와 저장 결과 비교를 마친 후 해당 시험의 조회와 마감에서만 고정했다.
- `pnpm test:api tests/api/command-handoff.test.ts -t attendance.regime` Next 단독 2건 통과. 실제 발급 ID를 사용하고, 타각에 500밀리초를 포함했다. `pnpm exec tsx -e`로 현재 TS 계약과 attendance 명령 벡터의 직렬화 및 해시를 비교해 배정 26건, 정산 3건 일치.
- 독립 검토에서 초가 없는 과거 마감 시각을 Rust가 거부하는 차이를 발견했다. `cargo test --locked -p ax-rules --test attendance minute_precision_in_legacy_settlements_matches_js_dates`에서 실패를 재현했고 명시적 시간대가 붙은 분 단위 ISO 시각 처리를 보완한 뒤 `cargo test -p ax-rules --locked --test attendance` 7건 통과. 마감의 새 구간 시험도 추가했다.
- 근로시간제 규칙, 조회, 배정과 정산을 Rust로 이관했다. 조회와 변경에서 현재 행 범위와 사원 연결을 다시 확인하고, 검토 메모는 관리 권한이 있는 타인에게만 제공한다. 마감 당시의 원본 구간, 승인 휴가와 유급 부재를 구분했다. 정산 버전은 DB의 배정 JSON과 일별 근거의 키 순서를 유지한다.
- `pnpm exec tsx scripts/rule-vectors.mjs work-regimes`, `cargo test --locked -p ax-rules --test work_regimes`로 월말 6건, 배정 검증 22건, 정산 24건, 검토 조치 9건을 대조했다. 이슈 코드 37종을 포함한다. `pnpm exec tsx scripts/command-vectors.mjs attendance`로 단독 생성한 벡터와 기존 벡터 모두 `cargo test --locked -p ax-time --lib regime::dto::tests::hashes_match_ts_call_sites`에서 29개 입력의 바이트와 해시가 일치했다. 단독 생성 시 달라진 일련번호는 기존 fixture로 복원했다.
- `ax-t53-sqlx-f6b24a`의 test-db에서 `pnpm migrate`, `cargo sqlx prepare --workspace -- --all-targets`(신규 쿼리 17개), `pnpm api:generate` 통과. OpenAPI에 경로 2개, operation 3개, 스키마 16개를 추가했고 기존 경로와 스키마 변경, 누락 참조는 없었다.
- `cargo test --locked -p ax-time -p ax-rules`, `cargo test --workspace --locked` 367건, `SQLX_OFFLINE=true`로 `cargo check --locked --offline --workspace --all-targets`, `pnpm check`, `node scripts/lock-inventory.mjs`, `node scripts/caddy-order.mjs` 통과. `pnpm test` 170개 파일 1,241건은 다른 worktree 4개를 포함한다. `pnpm exec vitest run tests/unit --exclude '**/.claude/worktrees/**'`로 현재 폴더의 34개 파일 251건 통과를 확인했다.
- `ax-t53-http-91fc62`에서 Rust 직접, Caddy 전환 후, Next 복귀에서 근무제/급여 연계 HTTP 10건씩 통과. `pnpm api:diff work-regimes` 88건, `pnpm api:diff work-regime-payroll` 43건 일치. 직접 비교와 Caddy 양쪽 비교의 기록 위치는 `output/ax-t53-http-91fc62/suite/task53`, `suite/caddy-pair`다. 비교 스크립트는 바꾸지 않았다.
- 전환 후 `pnpm test:api tests/api/command-handoff.test.ts -t attendance.regime` 6건 통과. 배정과 정산 각각 Next와 Rust에 동일 요청을 동시에 20회 보냈고, 실제 배정 ID와 밀리초 타각으로 두 서버의 미리보기와 버전을 대조했다. 명령과 감사의 요청 계정, 업무 행 수, 월마감 직후 이전 버전의 409와 새 버전의 확정을 확인했다.
- Rust로 다시 전환해 격리 스택의 Node fetch로 근태 5개 요청은 rust, 연차 발생과 사용촉진은 next, 미인증 401과 private, no-store를 확인했다. 신규 POST 두 경로는 교차 출처 403, 잘못된 콘텐츠 형식 422, 미인증 401을 확인했다.
- `pnpm e2e tests/e2e/work-regimes.spec.ts` Chromium 3건 통과. `pnpm e2e tests/e2e/day-work.spec.ts tests/e2e/work-calendar.spec.ts tests/e2e/leave.spec.ts tests/e2e/overnight-shift.spec.ts tests/e2e/attendance.spec.ts` 6건 통과.
- `ax-t53-suite-d8f416`에서 최종 이미지로 `pnpm test:api` 전체 30개 파일 402건 통과. 독립 검토에서 지적한 과거 시각 처리, 시험의 계정 대조, 사원/조직별 정리 범위와 구버전 오류 검증을 보완했다. 재검토에서 미해결 Critical/Important는 없었다.
- 격리 Compose 3개의 프로젝트와 자원 이름을 확인하고 각각 `down --volumes --remove-orphans`로 정리했다. 컨테이너 참조가 없는 전용 이미지 12개도 제거하고 잔여 자원이 없음을 확인했다. `git diff --cached --check` 통과. Phase 5 전체 Web, Devices와 P1은 이번 Task에서 실행하지 않았다.

## 2026-12-17 Task 5.4 연차 발생과 5.5 사용촉진

- 성공 기준은 연차 검토/반영, 촉진 통지/확인/계획/지정에서 현재 권한, 기한, 근거와 잔액, 요청 해시, 잠금, 감사가 TS와 같고 두 모듈의 HTTP 비교, 고정 시계, 교차 인계, e2e, 전체 회귀와 복귀 검증이 통과하는 것이다.
- `1bef9c6`에서 출발해 두 모듈을 병렬로 이관했다. `ax-l54-http-943f50`의 `pnpm test:integration` 63개 파일 161건 통과. `pnpm test:api tests/api/leave-accrual.test.ts tests/api/leave-promotion.test.ts` Next 7건과 `pnpm test:api tests/api/command-handoff.test.ts -t 'leave.statutory|leave.promotion'` Next 단독 6건 통과.
- `pnpm exec tsx scripts/leave-accrual-vectors.ts`로 계산 60건, 사유 코드 23종을 대조했다. `pnpm exec tsx -e`로 TS의 현행 요청 스키마와 검토 8건, 반영 1건, 사용촉진 8건의 입력 및 해시 일치를 확인했다. Rust의 `cargo test --locked -p ax-time -p ax-rules`도 기존 명령 벡터 17건과 규칙 시험을 통과했다.
- 최초 컴파일에서 정수 변환 오류 매핑과 SQLx 스냅샷 Debug 누락을 수정했다. 검토 증빙을 UTF-16 단위로 세던 차이를 TS 실제 계약과 Rust 실패 사례로 재현했다. 코드 포인트 기준 500자와 출근 인정 증빙 160자 경계로 수정했다. Clippy의 불필요한 참조 2개도 바로잡았다.
- `ax-l54-sqlx-7f942b`의 test-db에 `pnpm migrate` 적용. `cargo sqlx prepare --workspace -- --all-targets`로 신규 31개 쿼리, `pnpm api:generate`로 기존 경로와 스키마 변경 없이 5개 경로 6개 operation 생성. 누락 참조가 없음을 확인했다.
- `cargo test --locked -p ax-server --test leave_promotion` 3건 통과. 기존 마이그레이션 실행기와 SQLx 시험을 사용해 서버 시험에 배치했다. 고정 시계로 1차/2차 기한, 회신과 계획, 지연 발송, 만료 후 보상 근거를 검증했다. 반려와 승인 요청이 함께 남아도 승인분만 사용으로 계산하는 원장도 확인했다.
- `pnpm api:diff leave-accrual` 62건, `pnpm api:diff leave-promotion` 63건이 각각 일치했다. 비교 기록은 `output/ax-l54-http-943f50/suite/task54`, `suite/caddy-pair`에 있다. 비교 도구 변경은 없다.
- Caddy 경유 7건, Next 복귀 7건, 인계 18건 통과. 검토, 반영, 1차 촉구, 열람, 계획, 2차 지정에 각 20회 Next/Rust 동시 전송으로 업무 행과 감사의 단일 반영을 확인했다. Rust로 재전환하고 격리 환경에서 Node fetch로 휴가 경로와 인접 교육, 복리후생 upstream을 대조했다. 신규 POST 세 경로의 교차 출처 403, 잘못된 콘텐츠 형식 422, 미인증 401과 private, no-store도 확인했다.
- `pnpm e2e tests/e2e/leave-accrual.spec.ts tests/e2e/leave.spec.ts` Chromium 3건, `cargo test --workspace --locked` 382건, `pnpm check`, `node scripts/caddy-order.mjs`, `node scripts/lock-inventory.mjs` 통과. `pnpm test` 170개 파일 1,241건은 다른 worktree를 포함한다. `pnpm exec vitest run tests/unit --exclude '**/.claude/worktrees/**'`로 현재 작업 폴더 34개 파일 251건 통과.
- 독립 검토 후 고정 키 충돌과 시험 정리 범위를 보완했다. 기존 키를 검사하고 생성한 정책/사원에 한해서만 정리한다. 인계 시험은 통지 ID의 대소문자 변경이 항상 구분되도록 하고, 기한 외 통지 뒤 보상 근거 시험을 추가했다. 재검토에서 미해결 Critical/Important는 없었다.
- 최종 이미지 `ax-l54-suite-c4226d`에서 `pnpm test:api` 전체 32개 파일 427건 통과. 전용 프로젝트 3개에서 자원 소유를 확인한 뒤 `down --volumes --remove-orphans`를 실행하고 참조 없는 전용 이미지 12개를 제거했다. `git diff --cached --check` 통과. Phase 5 전체 Web과 Devices, P1은 이번 작업에서 실행하지 않았다.

## 2026-12-17 Task 5.6 교육과 5.7 복리후생

- 성공 기준은 교육 과정과 모집, 필수 교육과 이수, 복리후생 정책과 신청, 승인/반려/회수에서 권한과 한도, 버전, 서명, 동시 처리 효과와 감사가 기존 TS와 같은 것이다. Next/Rust HTTP 응답과 복귀, 관련 e2e 및 Phase 5 Web 전체 검증으로 확인한다.
- `c5d8e70` 기준 교육 6개와 복리후생 5개 operation을 병렬 이관했다. `cargo metadata --offline --format-version 1`로 기존 의존성 연결만 갱신했다. 실제 교육 신청용 ID는 TR과 18자리 16진 문자열이며 회차가 없는 기존 신청도 허용한다. 좌석 함수는 문자열을 받고 미연계일 때 None을 반환한다. 기존 TS와 같이 회차 생성 시에 교육 과정명을 신청용 테이블에 저장한다.
- `ax-t56-http-6ac44b`의 `pnpm test:integration` 161건 통과. 최초 복리후생 경합 시험 2건은 두 번째 요청의 간접 잠금을 확인하지 못해 실패했다. 대기 사슬을 별도 연결에서 확인하도록 수정했다.
- 독립 리뷰에서 전사 관리자의 계정과 사원 소속이 어긋날 때 본인 신청이 결재함에 노출되고 자기 심사가 가능함을 발견했다. `pnpm test:api tests/api/benefits.test.ts -t 전사`로 Next에서, 전체 복리후생 시험으로 Rust에서 수정 전 실패를 확인했다. 양쪽 서비스에서 자기 심사는 계정에 연결된 사원 ID로 차단하고 신청 자격은 현재 소속을 계속 검증한다. 수정 후 본인 미노출, 승인/반려/신규 신청 거절과 업무 행, 명령, 성공 감사 불변을 확인했다.
- `pnpm test:api tests/api/training.test.ts tests/api/required-training.test.ts tests/api/benefits.test.ts` 14건이 Next, Rust 직접, Caddy, Next 복귀에서 각각 통과했다. `pnpm api:diff` 비교는 training 44건, required-training 52건, benefits 138건 일치. `output/ax-t56-http-6ac44b/suite/task56`, `suite/caddy-pair`에서 확인했다. 신청 검토와 제출, 결재 등 Next에 남은 연계 호출은 실행마다 바뀌는 접수번호와 검토 토큰 때문에 training-approvals.jsonl에 분리해 HTTP 상태, upstream과 접수번호의 DB 일치, 토큰 형식과 재사용을 단언했다. 기존 시험 기록과 새 기록 모두 검토 토큰 원문을 제외했다.
- `pnpm test:api tests/api/command-handoff.test.ts -t 'training[.]|benefits[.]'` Next 단독 8건, 전환 후 24건 통과. 8종 각각 20회 동시 재전송을 확인했다. 교육 정리는 생성한 ID만 쓰도록 보완한 뒤 24건을 재실행했다.
- `node scripts/lock-vectors.mjs`로 예산 잠금 포함 13건을 생성했다. `node scripts/lock-inventory.mjs`, `node scripts/caddy-order.mjs` 통과. Rust 재전환 후 교육, 필수 교육, 복리후생과 인접 신청, 결재선, 급여의 미인증 401, upstream과 캐시 헤더를 확인했다.
- `ax-t56-sqlx-6ac44b`의 test-db에 `pnpm migrate`, `cargo sqlx prepare --workspace -- --all-targets`(51개 추가), `pnpm api:generate` 통과. `cargo test --locked -p ax-approval -p ax-pay -p ax-kernel`은 교육 4개와 복리후생 11개 벡터를 포함해 통과했다. `cargo test -p ax-server --locked --test training_seats` 2건에서 기존 교육 과정, 승인 상태별 좌석, 버전과 잠금 강도를 직접 확인했다.
- `cargo test --workspace --locked` 첫 실행의 메타데이터 메모리 매핑 오류 후 CARGO_BUILD_JOBS=2로 다시 실행해 392건 통과. `pnpm check`, `pnpm test` 1,241건(다른 worktree 포함), `pnpm exec vitest run tests/unit --exclude '**/.claude/worktrees/**'` 251건 통과. 인계 시험 정리 범위 보완 후 해당 파일의 Prettier, ESLint와 `pnpm typecheck` 통과.
- `pnpm e2e tests/e2e/training.spec.ts tests/e2e/required-training.spec.ts tests/e2e/benefits.spec.ts tests/e2e/payroll-live.spec.ts` Chromium 7건 통과. 두 격리 프로젝트 전용 자원 확인 후 각각 `down --volumes --remove-orphans`와 참조가 없는 전용 이미지 6개 제거를 마쳤다. Web 전체 검사는 별도로 기록한다.

- Phase 5 마지막 커밋 `bf5f070`에서 `./scripts/test-clients.ps1 -Stage Web` 종료 0. 격리 프로젝트 `ax-check-web-c385d220f4`의 통합 63개 파일, API 35개 파일, Chromium 162건 통과, 1건 건너뜀. 종료 후 해당 프로젝트 컨테이너가 없는 것을 확인했다.

## 2026-12-17 Phase 6 결재

- 성공 기준은 결재선 정책, 교육 신청, 결재함과 상세/결정/회수의 권한과 단계, 좌석, 영수 번호, 검토 토큰, 재전송 및 감사가 기존 TS와 같고 교육과 구매 스냅샷이 동일하게 보이는 것이다. Next 기준선과 Rust 비교, 동시 요청, 연계 업무와 Web 전체 회귀를 확인한다.

- 6.1 결재선 정책, 6.2 교육 신청, 6.3 결재함과 결정을 함께 이관했다. 구매 상세는 동일 읽기 트랜잭션에 `ax-purchasing` 어댑터를 주입한다. 공유 버전 검사는 i64 입력을 잘라내지 않는다. 검토 토큰은 동일 초안을 양쪽에서 원문 대조하고 기록에는 발급과 재사용 관계만 남긴다. 접수번호는 DB 순번 대조 후 기록에서 문서별로 치환한다.
- `pnpm test:api` 결재선, 교육 초안, 결재함, 교육, 필수교육 5개 파일 28건이 Next, Rust 직접, Caddy 전환과 Next 복귀에서 각각 통과했다. 첫 Next 실행의 목록 건수 실패는 앞서 상신한 활성 계정 사례를 뒤로 분리하고 재검증했다. `pnpm api:diff`로 직접 비교와 Caddy 양쪽 모두 61, 80, 96, 44, 52건 일치. 기록에 검토 토큰 원문이 없음을 확인했다.
- `command-handoff.test.ts`의 Next 단독 5건, 혼합 포함 15건 통과. 5개 명령에 각각 Next/Rust 동시 요청 20회로 업무 결과, 해시, 성공 감사를 확인했다. `node scripts/caddy-order.mjs`, `node scripts/lock-inventory.mjs` 통과. 재전환 후 결재 경로 3개 401, rust, private, no-store와 구매 신청 및 급여 next 확인.
- `pnpm exec tsx scripts/command-vectors.mjs`로 전체 재생성 후 기존 기준값과 일치. `cargo sqlx prepare --workspace -- --all-targets`, `pnpm api:generate` 통과. 교육 생성/수정 oneOf가 각 입력에서 한 분기만 선택되는지 Node로 검사했다. 최초 Rust 검토 토큰 시험은 기준값 생성용 UUID의 버전과 변형 비트가 달랐다. Node로 재현하고 입력을 수정한 후 `cargo test --workspace --locked` 402건 통과.
- `pnpm check` 종료 0. `pnpm test` 1,241건(다른 worktree 포함), `pnpm exec vitest run tests/unit --exclude '**/.claude/worktrees/**'` 현 작업 폴더 251건 통과. `pnpm e2e` 결재, 신청, 구매, 교육, 홈, 초안 탐색 9개 파일 Chromium 34건 통과. 격리 프로젝트 ax-t61-http-8b6d14, ax-t61-sqlx-8b6d14의 자원을 확인한 뒤 각각 `down --volumes --remove-orphans` 실행, 참조 없는 전용 이미지 6개 제거. Phase 6 Web 전체 검사는 별도로 기록한다.

## 2026-12-17 Task 7.1, 7.5 병렬 준비

- 성공 기준은 회계 전기, 계정, 전표, 보고서, 월 마감과 기본급/세무 기준의 권한, 금액, 잠금, 재전송, 감사 결과를 TS와 일치시키고 기존 업무 연계와 Next 복귀를 확인하는 것이다. Phase 6을 검증하는 동안 독립 파일부터 준비한다.

## 2026-12-17 Task 7.6, 8.8 독립 시험 준비

- 지급 일정, 원천징수, 사회보험 예상은 TS 계산 벡터와 일치하고, 설비 보전은 조직별 잠금, 권한 및 작업 상태를 재현해야 한다. 연계 경로 전환 전에 별도 파일에서 시험과 구현을 준비한다.

## 2026-12-17 Task 7.2, 7.3 병렬 준비

- 성공 기준은 정산, 대변, 은행, 재고 회계 및 고정자산의 금액, 잔액, 월 마감, 잠금과 처리 권한이 TS와 일치하는 것이다. 7.1 전기 함수를 이용하며 통합 이전에는 분리된 파일에서만 준비한다.

## 2026-12-17 Task 7.4, 7.7 병렬 준비

- 재고평가는 원천 수불 금액과 원장 잔액, 재고 잠금이 일치하고 급여는 유효한 시점의 급여, 과세 및 근무 기준으로 계산과 확정, 대장 조회를 재현해야 한다. 선행 모듈과 별개인 준비 폴더에서 구현한 뒤 의존 순서대로 연결한다.

## 2026-12-17 Task 7.9 병렬 준비

- 퇴직과 퇴직금은 확정 시 재직 상태와 연결 계정 권한, 지급과 회계 전기 및 감사 기록을 원본과 대조한다. 원본 산식의 가상 시험 벡터와 HTTP 경합 시험을 준비한다.

## 2026-12-17 Task 8.1 구매 준비

- 구매 초안, 검토, 상신, 발주, 확정과 입고를 6.3 구매 스냅샷에 연결한다. 인계 시험은 주문별 수량 및 중복 입고 방지, 역할별 접근 범위와 결재 원문 일치를 확인해야 한다.

## 2026-12-17 Task 7.8 지급 대사 준비

- 지급 대사와 파일 내려받기는 생성 시점의 금액, 지급 근거, 재인가, 실패 감사 및 월 잠금을 확인한다. XLSX는 원본과 셀 단위로 비교하고 응답 헤더도 대조한다.

## 2026-12-17 Phase 6 Web 품목 표시 회귀

- 성공 기준은 부적합 목록에서 1440px 화면의 품목 코드와 이름이 셀 안에 표시되고, 390px 화면의 상세와 작업 처리 흐름이 유지되는 것이다. 이전 실패와 같은 코드로 재현하고 검사 기준과 공통 DataGrid는 유지한다.
- 결재 커밋 b3dd47c로 `./scripts/test-clients.ps1 -Stage Web`을 실행했다. ax-check-web-e4830ccef6에서 통합 63개 파일, API 38개 파일 통과, Chromium 161건 통과, 1건 건너뜀, 1건 실패로 종료 1. 실패한 nonconformance.spec.ts 161행은 Phase 3에서도 발생한 품목명 잘림이다.
- 격리 프로젝트 ax-t6w-http-8de233에서 `pnpm e2e tests/e2e/nonconformance.spec.ts`의 무작위 접미사를 실패 당시 값 7545a30e로 정한 임시 사본으로 확인했다. 기존 표시 폭 198px, 내용 폭 200px로 실패했다. 품목 열의 minWidth만 216px로 넓혔다. 이전 포털 번들에서는 같은 실패를 확인했고 `pnpm exec vite build --config apps/web-portal/vite.config.ts --outDir ../.././output/ax-t71-http-e82ad5/portal` 후 같은 조건에서 214px/214px로 통과했다. 원본 그대로 `pnpm e2e tests/e2e/nonconformance.spec.ts --repeat-each=2`도 두 번 통과했다. 1440px 품목명, 390px 상세, 격리와 해제 흐름을 포함한다. 원본 시험과 공통 표는 변경하지 않았다. 컨테이너, 네트워크와 볼륨을 정리했다. 전체 Web 재검증은 후속 이관분과 함께 수행한다.

## 2026-12-17 Task 7.1, 7.5, 8.8 이관 결과

- 회계 기본 API 8개, 기본급과 과세 프로필 4개, 설비 보전 2개를 Rust로 전환했다. 재고 잠금 목록은 실제 호출처인 매입 청구로 좁히고, 회계 기본 경로는 전체 경로로만 매칭해 미이관 은행과 매입 청구를 구분했다. 별도 전기 함수는 급여와 자산에서 재사용한다. 금액은 원 단위 문자열을 유지한다.
- b3dd47c의 Next 이미지와 신규 HTTP 시험으로 동일 작업에 조직 UUID 대소문자를 달리한 두 관리자의 종료와 실적 등록이 모두 성공함을 재현했다. 과세 프로필 시험은 단독 필터 시 앞선 기준 등록이 없어 예상보다 일찍 실패했다. 파일 전체를 실행해 50건 이전의 확정 급여 근거가 취소 가능으로 표시되는 문제를 재현했다. 양쪽 구현에서 작업 행 잠금과 조건부 갱신을 적용하고, 최신 이력과 기준일 프로필을 함께 확인한다.
- `node scripts/lock-vectors.mjs` 15개, `cargo test --locked -p ax-kernel --test write sha256_key_matches_ts_vectors` 통과. 최초 오프라인 `cargo check`는 신규 쿼리 캐시 미생성으로 종료 101. 임시 로컬 PostgreSQL 시작과 정리를 묶은 명령은 자동 승인 검토에서 차단돼 실행되지 않았다. 격리 Compose의 전용 DB에서 `pnpm migrate`, `cargo sqlx prepare --workspace -- --all-targets`, `pnpm api:generate`, `cargo clippy --workspace --all-targets --locked -- -D warnings` 통과.
- `pnpm test:api` 회계, 마감, 기본급, 과세, 설비 5개 파일의 Next, Rust 직접, Caddy 전환 각 21건 통과. `pnpm api:diff` 직접 비교 85, 43, 47, 55, 82건 일치. 전표번호는 DB와 대조한 뒤 기록에서만 문서별로 치환한다. 연계 지급 대사는 전표번호와 세액, 급여액을 대조하고 별도 JSONL로 기록했다. 이 호출은 312건 비교에서 제외했다.
- `command-handoff.test.ts` Next 단독 17건, 혼합 포함 51건 통과. 명령별로 혼합 동시 요청 20회, 요청 ID와 변경 본문, 해시, 감사와 업무 결과를 확인했다. `node scripts/caddy-order.mjs`, `node scripts/lock-inventory.mjs` 통과. 경로별 upstream과 private, no-store 확인.
- `cargo test --workspace --locked` 426건, `pnpm check` 종료 0. `pnpm test` 1,241건(다른 worktree 포함), `pnpm exec vitest run tests/unit --exclude '**/.claude/worktrees/**'` 현재 251건 통과.
- Next 복귀 HTTP 21건과 Caddy 양쪽 312건 비교 통과. Rust로 다시 전환한 후 응답 주체와 캐시 정책을 재확인했다.
- `pnpm e2e` finance, finance-periods, asset-disposal, pay-profiles, maintenance의 Chromium 6건 통과. ax-t71-http-e82ad5, ax-t71-sqlx-e82ad5 자원 이름과 라벨을 확인한 뒤 각 프로젝트에서 `down --volumes --remove-orphans`를 실행했다. 참조가 끝난 테스트 전용 이미지와 ax-t6w-http-8de233의 남은 별칭도 정리했다.

## 2026-12-17 Task 8.2 생산 준비

- 생산 기준, 품질 검사와 재고 전기는 TS의 수량 정밀도, LOT와 원가 연결, 권한, 조직별 잠금, 명령별 멱등 처리와 일치해야 한다. 회계 전기와 재고평가의 실제 함수 경계를 사용해 독립 파일로 준비한다.

## 2026-12-17 Task 8.3 구매 견적과 반품 준비

- 견적 선정과 잔량별 전환, 반품의 수량과 전기, LOT 이력을 TS와 일치시킨다. 구매와 재고 전기 쪽의 공개 함수를 공유하고, 서로 다른 담당자의 중복 처리와 요청 ID 재생을 확인한다.

## 2026-12-17 Phase 6 Web 재검증

- `4bed6f2`에서 `./scripts/test-clients.ps1 -Stage Web`을 다시 실행해 종료 0을 확인했다. 전용 프로젝트 ax-check-web-a6f9f15c84의 통합 63개 파일, API 43개 파일 통과, Chromium 162건 통과와 1건 건너뜀. 첫 실행에서 실패한 부적합 품목 표시도 통과했다. 실행이 끝난 뒤 해당 프로젝트 컨테이너가 없음을 확인했다.

## 2026-12-17 Task 7.2, 7.3, 7.4, 7.6 이관 결과

- 정산, 은행, 크레딧, 재고 회계, 자산, 재고평가, 지급 일정과 원천징수 및 사회보험 예상을 Rust에 연결했다. 기존 세액표 파일을 포함하고 요청 계약의 상용 근로자 조건을 true로 제한했다. 원천징수와 보험은 TS 산식과 이 저장소의 기준표로 대조했다.
- `node scripts/lock-vectors.mjs` 16건 생성. `pnpm exec tsx scripts/rule-vectors.mjs social-insurance payroll-tax` 실행, `cargo test --offline --locked -p ax-rules` 51건 통과. 초기 오프라인 검사에서 새 쿼리 캐시 80개가 없어 종료 101. `pnpm migrate`, `cargo sqlx prepare --workspace -- --all-targets`, `pnpm api:generate`, `cargo clippy --workspace --all-targets --locked -- -D warnings` 통과.
- 기존 Next에서 재고평가 대문자 조직 UUID가 같은 소문자 잠금을 기다리지 않음을 확인했다. 잠금 키만 표준 UUID로 통일하고 응답과 해시의 입력 원문은 보존했다. 잔량이 부족한 대량 출고는 임시 원가 변환 전에 거부하는 시험도 추가했다.
- `pnpm test:api` 11개 파일의 Next, Rust 직접, Caddy 전환과 Next 복귀 각 41건 통과. `pnpm api:diff` 직접 및 Caddy 양쪽 모두 회계 85, 기간 43, 은행 73, 재고 회계 38, 크레딧 46, 자산 41, 처분 60, 재고평가 43, 지급 일정 81, 기본급 47, 세무 55건으로 총 612건 일치. 재고평가의 연계 생산, 판매, 외주 및 세무의 연계 지급 대사는 별도 JSONL로 검증하여 612건에서 제외했다.
- `command-handoff.test.ts` 관련 시험은 기존 7.1 포함 전환 전 29건, 전환 후 57건 통과. 19개 명령마다 혼합 동시 요청 20회를 검증했다. `node scripts/caddy-order.mjs`, `node scripts/lock-inventory.mjs`, upstream, private, no-store 확인. `pnpm e2e` 자산, 처분, 은행, 판매 반품, 재고평가, 지급 일정, 보험 7건 통과.
- `cargo test --workspace --locked` 449건, `pnpm check` 종료 0, `pnpm test` 1,241건(다른 worktree 포함), 현 작업 폴더 단위 시험 251건 통과. ax-t72-http-26af19와 ax-t72-sqlx-26af19 라벨과 이름 확인 후 각각 `down --volumes --remove-orphans`와 전용 이미지 6개 정리. 전용 빌드 경로와 미사용 상태를 확인하고 `cargo clean --profile dev`로 ax-server, ax-approval, ax-pay, ax-finance, ax-ops의 개발 산출물 56.9GiB를 정리했다.

## 2026-12-17 Task 7.7, 7.8, 7.9 이관 결과

- 급여 계산과 일괄 확정, 급여 대장, 지급 대사와 XLSX, 퇴직과 퇴직금 경로를 Rust로 전환했다. 7.8은 rust_xlsxwriter로 쓰고 Rust 시험은 calamine으로 검증한다. 퇴직 시 사원 및 계정 상태와 권한 버전을 한 트랜잭션에서 처리한다.
- 기존 이미지에서 `pnpm test:api tests/api/payroll-payout.test.ts` 3건 중 중복 월의 파일명 시험이 실패했다. 검증한 10월 자료의 파일명이 11월로 나왔다. 양쪽 모두 검증한 마지막 귀속월과 파일명을 일치시켰다. 15자리 초과 금액, 수식으로 보이는 사번과 이름, 2명 및 26명 자료의 셀 440개 값과 타입, 대사 권한과 실패 감사를 확인했다. 과거 급여 검증 근거 미입력은 null로 유지하고 원천 급여 금액 유실 시 확정은 409로 처리한다.
- `pnpm test:api` 8개 파일로 Next, Rust 직접, Caddy 전환, Next 복귀 각 21건 통과. `pnpm api:diff` 직접 및 Caddy 각각 급여 44, 일괄 45, 보험 31, 기본급 근거 40, 지급 대사 40, 퇴직 56, 퇴직금 61, 퇴직세 17건으로 총 334건 일치. XLSX는 셀과 헤더를 대조했다. 보험 연계의 별도 대사 조회는 전표를 DB와 확인하고 별도 JSONL에 기록해 334건에서 제외했다.
- `command-handoff.test.ts` 기존 급여 경로 포함 전환 전 31건, 전환 후 57건 통과. 명령 19종에 혼합 동시 요청 각 20회를 포함했다. `node scripts/caddy-order.mjs`, `node scripts/lock-inventory.mjs` 통과. 재전환 후 급여, 대장, 대사, 내려받기, 퇴직, 퇴직금은 401, rust, private, no-store와 구매 신청 next를 확인했다.
- `pnpm exec tsx scripts/rule-vectors.mjs severance severance-tax`, `pnpm migrate`, `cargo sqlx prepare --workspace -- --all-targets`, `pnpm api:generate`, `cargo deny check` 통과. Clippy 첫 실행에서 지적한 근속연수 구간 중복을 명시적인 경계로 바꿨다. `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked --no-fail-fast` 474건 통과, `pnpm check` 종료 0. `pnpm test` 1,241건(다른 worktree 포함), 현 작업 폴더 단위 시험 251건 통과.
- `pnpm e2e` payroll-live, payroll-insurance, retirement, severance, pay-profiles, pay-schedules의 Chromium 9건 통과. ax-t77-http-583dbe, ax-t77-sqlx-583dbe의 라벨과 이름 확인 후 각각 `down --volumes --remove-orphans` 실행 및 전용 이미지 6개 제거. Phase 7 전체 Web 검증은 별도로 기록한다.

## 2026-12-17 Phase 7 Web 검증

- 급여와 퇴직을 포함한 `e73d6e8`에서 `./scripts/test-clients.ps1 -Stage Web` 종료 0. 전용 프로젝트 ax-check-web-263031ea05의 통합 63개 파일, API 58개 파일, Chromium 162건 통과, 1건 건너뜀.

## 2026-12-17 Task 8.1 구매 이관 결과

- 구매 요청, 상신, 발주, 확정, 입고와 입고 장부를 ax-purchasing에 연결했다. 기존 입고 SQL을 그대로 옮기고 Node로 이전 커밋의 `/api/purchase-receipts`, Receipt, Register OpenAPI 동일성을 확인했다. 기존 Next에 중복 UUID 시험을 실행해 검증 누락 2건을 재현했다. 행 ID는 UUID 기준으로 중복 판정하고 해시에는 원문을 유지한다.
- 신규 SQLx 쿼리 18건은 초기 오프라인 검사에서 캐시가 없어 실패했다. 격리 DB `pnpm migrate`, `cargo sqlx prepare --workspace -- --all-targets`, `pnpm api:generate`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked --no-fail-fast` 478건 통과. `pnpm test` 1,241건(다른 worktree 포함), 현 작업 폴더 단위 251건, `pnpm check` 종료 0.
- `pnpm test:api` 구매, 결재선, 결재함 3개 파일에서 Next, Rust 직접, Caddy 전환과 복귀 각 21건 통과. `pnpm api:diff` 각각 143, 61, 96건씩 직접과 Caddy에서 일치. `command-handoff.test.ts` 매입 청구 포함 전환 전 8건, 전환 후 18건 통과. 발주와 입고의 잔량 경합은 결재 행 잠금 대기를 확인한 뒤 해제했다.
- `node scripts/caddy-order.mjs`, `node scripts/lock-inventory.mjs`, 재전환 후 upstream, private, no-store 검사 통과. `pnpm e2e tests/e2e/purchasing.spec.ts tests/e2e/purchase-draft-nav.spec.ts` Chromium 9건과 `node tests/integration/receipt-parity.mjs` 미인증, HR, 구매 담당자 입고 4행 및 페이지 경계 등 15개 비교 통과. ax-t81-http-53cf02와 ax-t81-sqlx-53cf02 전용 자원 확인 후 `down --volumes --remove-orphans`와 전용 이미지 6개 정리.

## 2026-12-17 Task 8.2 생산 이관 결과

- 생산, 품질, LOT 및 재고 전기를 ax-ops에 연결했다. 수량은 소수점 여섯 자리까지 정수로 계산한다. 대소문자만 다른 창고 UUID는 원본과 같은 입력 오류이며 재고 경합은 조직 잠금 대기를 확인한다.
- `pnpm test:api` 생산과 재고평가 9건이 Next, Rust 직접, Caddy 전환 및 복귀에서 각각 통과했다. `pnpm api:diff` 생산 154, 재고평가 43건이 직접과 Caddy 모두 일치했다. `command-handoff.test.ts` 전환 전 15건, 전환 후 39건 통과. 생산 12개 명령과 재고평가 개시에 대해 혼합 동시 요청 각 20회, 업무 기록과 감사 및 해시를 대조했다.
- `pnpm migrate` 후 `cargo sqlx prepare --workspace -- --all-targets` 첫 실행에서 조회 코드의 write import 누락을 확인해 수정하고 재실행했다. SQLx, `pnpm api:generate`, Clippy, `cargo test --workspace --locked --no-fail-fast` 484건, `pnpm check`, `pnpm test` 1,241건(다른 worktree 포함), 현 작업 폴더 단위 251건 통과.
- `node scripts/caddy-order.mjs`, `node scripts/lock-inventory.mjs` 통과. 기본 생산과 재고평가는 Rust, 계획과 LOT 조회, 부적합 관리는 Next로 확인했다. `pnpm e2e tests/e2e/manufacturing.spec.ts tests/e2e/inventory-valuation.spec.ts` Chromium 2건 통과. ax-t82-http-b3de21, ax-t82-sqlx-b3de21 라벨과 이름 확인 후 각각 `down --volumes --remove-orphans` 실행 및 전용 이미지 6개 제거.

## 2026-12-17 Task 8.3 견적과 구매 반품 이관 결과

- 견적 비교, 선정, 발주 전환과 반품을 Rust에 연결했다. 이전 Next에서 견적 합계 16자리 초과와 타 조직 재고의 조회 노출 시험 2건이 실패했다. 두 서버 모두 금액 한도 초과는 저장 전에 422로 거부하며, 조직 한정 계정에 승인 조직과 재고 조직이 다른 입고와 반품을 노출하지 않는다. 전사 계정은 기존 접근을 유지했다. 조직이 다른 과거 비정상 자료는 매입 청구와 반품의 재고 잠금 기준 차이에 유의해야 한다.
- `pnpm test:api` 견적/반품, 구매 요청 2개 파일이 Next, Rust 직접, Caddy 전환과 복귀에서 각각 14건 통과. `pnpm api:diff` 각각 120, 143건으로 직접과 Caddy 비교 모두 일치했다. 번호는 원장과 대조하여 기록했고 연계 LOT 조회는 별도 파일로 검증했다. `command-handoff.test.ts` 매입 청구와 구매 요청 포함 전환 전 23건, 전환 후 33건 통과. 명령 11종의 혼합 동시 요청을 각각 20회 확인했다.
- `pnpm migrate`, `cargo sqlx prepare --workspace -- --all-targets`, `pnpm api:generate`, Clippy, `cargo test --workspace --locked --no-fail-fast` 494건, `pnpm test` 1,241건(다른 worktree 포함), 현 작업 폴더 단위 251건, `pnpm check` 종료 0. `node scripts/caddy-order.mjs`, `node scripts/lock-inventory.mjs` 통과 및 구매 경로 5개의 401, rust, private, no-store 확인.
- `pnpm e2e tests/e2e/purchasing.spec.ts tests/e2e/purchase-draft-nav.spec.ts` Chromium 9건 통과. ax-t83-http-02c71e와 ax-t83-sqlx-02c71e 전용 자원 확인 후 각각 `down --volumes --remove-orphans` 실행 및 전용 이미지 6개 정리.

## 2026-12-17 Task 8.4 판매 준비

- 판매와 반품, 세금계산서의 조직 권한, 문서별 잔량, 재고와 회계 전기, 감사 및 해시 결과가 원본과 같아야 한다. 후속 생산계획의 수요 계산에서도 같은 잔량 함수를 사용한다.
- `a146f16` 이후 첫 단계에서 ax-rules의 판매 잔량 및 세금계산서 순수 규칙만 연결했다. TS 계약과 scripts/command-vectors.mjs의 기존 sales.json을 `node --import tsx --input-type=module`로 재직렬화해 13개 명령 27개 표본의 바이트와 SHA-256 일치를 확인했다. 명령에는 계획 표에 별도로 나열되지 않은 sales.opportunity.update도 있다.
- `cargo fmt -p ax-rules --check`, `cargo test --locked -p ax-rules` 65건(새 잔량 2건과 세금계산서 5건 포함), `cargo clippy --locked -p ax-rules --all-targets -- -D warnings` 통과. 이 단계는 판매 API 전환 전이며, HTTP와 전체 회귀를 아직 수행하지 않았다.
- `e90fa3d` 이후 판매, 세금계산서 HTTP 시험을 추가했다. `ts.createProgram`의 strict/noEmit, `pnpm exec eslint --stdin`과 Prettier를 확인했다. 전용 ax-t84-http-26d7fe에 시험 파일을 읽기 전용으로 마운트하고 `pnpm test:api tests/api/sales.test.ts tests/api/sales-tax-invoice.test.ts` 실행, Next 4건 통과. 출처/인증/입력 우선순위, 거래처 코드 정규화와 동시 재전송, 다른 조직 접근 거부, 수정 사유와 승인번호 오류를 검증했다. 라벨과 이름 확인 후 `down --volumes --remove-orphans` 및 전용 이미지 6개 제거. 판매 Rust 경로, 나머지 HTTP 시나리오와 명령 인계는 미완료다.
- 기존 TS의 영업기회 생성과 담당자/상태 변경 재전송, 사유 검증과 버전 충돌, 해시와 감사 검사를 추가했다. 최종 위치 기준 TypeScript와 ESLint 통과. ax-t84-http-a67b2e에서 `pnpm test:api tests/api/sales.test.ts tests/api/sales-tax-invoice.test.ts` Next 5건 통과 후 전용 자원을 확인하고 `down --volumes --remove-orphans`와 이미지 6개 정리를 마쳤다. 판매 Rust 이관 및 견적, 출고, 청구, 반품, 세금계산서 발행 검증은 남았다.
- 영업기회 생성 및 변경 응답의 번호를 판매 문서 원장과 대조한 뒤 비교 기록에서만 치환한다. TypeScript 및 ESLint 통과. 전용 ax-t84-http-8b32fd에서 `pnpm test:api tests/api/sales.test.ts tests/api/sales-tax-invoice.test.ts tests/api/sales-credit.test.ts` Next 6건 통과 후 전용 자원 확인, `down --volumes --remove-orphans`와 전용 이미지 6개 제거. 판매 Rust 응답 비교는 아직 실행하지 않았다.
- `pnpm lint`, `pnpm typecheck`, `pnpm architecture`와 `pnpm exec vitest run tests/unit/sales-tax-invoice.test.ts --exclude '**/.claude/worktrees/**'` 11건 통과 후 판매 견적과 수주 전환의 HTTP 기준선을 추가했다. 종료된 기회, 잘못된 청구 원천, 주문 재전송과 중복 전환, 원장 번호와 합계를 검증한다. 추가 파일 TypeScript와 ESLint 통과. 전용 ax-t84-http-8d4dca에서 `pnpm test:api tests/api/sales.test.ts tests/api/sales-tax-invoice.test.ts tests/api/sales-credit.test.ts` Next 7건 통과 후 전용 자원 확인, `down --volumes --remove-orphans`와 전용 이미지 6개 정리.

## 2026-12-17 Task 8.4 판매와 세금계산서 이관 결과

- 성공 기준: 판매, 반품 조회, 세금계산서의 5개 경로를 Rust `ax-sales`로 옮기고 입력 오류, 해시, 응답, DB 효과, 감사가 Next와 같아야 한다. 재고와 회계 전기는 ax-ops, ax-finance의 기존 함수를 쓴다.
- `cargo test -p ax-sales` 4건 통과. `command-vectors/sales.json` 13개 명령 27건의 해시 입력이 바이트와 SHA-256까지 같다. `pnpm exec tsx scripts/sales-zod-vectors.ts`로 만든 `crates/sales/tests/fixtures/sales-zod.json`의 명령, 조회 조건 오류와 경로, 메시지, details가 같다. 대조 중 세금계산서 union 오류 7건(형식 오류 시 경로 [] "Invalid input", 승인번호와 mismatch 메시지, 수정 사유 검사의 입력값 판정)을 Zod에 맞췄다.
- 격리 DB `pnpm migrate` 후 `cargo sqlx prepare --workspace -- --all-targets`(새 캐시 38건), `pnpm api:generate`, `cargo clippy -p ax-sales -p ax-ops -p ax-server --all-targets -- -D warnings` 통과.
- 전용 ax-t84-http-5307d4에서 `pnpm test:api`를 실행했다. 첫 실행은 Next와 Rust 모두 같은 3건이 실패했고 원인은 시험 오류였다(세금계산서 응답 번호를 버리는 파싱, 인계 시험의 따옴표 없는 별칭). 이어서 대사 차이 부호(-50), 착오 정정의 작성일자, 회계 기간 마감 행, 반품 없는 청구의 크레딧 기대를 TS 동작에 맞췄다. 하네스는 세금계산서와 원청구 번호를 원장과 대조한 뒤 기록에서만 치환한다.
- 최종 sales, sales-tax-invoice, sales-credit, inventory-valuation 12건이 Next, Rust 직접, Caddy 전환, Next 복귀, Rust 재전환에서 각각 통과했다. command-handoff 포함 전환 전 398건(26건 건너뜀), 전환 후 424건(10건 건너뜀) 통과. `pnpm api:diff` sales 49, sales-tax-invoice 41, inventory-valuation 43건이 직접 비교와 복귀/재전환 비교에서 모두 일치했다. 판매 경로 43건의 upstream과 private, no-store를 확인했다.
- sales-credit은 첫 직접 비교에서 46건 일치했으나 이후 실행에서 29건 차이가 났다. 이 시험은 이미 Rust인 /api/finance만 호출하며 크레딧 화면의 청구 목록과 미결 목록 조회에 정렬 기준이 없어(TS 원본도 동일) 행 순서가 실행마다 바뀐다. 판매 이관과 무관하며 이번 범위에서 고치지 않았다. command-handoff가 남기는 인계 거래처(HO_CUS_*)가 판매 조회 목록을 늘리므로 전환 비교는 같은 DB 상태에서 복귀와 재전환을 연달아 실행해 대조했다.
- `pnpm e2e tests/e2e/sales.spec.ts tests/e2e/sales-tax-invoices.spec.ts tests/e2e/sales-returns-credits.spec.ts` Chromium 3건 통과. `cargo test --workspace --locked --no-fail-fast` 505건(격리 DB 지정), `pnpm test` 1,241건, `pnpm check` 종료 0, `node scripts/lock-inventory.mjs`, `node scripts/caddy-order.mjs` 통과. DB 없이 실행한 첫 workspace 시험은 DB 연결 시험 4건이 실패해 격리 DB를 지정해 재실행했다.
- ax-t84-http-5307d4 라벨과 이름(15개 자원) 확인 후 `down --volumes --remove-orphans` 실행, 참조 없는 전용 이미지 6개 제거. 격리 SQLx DB ax-t84-sqlx-7f3a91은 Task 8.5에서 이어 쓰기 위해 유지했다.

## 2026-12-18 Task 8.5 생산계획과 LOT 이관 결과

- 성공 기준: /api/manufacturing/plans(GET, POST), /api/manufacturing/lots(GET, POST), /api/manufacturing/lots/options(GET)를 ax-ops로 옮기고 입력 오류, 해시, 응답, DB 효과, 감사가 Next와 같아야 한다. 수주 미납 계산은 ax-rules의 판매 잔량 함수를, 재고 잠금은 ax-finance의 기존 함수를 쓴다.
- crates/ops/src/manufacturing에 plan_dto, plan_math(BOM 전개, 10^-12 단위 i128 계산), planning, lot_dto, lot, plan_routes, plan_vectors를 추가했다. TS처럼 원문 조직, 창고, 품목 ID를 문자열로 비교하고 추적 조회의 루트 LOT ID를 원문 그대로 돌려준다. 알려진 차이: 수량이 약 1.7e26 단위를 넘으면 TS는 유효숫자 40자리로 계산하지만 Rust는 400 INVALID_PRODUCTION_PLAN으로 거부한다. 자재 품목 정렬은 바이트 순서다.
- 격리 DB에서 `cargo test -p ax-ops --lib manufacturing` 12건 통과. command-vectors/manufacturing.json의 manufacturing.plan.* 8건과 manufacturing.lot.open 3건의 해시 입력이 바이트와 SHA-256까지 같다. `pnpm exec tsx scripts/planning-lot-zod-vectors.ts`로 만든 crates/ops/tests/fixtures/planning-lot-zod.json의 명령, 조회 조건 오류가 경로, 메시지, details까지 같다. `cargo sqlx prepare --workspace -- --all-targets`(새 캐시 35건), `pnpm api:generate`, `cargo clippy -p ax-ops -p ax-server --all-targets -- -D warnings` 통과.
- HTTP 시험 tests/api/manufacturing-planning.test.ts, tests/api/inventory-lot.test.ts와 command-handoff의 계획/LOT 인계 블록을 추가했다. 전용 ax-t85-http-4bcb88 첫 실행에서 Next 기준선 14건이 실패했고 모두 시험 오류였다(정리 순서의 외래 키, 없는 created_by 열, 자재 없는 BOM, 재고 없이 개시, nullable orgId와 purpose별 조회 조건 기대). TS 동작에 맞춰 고쳤다. 실패한 정리가 남긴 행이 이후 실행과 충돌해 전용 프로젝트의 DB를 `down --volumes --remove-orphans`로 비우고 다시 올렸다. Caddy 전환 후 convert 인계 2건이 작업지시 0건으로 실패했는데, 앞서 전환된 작업지시가 같은 완제품의 입고 예정이 되어 순소요가 0이 된 시험 설계 오류였다(TS 계산과 동일). convert는 실행마다 새 완제품 BOM을 쓰도록 바꿨다.
- 최종 output/task85/switch.ps1로 빈 DB에서 manufacturing-planning, inventory-lot, manufacturing, command-handoff를 실행했다. Next 복귀 상태 기준선 446건(20건 건너뜀), Rust 직접 446건, Caddy 전환 후 456건(10건 건너뜀) 통과. `pnpm api:diff` 전환 비교는 manufacturing-planning 53, inventory-lot 42, manufacturing 154건이 모두 일치했다. 직접 비교는 manufacturing-planning 53, manufacturing 154건 일치, inventory-lot은 LOT 잔량 balances의 행 순서 4건만 달랐다. TS와 Rust의 LOT 잔량 조회가 모두 ORDER BY 없는 GROUP BY여서 실행마다 순서가 바뀐다. 이번 범위에서 고치지 않았다. Caddy 경유 계획/LOT 요청 62건의 upstream이 복귀 상태 next, 전환 상태 rust이고 모두 private, no-store다.
- 전환 상태 `pnpm e2e tests/e2e/manufacturing-planning.spec.ts tests/e2e/lot-trace.spec.ts` Chromium 3건 통과. 격리 DB 지정 `cargo test --workspace --locked --no-fail-fast` 96개 묶음 511건 통과.
- `pnpm test` 170개 파일 1,241건, `pnpm check` 종료 0(tool-env와 격리 DB 지정), `node scripts/lock-inventory.mjs`, `node scripts/caddy-order.mjs` 통과.
- ax-t85-http-4bcb88 라벨과 이름(컨테이너 11개, volume 2개, network 2개) 확인 후 `down --volumes --remove-orphans` 실행, 참조 없는 전용 이미지 6개 제거. 격리 SQLx DB ax-t84-sqlx-7f3a91은 Task 8.6에서 이어 쓰기 위해 유지했다.

## 2026-12-18 Task 8.6 부적합 이관 결과

- 성공 기준: /api/manufacturing/nonconformances(GET, POST)를 ax-ops로 옮기고 입력 오류, 해시, 응답, DB 효과, 감사가 Next와 같아야 한다. 작업 후 Caddy의 생산 경로를 `/api/manufacturing /api/manufacturing/*`로 합친다.
- crates/ops/src/manufacturing에 nc_dto, nonconformance, nc_vectors를 추가하고 plan_routes에 GET/POST를 연결했다. 격리, 재작업, 재검사, 폐기, 특채 처리의 순서와 메시지를 packages/server/manufacturing/nonconformance.ts에 맞췄다. TS처럼 조직, 로트, 추가 자재 ID를 원문 문자열로 비교한다(대문자 UUID는 다른 값). 재고 잠금은 ax-finance의 lock_inventory를 쓴다.
- 격리 DB에서 `cargo test -p ax-ops --lib manufacturing` 14건 통과. command-vectors/manufacturing.json의 manufacturing.nonconformance.* 12건의 해시 입력이 바이트와 SHA-256까지 같다. `pnpm exec tsx scripts/nonconformance-zod-vectors.ts`로 만든 crates/ops/tests/fixtures/nonconformance-zod.json의 명령 21건, 조회 조건 4건 오류가 경로, 메시지, details까지 같다. `cargo sqlx prepare --workspace -- --all-targets`(새 캐시 21건), `pnpm api:generate`, `cargo clippy -p ax-ops -p ax-server --all-targets -- -D warnings` 통과.
- HTTP 시험 tests/api/nonconformance.test.ts(조회 권한, 계약 위반, 격리/특채/재작업/재검사 불합격/재격리/폐기, LOT 격리와 재작업 LOT 생성 후 합격 복귀)와 command-handoff의 부적합 인계 블록(create, rework, reinspect, scrap, release)을 추가했다. 전용 ax-t86-http-56723e에서 새 시험만 먼저 실행해 Next 4건, Rust 직접 4건 통과, `pnpm api:diff` 63건 일치.
- Caddyfile @rust에서 /api/manufacturing/valuation, /api/manufacturing/plans, /api/manufacturing/lots, /api/manufacturing/lots/*를 빼고 /api/manufacturing/*를 넣었다. tests/api/upstreams.json에 /api/manufacturing/nonconformances를 rust로 추가했다. 복귀/전환 파일은 output/task86에 두고 `node scripts/caddy-order.mjs output/task86/Caddyfile.rust` 통과.
- output/task86/switch.ps1로 빈 DB에서 nonconformance, manufacturing, manufacturing-planning, inventory-lot, inventory-valuation, command-handoff를 실행했다. Next 복귀 상태 기준선 468건(20건 건너뜀), Rust 직접 468건, Caddy 전환 후 478건(10건 건너뜀) 통과. `pnpm api:diff` 전환 비교는 nonconformance 63, manufacturing 154, manufacturing-planning 53, inventory-lot 42, inventory-valuation 43건이 모두 일치했다. 직접 비교는 inventory-lot의 LOT 잔량 행 순서 4건만 달랐다(Task 8.5에 기록한 ORDER BY 없는 GROUP BY, 이번 범위에서 고치지 않음). Caddy 경유 부적합 요청 44건의 upstream이 복귀 상태 next, 전환 상태 rust이고 모두 private, no-store다. 전환 상태에서 /api/manufacturing 본 경로 207건, plans 35건, lots 32건, valuation 34건도 모두 rust다.
- 전환 상태 `pnpm e2e tests/e2e/nonconformance.spec.ts tests/e2e/manufacturing-planning.spec.ts tests/e2e/lot-trace.spec.ts` Chromium 4건 통과. 격리 DB 지정 `cargo test --workspace --locked --no-fail-fast` 96개 묶음 513건 통과.
- `pnpm test` 170개 파일 1,241건, `pnpm check` 종료 0(tool-env와 격리 DB 지정), `node scripts/lock-inventory.mjs`, `node scripts/caddy-order.mjs` 통과.
- ax-t86-http-56723e 라벨과 이름(컨테이너 11개, volume 2개, network 2개) 확인 후 `down --volumes --remove-orphans` 실행, 참조 없는 전용 이미지 6개 제거. 격리 SQLx DB ax-t84-sqlx-7f3a91은 Task 8.7에서 이어 쓰기 위해 유지했다.

## 2026-12-18 Task 8.7 외주 이관 결과

- 성공 기준: /api/subcontract(GET, POST)를 ax-ops로 옮기고 입력 오류, 해시, 응답, DB 효과, 감사가 Next와 같아야 한다. 재고 기록은 기존 post_subcontract_stock을 쓴다.
- crates/ops/src/subcontract에 dto, service, vectors와 라우터를 추가했다. 발주(공급사, BOM, 내부 창고, 수탁 창고 생성), 지급, 입고, 30건 페이지 조회의 순서와 메시지를 packages/server/subcontract/service.ts에 맞췄다. TS처럼 조직 ID와 원천/대상 창고 ID를 원문 문자열로 비교한다. 생산 dto의 수량 검사를 quantity_field로 공개해 함께 쓴다.
- 격리 DB에서 `cargo test -p ax-ops --lib subcontract` 2건 통과. command-vectors/subcontract.json의 subcontract.* 9건의 해시 입력이 바이트와 SHA-256까지 같다. `pnpm exec tsx scripts/subcontract-zod-vectors.ts`로 만든 crates/ops/tests/fixtures/subcontract-zod.json의 명령 20건, 조회 조건 14건 오류가 경로, 메시지, details까지 같다. `cargo sqlx prepare --workspace -- --all-targets`(새 캐시 15건), `pnpm api:generate`, `cargo clippy -p ax-ops -p ax-server --all-targets -- -D warnings` 통과.
- HTTP 시험 tests/api/subcontract.test.ts(조회 권한과 페이지, 계약 위반, 기준정보 404, BOM 소수 자릿수, 발주/지급/입고, 버전 충돌, 수량 초과, 완료, 32건 페이지)와 command-handoff의 외주 인계 블록(order, send, receive)을 추가했다. 전용 ax-t87-http-b43330 첫 실행에서 Next와 Rust가 같은 2건이 실패했고 시험 오류였다(대문자 원천 창고가 대상 창고와 달라 발주가 생성됨). 대상 창고의 대문자 ID로 바꿨다. 외주 문서 번호(bigserial)는 실행마다 달라 tests/api/harness.ts가 subcontract_orders 순번과 확인한 뒤 기록에서만 치환하고, 시험 공급사 코드는 고정값으로 바꿨다. 이후 Next 4건, Rust 직접 4건 통과, `pnpm api:diff` 78건 일치.
- Caddyfile @rust에 /api/subcontract를 더하고 tests/api/upstreams.json에 rust로 추가했다. 복귀/전환 파일은 output/task87에 두고 `node scripts/caddy-order.mjs output/task87/Caddyfile.rust` 통과.
- output/task87/switch.ps1로 빈 DB에서 subcontract, inventory-valuation, manufacturing, nonconformance, command-handoff를 실행했다. Next 복귀 상태 기준선 462건(16건 건너뜀), Rust 직접 462건, Caddy 전환 후 468건(10건 건너뜀) 통과. `pnpm api:diff` 직접 비교와 전환 비교 모두 subcontract 78, inventory-valuation 43, manufacturing 154, nonconformance 63건 일치. Caddy 경유 외주 요청 68건의 upstream이 복귀 상태 next, 전환 상태 rust이고 모두 private, no-store다.
- 전환 상태 `pnpm e2e tests/e2e/subcontract.spec.ts tests/e2e/lot-trace.spec.ts` Chromium 2건 통과. 격리 DB 지정 `cargo test --workspace --locked --no-fail-fast` 96개 묶음 515건 통과.
- `pnpm test` 170개 파일 1,241건, `pnpm check` 종료 0(tool-env와 격리 DB 지정), `node scripts/lock-inventory.mjs`, `node scripts/caddy-order.mjs` 통과.
- ax-t87-http-b43330 라벨과 이름(컨테이너 11개, volume 2개, network 2개) 확인 후 `down --volumes --remove-orphans` 실행, 참조 없는 전용 이미지 6개 제거. 격리 SQLx DB ax-t84-sqlx-7f3a91은 이후 Task에서 이어 쓰기 위해 유지했다.

## 2026-12-18 Phase 8 종료 검사

- 성공 기준: Task 8.1~8.7 이관을 모두 반영한 전환 상태에서 `./scripts/test-clients.ps1 -Stage Web`이 통과해야 한다.
- 59122e7 기준 `./scripts/test-clients.ps1 -Stage Web` 종료 0. 검사 프로젝트 ax-check-web-c5e04e2020에서 `pnpm test:integration` 63개 파일 161건, `pnpm test:api` 67개 파일 894건(10건 건너뜀, command-handoff 461건 중 10건), `pnpm e2e` Chromium 162건 통과(1건 건너뜀). 로그는 output/phase8-end/web.log.
- 스크립트가 검사 전용 자원 이름을 확인한 뒤 `down --volumes --remove-orphans`와 전용 이미지 제거를 실행했다. 이후 ax-check-web-c5e04e2020 컨테이너, volume, 이미지가 남지 않은 것을 확인했다.

## 2026-12-20 Task 9.1 ax-worker 이관 결과

- 성공 기준: /api/exports(POST), /api/exports/{id}(GET), /api/exports/{id}/content(GET)를 ax-groupware로 옮기고 Node Worker의 출력, 파일 삭제, 채팅 보관 정리, 조직개편 적용을 새 바이너리 ax-worker로 대체한다. Node와 Rust 사이의 출력 소유권 인수와 복귀가 모두 동작하고 전체 회귀가 통과해야 한다.
- DB: export_jobs에 attempts, next_run_at, lease_until, lease_token, artifact_reserved_id, artifact_object_key, owner(기본값 export_owner())를 더하고 한 행짜리 export_switch를 만들었다(0038_export_job_lease). 기존 행 보정은 SUCCEEDED/DENIED를 attempts 4로, FAILED는 pgboss가 없거나 살아 있는 큐 행이 없을 때만 4로 둔다. 격리 DB에서 `pnpm migrate` 후 export_switch와 export_owner()가 모두 node, owner 기본값이 export_owner()인 것을 확인했다.
- 출력 API는 TS와 같은 검증, 권한, 멱등성, 응답 헤더 5개, export.download STARTED 감사를 따른다. 계획대로 Rust에만 같은 actor의 진행 중 작업 3건 이상이면 429 EXPORT_LIMIT를 더했다(감사와 Retry-After 없음, 같은 요청 ID 재전송은 이 검사보다 먼저 저장된 결과). `scripts/exports-zod-vectors.ts`가 만든 crates/groupware/tests/fixtures/exports-zod.json 37건이 경로, 메시지, details까지 같다.
- ax-worker: owner='rust', attempts<4 행을 FOR UPDATE SKIP LOCKED로 선점하고 5분 임대를 60초마다 연장하며 모든 쓰기를 lease_token으로 확인한다. 산출물 ID와 객체 키를 고정한 뒤 게시하고 고아 파일을 지운다. 재시도는 5s*2^(k-1)*(1+random), 연속 5건 실패 시 60초 선점 중지, 권한 회수 시 DENIED. TS 처리기와 같은 advisory lock(sha256("export:"+id))을 잡는다. 주기 작업(DELETE_PENDING 파일 삭제, 채팅 보관 정리, 조직개편 적용)은 리더 lock ax-worker:periodic을 잡은 Worker만 실행한다. XLSX는 rust_xlsxwriter, PDF는 Chromium CLI 인쇄(이미지 Chromium 156.0.8078.149)다.
- 소유권 대사 `scripts/export-reconcile.mjs --takeover|--rollback`을 추가했다. compose의 boss-init을 export-takeover로 바꾸고 worker/test-worker를 Rust 이미지 `ax-worker`로 바꿨다. Caddyfile @rust와 tests/api/upstreams.json에 /api/exports를 더했다.
- `cargo sqlx prepare --workspace -- --all-targets`(새 캐시 36건), `pnpm api:generate`, `cargo clippy --workspace --all-targets -- -D warnings` 통과. 격리 DB 지정 `cargo test --workspace` 102개 묶음 556건 통과(output/task91/cargo-test.log). `pnpm check` 종료 0(output/task91/check.log), `pnpm test` 170개 파일 1,241건 통과. `vitest run tests/integration/export-reconcile.test.ts` 12건 통과.
- 전용 ax-t91-http-c1e144에서 output/task91/switch.ps1로 빈 DB에서 tests/api/exports.test.ts를 실행했다. 첫 실행은 시험 정리 순서(export_job_items 외래 키) 오류로 실패했고 고친 뒤 Next 복귀 상태 7건(1건 건너뜀), Rust 직접 7건(1건 건너뜀), Caddy 전환 후 8건 통과. `pnpm api:diff exports` 직접 비교 30건 일치, 전환 비교는 Rust 전용 429 시험의 요청 3건만 다르다(30 대 33).
- 같은 프로젝트에서 output/task91/worker-switch.ps1로 Node 처리, Rust 인수(--takeover), Node 복귀(--rollback), Rust 재인수 6단계가 모두 통과했다(worker-switch PASS, output/ax-t91-http-c1e144/worker-switch.log). 작업마다 file_objects 1건, PDF는 pdftotext로 사원명부와 이름을 확인했고, 내려받기 upstream은 단계마다 기대값(next/rust)이며 private, no-store다. 라벨과 이름(16개) 확인 후 `down --volumes --remove-orphans`, 전용 이미지 7개 제거.
- 알려진 차이: 선점 시 행을 RUNNING으로 바꾸므로 재시도 실행 중 GET은 TS의 FAILED가 아니라 RUNNING이다(재시도 대기 중에는 FAILED). SUCCEEDED/DENIED의 attempts는 실제 실행 횟수다. 같은 요청 ID 조회를 Rust는 actor 잠금 안에서, TS는 트랜잭션 밖에서 한다(응답은 같음). XLSX는 빈 문자열 셀을 쓰지 않고(exceljs로 읽으면 null), 열 너비 XML 값에 여백이 더해지며 문자열은 공유 문자열 표에 저장한다(셀 값과 열 구성은 같음). PDF 꼬리말은 Playwright footerTemplate 대신 CSS @page @bottom-right이고 네트워크 차단 옵션은 없다(HTML에 외부 참조 없음). `--rollback`은 등록하는 모든 행에 dispatched_at을 채우고 attempts 4 이상인 PENDING을 FAILED로 끝낸다.
- Node apps/worker의 채팅 게이트웨이는 compose에서 더 이상 실행하지 않는다(/api/chat/live는 Task 3.6부터 ax-server). scripts/boss-init.ts, pg-boss, apps/worker는 복귀 검사(output/task91/legacy-worker.yaml)용으로 남아 있고 Task 10.4에서 사용자 확인 후 지운다.
- 전체 회귀: 처음 실행(ax-check-web-7c361f9f8b)은 integration 173건, test:api 902건 통과 후 e2e 도중 사용자 요청으로 중지하고 자원을 정리했다(output/task91/web/web.log). 다시 실행한 `./scripts/test-clients.ps1 -Stage Web` 종료 0. 검사 프로젝트 ax-check-web-97bcf76c4c에서 `pnpm test:integration` 64개 파일 173건, `pnpm test:api` 68개 파일 902건(10건 건너뜀, command-handoff 461건 중 10건), `pnpm e2e` Chromium 162건 통과(1건 건너뜀). 로그는 output/task91/web/web-rerun.log. 스크립트가 전용 자원 이름을 확인한 뒤 `down --volumes --remove-orphans`와 전용 이미지 제거를 실행했고, 이후 해당 프로젝트의 컨테이너, volume, network, 이미지가 남지 않은 것을 확인했다.
- 격리 SQLx DB ax-t84-sqlx-7f3a91은 Phase 10에서 이어 쓰기 위해 유지했다.

## 2026-12-20 로컬 Rust 빌드 캐시 관리

- 성공 기준은 실행 중인 빌드와 최근 캐시를 보호하고 누적된 디버그 캐시만 자동 정리하는 것이다. 이 PC의 프로젝트 전용 Cargo 홈에 개발/시험 프로필의 `debug = 1`, `incremental = false`를 설정했다. 저장소를 복제해도 이 로컬 설정과 예약 작업은 자동 설치되지 않는다.
- Windows 사용자 예약 작업 `AX-Starter-Cargo-Cache`가 로그인 중 매시간 확인한다. 지정한 Cargo 대상 폴더별로 마지막 변경 후 30분이 지나고 크기 12GiB 이상 또는 7일 이상 미사용이면 `cargo clean --offline --profile dev`를 실행한다. 빌드 중이거나 링크, 보호 파일이 있는 경로는 건너뛴다. 실행 기록은 `%LOCALAPPDATA%\AX-Starter\BuildMaintenance\last-run.txt`에 있다.
- 임시 크레이트에서 `cargo build --lib --offline -vv`, `cargo test --offline --lib -vv`의 옵션을 확인했다. `Clean-Cargo.ps1 -Probe`에서 새 캐시 유지, 8일 경과 조건의 디버그 캐시 삭제, 소스 및 릴리스 보존을 확인했다. `Get-ScheduledTaskInfo`로 실행 결과 0과 다음 실행을 확인했다. 기존 릴리스 산출물은 이번에 한해 별도로 정리했다.

## 2026-12-20 Task 10.1, 10.2, 10.2a 경로 전수 확인, 화면 Next 제거, 마지막 인계 시험

- 성공 기준: Next의 API 경로와 메서드가 모두 ax-server에 있고(누락 0), Caddy가 /api/* 전체를 api:8081로 보내며, 포털 라우트 표가 기존 page.tsx 화면을 모두 포함해야 한다. Next를 빼기 전 auth-handoff, command-handoff의 next 경유 사례가 마지막으로 통과해야 한다.
- `scripts/route-baseline.mjs`가 apps/web/app/api를 펼쳐 tests/api/route-baseline.json(129개 경로)을 만든다. 인증 catch-all은 Task 1.3의 13개 경로로 펼치고, /api/internal/receipt-access는 internal, /api/chat/live는 ws로 분류했다. Next 소스를 지운 뒤에는 이 표가 기준이다.
- `scripts/route-coverage.mjs`: api, ws는 packages/api-client/openapi.json(`api-contract.mjs --check`가 ax-server와 일치를 보장)과, auth는 OpenAPI에 없고 /api/auth/* 하나로 받으므로 crates/auth/src/routes/mod.rs의 route 표와 비교한다. internal은 Caddy가 404로 막아 대상에서 뺐다. 결과는 129개 경로 누락 0이다. 가짜 경로 2건(api, auth)을 넣으면 두 건 모두 보고하고 종료 1인 것을 확인했다. `pnpm api:check`에 이어 붙였다. 계획의 "Zod 계약과 OpenAPI 스키마 비교"는 범용 비교기를 만들지 않았고, 모듈마다 둔 Zod 벡터 대조(crates/*/tests/fixtures/*-zod.json)로 대신한다.
- Caddyfile의 /api/*를 조건 없는 api:8081 하나(X-AX-Upstream rust)로 바꾸고 web:3000을 뺐다. tests/api/upstreams.json은 default rust, /api/internal만 none이다. `scripts/caddy-order.mjs`는 /api/internal 404가 앞에 있고 /api/* 프록시가 api:8081 하나인지 검사하도록 바꿨고 통과했다.
- 화면: 포털은 이미 Home, Profile, DeviceConsent를 useRemote로 /api/home, /api/my-profile/view, /api/desktop-reviewer에서 읽는다. DesktopConsent가 쓰던 Reviewer 타입을 packages/contracts/desktop-reviewer.ts로 옮겼다. apps/web/app/login/LoginScene.tsx(next/image)는 어디서도 import하지 않아 고치지 않고 Task 10.4 삭제 후보로 둔다. `scripts/portal-routes.mjs`가 page.tsx 43개 화면이 포털 라우트 표와 Caddy @portal 목록에 모두 있는지 검사하고 누락 0이다.
- `pnpm check`(tool-env, 격리 DB 지정) 종료 0(output/phase10/check-10.1.log), `pnpm build` 종료 0.
- 첫 Web 회귀(ax-check-web-0d37b1ca0d)에서 test:api가 603건 통과, 309건 건너뜀이었다. command-handoff, exports 시험의 onRust가 upstreams.json의 명시 키만 보아 default rust를 놓친 시험 오류였다. `(routes[path] ?? upstreams.default) === "rust"`로 고치고(training.test.ts도 같음), e2e 도중 실행을 멈춘 뒤 라벨과 이름(15개 전용)을 확인하고 `down --volumes --remove-orphans`, 전용 이미지 7개를 지웠다.
- 다시 실행한 `./scripts/test-clients.ps1 -Stage Web`(ax-check-web-24ed060c09, Next test-web 포함): `pnpm test:integration` 64개 파일 173건, `pnpm test:api` 68개 파일 912건 통과(건너뜀 0). command-handoff 461건과 auth-handoff 16건이 api.via("next") 사례까지 모두 통과해 Task 10.2a 마지막 인계 시험을 기록한다. `pnpm e2e`는 161건 통과, 1건 건너뜀, 1건 실패였다(로그 output/phase10/web-10.2a.log).
- 실패한 e2e는 groupware-mail.spec.ts "메일 연결 오류에서 다시 조회하고 보내기 오류 뒤 작성 내용을 유지한다"다. 홈의 받은 메일 미리보기도 `/api/mail?box=inbox&page=1`을 부르는데, 시험이 `times: 1`로 등록한 503 응답을 그 요청이 먼저 소비했다. trace에서 홈 요청이 가로채이고 /mail 화면 요청은 실제 200인 것을 확인했다. 9.1 회귀에서는 시점이 맞아 통과한 기존 시험의 경쟁이다. /mail 화면 문서에서 나온 첫 조회만 503으로 응답하도록 고쳤고, 재검증은 Task 10.4 뒤 전체 회귀에서 한다. 스크립트가 전용 자원을 정리했고 남은 컨테이너, volume, network, 이미지 0개를 확인했다.

## 2026-12-20 Task 10.3 스크립트와 이미지

- 성공 기준: Next 빌드와 web, test-web 서비스를 빼고, 빈 DB에서 pnpm start 순서(migrate, seed, api, worker, portal)로 기동해 로그인과 첫 출력 SUCCEEDED, owner rust를 확인한다.
- Dockerfile의 build, runtime 단계(Next 빌드)를 지우고 tools 단계만 남겼다. package.json의 api:build, api:dev를 지웠다. scripts/workspace.mjs와 scripts/test-clients.ps1의 빌드 목록에서 web, test-web을 뺐다. playwright 기본 baseURL은 http://portal:8080이다.
- compose.yaml에서 web, test-web과 채팅 내부 network 2개를 지우고, test-web이 띄우던 groupware-mail과 OIDC를 api의 depends_on에 넣었다(local, portal-test.yaml 모두). x-test-env의 APP_ORIGIN은 http://portal:8080이다. compose.override.yaml, deploy/compose/portal-test.yaml, build-ca.yaml, device-test.yaml, private-https.yaml에서 web, test-web 항목을 지우고 공유 환경 값 anchor를 남는 서비스로 옮겼다. compose.groupware.yaml은 Next web이 3188을 제공하던 자리에 포털(Caddy) 서비스를 넣었다. 다섯 조합(local, test, test+device, CA, groupware)과 private-https(시험 값 지정)의 `docker compose config`가 통과했다.
- 마이그레이션 db/migrations/0039_export_owner_rust.sql(`drizzle-kit generate --custom`): `UPDATE export_switch SET owner = 'rust'`. 빈 DB에서도 Rust Worker가 출력을 처리하고, 이미 인수한 설치는 바뀌지 않는다. 이 단계부터 --rollback은 쓰지 않는다. crates/worker/tests/exports.rs의 빈 DB 소유자 기대값을 rust로, 0038 전 DB에서 적용 수를 2(0038, 0039)로 바꿨다. tests/integration/export-reconcile.test.ts는 빈 DB를 매 시험 전 node로 되돌린다.
- 격리 DB 지정 `cargo test -p ax-worker --test exports migration` 2건, `cargo test -p ax-server --test migrate` 5건 통과. export-reconcile 변경을 포함한 test:integration 173건은 Task 10.2a 회귀(ax-check-web-24ed060c09)에서 통과했다.
- 빈 DB 기동: 기본 ax-platform-pilot이 3190, 8190을 쓰고 있어 pnpm start와 같은 순서를 전용 프로젝트 ax-t103-79d1de에서 호스트 포트만 3290, 8290으로 바꾼 덧붙임 파일로 실행했다(output/phase10/t103-start.log). migrate, seed(app_users 18행), export-takeover 종료 0, api, worker, portal 기동, web 서비스 없음. hr-admin 비밀번호 로그인 200(upstream rust), /api/me 200, 화면 /, /login, /employees, /my-profile, /desktop-link, /mail 200. 첫 POST /api/exports 202 PENDING 뒤 SUCCEEDED, 행은 owner rust, attempts 1이고 내려받기 200(xlsx 7,150바이트), export_switch.owner는 rust였다.
- ax-t103-79d1de 라벨과 이름(12개 전용) 확인 후 `down --volumes --remove-orphans`, 전용 이미지 5개 제거, 남은 자원 0개.
- check-boundaries.ts의 Next/Drizzle 규칙 정리는 삭제 대상과 함께 Task 10.4에서 한다.

## 2026-12-20 Task 10.4 Next, TS 서버, Node Worker 삭제

- 성공 기준: 사용자가 확인한 삭제 목록을 지운 뒤 `pnpm check`, `pnpm test`, `pnpm build`, 격리 DB 지정 `cargo test --workspace`가 통과하고, 남은 시험이 지운 코드에 기대지 않아야 한다.
- 사용자 확인(2026-12-20): 계획 목록과 추가 후보 삭제, 시험 하네스의 비밀번호 해시를 node:crypto scrypt로 대체, export-reconcile.mjs의 --rollback 제거.
- 지운 것(git rm 362개 파일): apps/web/app/api, packages/server, apps/worker, tests/integration 전체, scripts/{seed.ts,business-fixtures.ts,migrate.ts,boss-init.ts,seed-business.ts,assert-test-db.ts}, drizzle.config.ts, 벡터 생성기 scripts/{auth-vectors,command-vectors,lock-vectors,ratelimit-vectors,seed-diff,lock-inventory}.mjs와 tests/unit/lock-inventory.test.ts, packages/server를 import하던 단위 시험 11개(finance-statements, leave, overnight-shift, payout-report, payroll-profiles, payroll-salary-basis, payroll-tax, payroll-withholding, payroll, report, shared-helpers). 포털 진입점과 tests/{e2e,api,unit,clients}에서 도달하지 않는 apps/web 파일 17개(layout.tsx, page.tsx, login/page.tsx, LoginScene.tsx와 studio 파일, loadApi.ts, load* 3개, desktop-link/page.tsx, my-profile/page.tsx, icon.svg, next-env.d.ts, next.config.ts, apps/web/tsconfig.json)는 일회성 도달 검사 스크립트로 골랐다.
- 의존성: next, better-auth, @better-auth/drizzle-adapter, drizzle-orm, drizzle-kit, pg-boss, pino, three, @types/three를 지웠다. imapflow, mailparser, nodemailer와 그 타입은 tests/api/mail.test.ts와 tests/e2e/groupware-mail.spec.ts가 쓰므로 devDependencies로 옮겼다. playwright(tests/clients, chat-live e2e)와 ws(chat-live e2e)는 남겼다. package.json의 worker, migrate, boss-init, seed, seed:business, test:integration 스크립트와 test-clients.ps1의 test:integration 단계를 지웠다.
- 시험 하네스: createUser의 비밀번호 해시를 better-auth/crypto 대신 node:crypto scryptSync(salt:key hex, N=16384 r=16 p=1 64바이트, NFKC)로 만든다. crates/auth/tests/fixtures/auth-vectors.json의 Better Auth 해시 5건을 같은 계산으로 모두 재현했다. api.via는 "caddy"(포털 경유) 또는 "rust"(api:8081 직접)다. command-handoff는 next 쪽을 caddy로 바꿔 같은 재전송, 동시 요청 사례를 caddy와 rust 사이에서 실행한다. auth-handoff는 사례마다 다른 X-Forwarded-For로 레이트리밋 버킷을 나누므로 rust에서 시작해 rust에서 이어받는 한 방향만 남겼다. training.test.ts의 next 직접 조회와 harness.test.ts의 via(next) 시험을 rust로 바꾸거나 뺐다.
- scripts/export-reconcile.mjs는 --takeover만 받는다(복귀, 고아 파일 삭제, pg-boss import 제거). check-boundaries.ts의 apps/worker 규칙, tsconfig.json의 next plugin과 .next/types, Dockerfile과 compose.yaml의 NEXT_TELEMETRY_DISABLED를 지웠다. next-env.d.ts가 주던 CSS side-effect import 타입은 apps/web-portal/vite-env.d.ts(`vite/client`)로 대신한다.
- 첫 `cargo test --workspace`에서 crates/worker/tests/exports.rs session_lock_excludes_node_processor가 1건 실패했다. 같은 시험만 8회 돌리면 2회 실패했다. Exporter가 처리 후 전용 연결을 close만 해서 서버 프로세스가 끝나기 전 바로 뒤의 pg_try_advisory_lock이 잠금을 볼 수 있었다. close 전에 pg_advisory_unlock_all()을 부르도록 고친 뒤 15회 모두 통과했다.
- 결과(tool-env, 격리 DB 지정): `pnpm check` 종료 0(output/phase10/check-10.4.log, route-coverage 129개 누락 0), `pnpm test` 22개 파일 178건 통과(output/phase10/unit-10.4.log, 로컬에 남은 .claude/worktrees의 복사본은 `--exclude '.claude/**'`로 뺐다), `pnpm build` 종료 0, `cargo test --workspace --locked` 102개 묶음 556건 통과(output/phase10/cargo-test-10.4.log). `node scripts/portal-routes.mjs` 39개 화면 누락 0(지운 Next 전용 page.tsx 4개가 빠졌다).
- 전체 회귀(Web, Devices)는 Task 10.5에서 `./scripts/test-clients.ps1 -Stage All`로 실행한다.

## 2026-12-21 Task 10.5 전체 회귀와 문서

- 성공 기준: `scripts/test-clients.ps1 -Stage All`(tool-env 적용)이 HTTP 시험, Chromium e2e, Windows, PWA 모두 통과하고, 빈 DB에서 migrate, seed, 기동이 성공하며, README, ARCHITECTURE.md, TECH_STACK.md, ADR 0003, PROGRESS를 현재 구조로 맞춘다.
- 첫 `./scripts/test-clients.ps1 -Stage All`(output/phase10/all-10.5.log): Web 단계 ax-check-web-63e2f0d796에서 `pnpm test:api` 68개 파일 904건 통과(auth-handoff를 rust 한 방향으로 줄여 Task 10.2a의 912건보다 8건 적다), `pnpm e2e` Chromium 162건 통과, 1건 건너뜀. Task 10.2a에서 실패한 groupware-mail.spec.ts 메일 연결 오류 시험이 이번에 통과해 수정을 확인했다. Devices 단계는 tool-env를 적용하지 않은 셸에서 실행해 `cargo`를 찾지 못하고 실패했다(시험 실패가 아닌 실행 환경 문제). 두 프로젝트 모두 스크립트가 정리했고 남은 컨테이너, volume, network, 이미지 0개를 확인했다.
- tool-env를 적용해 다시 실행한 `./scripts/test-clients.ps1 -Stage Devices` 종료 0(ax-check-devices-1e30fa5893, output/phase10/devices-10.5.log): Windows 실창 사원 검색, 상세 수정, 저장과 재조회, Windows 알림 수신, 본문 비노출, 최소화 창 복원, 대상 방 열기와 답장, 모바일 터치 화면 로그인, 결재, 채팅, 오프라인 안내, 업무 API 캐시 제외, 재접속, 설치형 PWA 390px 사원 검색과 수정이 통과했다. 남은 자원 0개.
- 빈 DB 기동: 두 단계 모두 빈 test volume에서 test-migrate, test-export-takeover, seed, api, worker, portal을 띄워 시험했다. local 프로필 빈 DB 기동과 첫 출력 SUCCEEDED는 Task 10.3(ax-t103-79d1de)에서 확인했다. 기존 로컬 DB 재배포는 아래 항목에 기록했다.
- 문서: README 구조 표, 요청 경로, 공용 규칙 위치, 시험 위치, 메일 연결 예시(web에서 api), 현재 상태를 고쳤다. ARCHITECTURE.md의 업무 API, 실시간과 작업 행과 요청 경로 절, TECH_STACK.md의 Rust 서버, Rust Worker, 마이그레이션 항목, docs/DEPENDENCIES.md의 npm 의존성 표와 메일, 채팅 문장을 현재 구성으로 바꿨다. docs/adr/0003-rust-single-backend.md를 새로 썼다.
- Phase 11 기술 안내서: diagram-design 절차로 output/tech-guide를 Rust 단일 백엔드 기준(작성일 2026-12-20, API 경로 129, 마이그레이션 40, 화면 39)으로 다시 만들었다. 이전 판은 output/tech-guide/2026-12-14에 두었다. 그림 4개 self_check, verify_geometry 지적 0건, 금지 문자 0건, 브라우저 콘솔 오류 0건이다. output/은 git에 남지 않는다.
- 기존 로컬 DB 재배포(사용자 확인 후, volume 보존): ax-platform-pilot은 6일 전 빌드(Next web, Node worker, receipt-api)였고 DB는 마이그레이션 38개, 출력 작업 4건 모두 SUCCEEDED, 대기 큐 없음이었다. 계획의 "migrate 0건"은 이미 Rust 구성으로 배포된 상태를 가정했으므로, 이번에는 0038, 0039 두 건이 적용되는 것이 기대값이다. 먼저 `pg_dump -Fc`로 output/phase10/pilot-before-10.5-20261221-004400.dump(622,530바이트)를 만들고, 이전 Next에서 hr-admin 세션을 만든 뒤 /api/me, /api/home, /api/my-profile/view 200, /api/purchase-receipts 403(권한 없음), 화면 7개 200을 기록했다. 오래된 Node worker가 소유권 인수와 겹치지 않도록 web, worker, receipt-api를 docker stop한 뒤 `pnpm start`를 실행했고 종료 0이다(output/phase10/pilot-redeploy-10.5.log).
- 재배포 결과: 마이그레이션 40개(0038, 0039 적용, 뒤이은 migrate 서비스는 0건), export-takeover 4건 처리, export_switch.owner와 기존 작업 4건의 owner는 rust(SUCCEEDED, attempts 4), app_users 19행, file_objects 4행으로 그대로다. Next가 발급한 기존 세션 쿠키로 /api/me, /api/home, /api/my-profile/view 200, /api/purchase-receipts 403이 재배포 전과 같고 모두 X-AX-Upstream rust다. 화면 /, /login, /employees, /mail, /payroll, /purchase-receipts, /chat 200. api, worker 로그에 ERROR, WARN, panic 없음. 이전 컨테이너 web, receipt-api는 compose에서 빠진 서비스라 중지 상태로 남겨 두었다(삭제는 사용자 확인 후).

## 2026-12-21 Phase 11 최종 검토, main 병합

- 성공 기준: origin/main의 새 커밋을 합친 결과에서 `pnpm check`, `pnpm test`, `pnpm build`, 전체 회귀(Web, Devices)가 통과하고, 최종 검토에서 나온 결함을 고친 뒤 main에 반영하고 push한다(사용자 지시 2026-12-21: 작업을 끝내고 push).
- origin/main에 디자인 시스템, Storybook 커밋 10개(202개 파일)가 있어 브랜치에 merge했다(9029160). 충돌 4건: apps/web/app/layout.tsx는 Next 삭제에 따라 지운 상태 유지, package.json은 양쪽 스크립트와 의존성을 합침, tsconfig.json은 .storybook include를 받고 .next/types는 넣지 않음, pnpm-lock.yaml은 main 쪽에서 `pnpm install`로 다시 만듦. main의 화면 코드에 지운 코드(Next, packages/server, Drizzle, pg-boss) import가 없고, 화면이 부르는 /api 경로가 모두 tests/api/route-baseline.json에 있는 것을 확인했다. main이 더한 화면 fetch 금지 규칙에 auth-client.ts가 걸려, 로그인 401을 로그인 이동 없이 돌려줘야 하는 이유를 적고 그 한 줄만 예외로 두었다. main 쪽은 crates, db, Cargo 파일을 바꾸지 않았다.
- 병합 뒤 `pnpm check` 종료 0(output/phase10/check-merge.log, 경계 271개 파일, conventions 기준선 49건), `pnpm test` 25개 파일 206건 통과, `pnpm build` 종료 0.
- 최종 검토(읽기 전용 검토 2건): Task 9.1부터 10.5까지(fcade07..af57032)와 초기 근태 이관 범위(2442de5..d802e0a). 두 범위 모두 권한, 행 범위, 멱등성, 감사, 시간대, 잠금에서 차단 결함이 없었다. 낮은 위험 3건 중 2건을 고쳤다(0ab7238): deploy/compose/private-https.yaml의 worker, seed, migrate 공유 환경이 Rust가 읽지 않는 NODE_EXTRA_CA_CERTS를 넣던 것을 AX_EXTRA_CA_FILE로 바꿨고(사설망 config 검사 통과), Next 소스가 없어 ENOENT로 끝나던 scripts/route-baseline.mjs는 기준표가 고정임을 알리고 종료 1로 끝낸다. 나머지 1건(local api가 migrate 완료에 의존하지 않음)은 Task 9.1 전부터 있던 구성이고 `pnpm start`가 migrate를 먼저 실행하므로 남겼다.
- 첫 병합 회귀(ax-check-web-674f165b29, output/phase10/all-merge.log)에서 `pnpm test:api` 904건은 모두 통과했지만 tests/api/exports.test.ts의 afterAll 정리가 export_job_items 외래 키 위반으로 실패했다. 정리 중 Worker가 스냅샷 행을 더하는 경쟁이라 작업 행을 FOR UPDATE로 먼저 잠근 트랜잭션에서 지우도록 고쳤다(0aac216). 자원 0개 확인.
- 다시 실행한 `./scripts/test-clients.ps1 -Stage All`(tool-env 적용) 종료 0(output/phase10/all-merge2.log): Web ax-check-web-0cc02bc174에서 `pnpm test:api` 68개 파일 904건, `pnpm e2e` Chromium 165건 통과(1건 건너뜀, main의 화면 시험 포함), Devices ax-check-devices-6f8a2f124c에서 WebView2 기기 코드 SSO, Windows 실창, Windows 알림, 모바일 터치, 설치형 PWA 390px가 통과했다. 두 프로젝트의 컨테이너, volume, network, 이미지 0개를 확인했다.

## 2026-12-21 보안 사전 점검

- 성공 기준은 현재 main의 웹, Rust 서버와 별도 Windows 앱 잠금 파일에서 탐지된 보안 공지와 철회 버전을 처리하고, 비밀값 검사와 보안 관련 회귀 검사 결과를 확인하는 것이다. 기존 기능과 검사 실패 기준은 유지한다.
- 기준 커밋은 `origin/main`의 `2e3eee6`이다. 이전 MVP 계획의 Next 서버는 Rust/Axum으로 이관되어 현재 포털, 서버, Worker, 별도 데스크톱 앱을 기준으로 검사했다. 다른 작업 폴더의 미커밋 화면 변경은 포함하지 않았다.
- `pnpm audit`에서 [Vite](https://github.com/advisories/GHSA-p4f5-76q4-ffq7) 1건과 [glob](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) 1건을 확인했다. Vite 8.3.7, archiver-utils의 glob 14.0.6으로 바꾸고 시험에서만 쓰는 ExcelJS를 개발 의존성으로 옮겼다. `cargo deny --manifest-path apps/desktop/Cargo.toml check advisories`에서 [RUSTSEC-2026-0649](https://rustsec.org/advisories/RUSTSEC-2026-0649.html), [0650](https://rustsec.org/advisories/RUSTSEC-2026-0650.html), [0659](https://rustsec.org/advisories/RUSTSEC-2026-0659.html)와 철회 버전 5건을 확인했다. 데스크톱 serde_json 1.0.157과 철회된 의존성의 수정 버전을 반영했다.
- `pnpm check:security`, `pnpm audit --prod`, `cargo check --manifest-path apps/desktop/Cargo.toml --locked -j 3` 통과. 루트 deny.toml의 기존 RUSTSEC-2023-0071 예외는 유지했다. 데스크톱에는 이 예외에 해당하는 패키지가 없다는 경고가 나왔다.
- `git archive`로 만든 추적 파일 전체에 Gitleaks 8.30.1 `dir --redact`를 실행했다. 최초 7건, 중간 9건, 설정 시험의 고정 키 2개를 동적으로 생성하도록 바꾼 뒤 7건으로 종료 1이다. 기존 테스트 Compose 설정 2건, 인증 벡터 3건, 교육과 구매 검토 토큰 벡터 2건으로 확인했다. 예외 규칙을 추가하지 않았다. .env 변형과 키 파일을 Git 및 Docker 빌드 대상에서 제외했다.
- `cargo test --offline --locked -p ax-kernel --test config`에서 새 기준 2건이 실패한 뒤 local/test 밖의 HTTPS 출처, OIDC 발급자, 비밀값 검증을 추가했다. `cargo test --locked -p ax-kernel --test config` 8건 통과. `cargo test --locked -p ax-kernel --test request_span`에서 경로 형식 검사 실패를 확인하고 요청 추적에는 매칭된 경로 형식과 요청 ID를 남기도록 바꿨다.
- `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm test` 25개 파일 206건, `pnpm build`, `node scripts/caddy-order.mjs` 통과. 격리 포털의 로그인 200, 비인증 내 정보 401, 서비스 워커 200, 내부 경로 404에 보안 헤더가 적용됐고 `pnpm exec playwright test password-login.spec.ts -g "보안 헤더"` 1건 통과.
- 별도 Compose 프로젝트 `ax-security-2e3eee6-9c02`의 격리 DB에 `cargo run --locked -p ax-server -- migrate`를 실행했다. 첫 `cargo test --workspace --locked --no-fail-fast`에서 CRLF에 따라 줄바꿈 비교가 실패한 lock_keys와 DB 연결 시간 초과가 발생한 exports가 실패했다. 임시 작업 폴더에서 batch.rs를 Git 원본 LF로 읽게 하고 `cargo test --workspace --locked --no-fail-fast -- --test-threads=4`를 실행해 557건 통과했다. 해당 파일은 원복했고 테스트 기준을 바꾸지 않았다.
- `pnpm check` 통과, API 경로 129개 누락 0건. 최종 `cargo test --locked -p ax-kernel --test config --test request_span` 9건과 `cargo fmt --all --check` 통과. 전용 DB의 자원명을 확인하고 `docker compose -p ax-security-2e3eee6-9c02`에 검사 구성과 `--profile test down --volumes --remove-orphans`를 지정했다. 남은 전용 컨테이너, 네트워크, 볼륨, 이미지 0건.
- `./scripts/test-clients.ps1 -Stage Web` 종료 0. ax-check-web-8fd1982a89에서 API 68개 파일 904건, Chromium 166건 통과, 전환 전후 단계를 지정해야 하는 session-handoff 1건은 건너뛰었다. 웹 검사 이미지를 만든 뒤 추가한 요청 추적 변경은 Rust 회귀와 `pnpm check`로 검증했다. 웹 검사 프로젝트의 컨테이너, 네트워크, 볼륨, 전용 이미지 0건을 확인했다.
- Sparrow, Fortify 본검사와 Windows 실창, 설치형 PWA 검사, P1 전체는 실행하지 않았다. 이번 결과는 저장소 사전 점검 범위이며 상용 분석의 무결점 판정이나 실제 운영 환경의 안전을 보증하지 않는다.
