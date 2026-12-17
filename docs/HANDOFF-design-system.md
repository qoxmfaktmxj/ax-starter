# 디자인 시스템 작업 인수인계

2026-12-17 기준. 사원, 급여, 제조 화면 분리와 웹 업무 공통 밀도 확대는 [진행 기록](PROGRESS.md)에서 확인한다.

## 위치

- 작업 폴더: `C:\Users\kms\Desktop\dev\ax-starter\.claude\worktrees\design-system`
- 기반 작업 브랜치 `feat/design-system`은 main `fba8aa0`에서 시작했다. `codex/storybook-ui`의 `30f36a3`을 GitHub main에 반영했다. 웹 업무 공통 밀도 확대는 `codex/workspace-ledger`에서 진행한다.
- 모든 명령은 이 폴더에서 실행한다. main checkout은 Codex가 `feat/rust-backend-unification`을 작업 중이라 추적 파일을 건드리지 않는다. `ax-platform-pilot` Compose 프로젝트도 건드리지 않는다.

## 끝난 것 (커밋, 검증함)

| 커밋      | 내용                                                               | 검증                                                              |
| --------- | ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `d41422b` | 컨벤션 문서와 검사, 토큰 정리, Storybook 11                        | `pnpm check`, 단위 테스트, 빌드                                   |
| `209ff21` | 화면 간 공유 코드를 `packages/ui`, `packages/grid`, 앱 루트로 이동 | 빌드 CSS 규칙 1,060개 동일, e2e 17개 파일 50건 통과               |
| `f797573` | ConfirmDialog, CheckboxField, Notice와 story                       | `pnpm check`, 단위 테스트 249건, Storybook에서 포커스와 검증 확인 |

경과와 수치는 [진행 기록](PROGRESS.md)의 2026-12-16 항목 3개에 있다. Rust 브랜치(`b075e10`)와는 `git merge-tree`로 확인했을 때 충돌이 없었다.

## 기준 화면 분리 후속 작업

`4bba848`은 검증 전 분리 커밋이다. 이후 사원 상세/첨부와 출력 처리를 각각 별도 hook으로 분리했다. 현재 page.tsx는 사원 269줄, 급여 228줄, 제조 167줄이다. ESLint 억제는 15건을 제거했고 제조 화면 간 import 한 건의 위치만 바뀌어 컨벤션 기준선은 49건이다.

- 사원 추가는 한 창에서 사번과 이름을 받는다. 빈 입력은 필수 검증으로 막는다. 사원 수정 중 닫기를 누른 뒤 Esc를 누르면 확인 창만 닫히고 원래 입력을 유지한다. 첨부 변경 후 일괄편집 초안과 실행 취소 기록을 유지한다.
- 급여대장에서는 조직 선택의 빈 항목을 ‘선택’으로 표시한다. 좁은 화면은 귀속월과 조직 입력에 각각 한 줄을 쓴다. 제조 체크박스는 16px 상자와 설명을 한 줄에 배치한다.
- Storybook의 ConfirmDialog 중첩확인, CheckboxField 담는곳별, 토큰 대비 표와 /design-system의 컴포넌트 탭에서 공통 동작을 확인한다.

## 다음 디자인 결정

사용자가 선택한 02 고밀도 장부는 사원관리, 급여, 제조를 거쳐 공통 WorkspaceShell로 확대했다. 이수 블루 원색과 검정 글자, 웹 촘촘한 그리드 28px, 표준 컨트롤 32px를 적용한다. 달력, 조직도, 메일, 채팅은 업무별 배치와 조작 흐름을 유지한다. 다른 공통 컴포넌트의 시안 선택은 열려 있다. 시안은 Astryx 0.6.3으로 검토했고 제품은 WorkspaceShell, SearchPanel, DataGrid를 사용한다. [웹 장부 기준](../DESIGN.md#웹-고밀도-장부)

1. 웹 장부는 화면에 보이는 행 수, 열 잘림, 키보드 이동을 먼저 확인한다. 사원관리 1280px와 1440px에서 상세를 열고 긴 월급의 끝자리와 고정된 이름을 확인한다. 추가 열은 표 안에서 좌우로 이동한다.
2. 2안은 장부 대조, 3안은 단건 확인, 4안은 조직 탐색에 맞춰 검토한다. 행의 초점, 출력 대상 체크, 현재 상세의 차이를 유지한다.
3. 5안의 변경 전후 비교는 일괄편집 중에만 검토한다. 필터로 가린 변경 건수와 실제 저장 범위를 대조한다. 사용자 선택 후 공통 토큰, Storybook, 화면 템플릿과 세 기준 화면을 함께 검증한다.

## Storybook 디자인 비교

2026-12-17에 기반 작업 `23d4f9d`와 시안/세 업무 화면 적용을 담은 `30f36a3`을 순차로 로컬과 GitHub main에 반영했다. [비교 화면](../packages/grid/comparison/Comparison.stories.tsx)과 전용 스타일은 Storybook에서만 불러온다.

`pnpm storybook`으로 실행하고 디자인 비교 > 업무 컴포넌트 > 5안 한눈에 보기를 연다. 같은 story 위쪽의 시안 탭을 쓰면 입력과 모의 저장 결과를 유지한다. 왼쪽에서 별도 story를 열면 처음부터 시작한다. 입력 상태, 브랜드, 명암, 언어를 바꾸고 키보드로 팀을 검색한다. 기본 밀도에서는 안별 행 높이를 비교하고, 도구 모음의 ‘보통’에서는 행을 55px로 맞춰 비교한다.

| 안 | 입력 높이 | 행 높이 | 먼저 확인할 점 |
| --- | --- | --- | --- |
| 01 표준 업무 | 36px | 38px | 저장과 취소, 중립색 머리글의 우선순위 |
| 02 고밀도 장부 | 32px | 28px | 웹에서 12행과 8개 데이터 열, CI 원색과 검정 글자 |
| 03 사원 명부 | 44px | 52px | 큰 조작 영역과 이름 식별, 한 화면의 행 수 |
| 04 조직 탐색 | 36px | 40px | 본부명 검색, 선택 경로, 수정 대상의 소속 강조 |
| 05 변경 검토 | 40px | 44px | 변경 개수, 이전 값과 입력값, 저장 후 강조 해제 |

02안의 표 머리글과 저장 버튼은 선택한 브랜드의 원색을 쓴다. 이전 혼합색 전환은 제거했다. [CI 매뉴얼 BS 16](https://www.isusystem.co.kr/files/ISU_CI.pdf#page=17) 기준 블루는 RGB(0, 143, 212), 그린은 RGB(153, 202, 60)이다.

현행 기준은 공통 SelectField를 쓰고 후보 5개는 검색형 콤보를 시험한다. 직책 필수 검증, 선택한 1명의 모의 저장, 표의 선택과 정렬은 비교용이다. 실제 업무의 저장 규칙이나 권한에는 변화가 없다. 실제 세 화면은 선택지가 짧은 조직과 상태 등에 공통 SelectField를 쓴다. 조직 경로와 변경 전후를 함께 쓸 때는 같은 셀에서 변경 표시를 우선한다.

## 지킬 방향

- 화면 분리는 코드 이동이다. 요청 본문, requestId, rowVersion, 권한 판정을 바꾸지 않는다.
- 화면 간 import는 쓰는 파일에서 직접 한다. 기준선을 피하려고 props로 돌리지 않는다. 기준선은 줄이기만 한다.
- 새 공통 입력은 `data-ui` 속성을 달고, 화면 CSS의 요소 기본값은 `:where(:not([data-ui]))`로 그것을 뺀다.
- 공통 컴포넌트를 화면에 맞춰 구부리지 않는다. 1:1로 안 맞으면 그대로 두고 기록한다. 지금 남긴 것은 옵션에 `disabled`가 붙거나 빈 항목이 없는 select 11개, 파일 입력, textarea다.
- `<p role="alert" className="inboxError">`를 Notice로 바꾸는 일은 모양이 바뀌므로 화면 확인과 함께 따로 한다.
- 이수 CI는 색 토큰까지만 지킨다.
- 문서, 주석, 화면 문구에 U+00B7, U+2013, U+2014를 쓰지 않는다.

## 실행할 때 주의

- 타입 검사: `node node_modules/@typescript/native/bin/tsc --noEmit`. `node_modules/typescript/bin/tsc`는 없다. 없는 경로를 `grep`에 물리면 출력이 비어 통과처럼 보인다.
- ESLint: `node node_modules/eslint/bin/eslint.js`. Prettier: `node node_modules/prettier/bin/prettier.cjs --write --end-of-line auto`. 단위 테스트: `node node_modules/vitest/vitest.mjs run tests/unit`. 셸 훅이 `pnpm exec`와 `grep` 출력을 바꾼다.
- 많은 파일이 CRLF다. 스크립트로 고칠 때는 LF로 바꿔 고친 뒤 되돌린다. python은 없다.
- Storybook: `pnpm storybook` (6006).
- 검증은 전용 Compose 프로젝트로 실행한다. 실행 파일과 첫 24개 spec 목록은 로컬 `output/ds-261216/run-e2e.sh`, `output/ds-261216/final-specs.txt`에 있다. 스크립트가 시작할 때 기존 검사 자원을 제거하므로 프로젝트 이름과 소유자를 먼저 확인한다.

## 뒤로 미룬 것

- 공통 셸 적용 뒤 화면별 밀도와 조작 상태의 전수 확인.
- TextField와 SelectField가 담는 곳의 CSS 대신 자기 모양을 갖게 하기. PageShell 화면 26개를 눈으로 확인해야 한다.
- `home/navigation` 이동은 Rust Phase 10.2 뒤. Codex checkout의 `vitest.config.ts` exclude와 `.gitignore` 수정은 Task 5.2 뒤.
- 로고 SVG 색(`#008FD5`)과 CI 색(`#008FD4`)의 차이.
- main checkout의 `docs/HANDOFF-rust-unification-codex.md` 13절에 있는 결정 5개.
