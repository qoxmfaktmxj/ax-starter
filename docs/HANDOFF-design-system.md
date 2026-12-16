# 디자인 시스템 작업 인수인계

2026-12-16 기준. 사용자가 작업을 멈추고 다른 곳에서 잇기로 했다. 이 문서 하나로 이어갈 수 있게 적는다.

## 위치

- 작업 폴더: `C:\Users\kms\Desktop\dev\ax-starter\.claude\worktrees\design-system`
- 브랜치: `feat/design-system` (main `fba8aa0` 기준). push와 merge는 하지 않았다.
- 모든 명령은 이 폴더에서 실행한다. main checkout은 Codex가 `feat/rust-backend-unification`을 작업 중이라 추적 파일을 건드리지 않는다. `ax-platform-pilot` Compose 프로젝트도 건드리지 않는다.

## 끝난 것 (커밋, 검증함)

| 커밋      | 내용                                                               | 검증                                                              |
| --------- | ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `d41422b` | 컨벤션 문서와 검사, 토큰 정리, Storybook 11                        | `pnpm check`, 단위 테스트, 빌드                                   |
| `209ff21` | 화면 간 공유 코드를 `packages/ui`, `packages/grid`, 앱 루트로 이동 | 빌드 CSS 규칙 1,060개 동일, e2e 17개 파일 50건 통과               |
| `f797573` | ConfirmDialog, CheckboxField, Notice와 story                       | `pnpm check`, 단위 테스트 249건, Storybook에서 포커스와 검증 확인 |

경과와 수치는 [진행 기록](PROGRESS.md)의 2026-12-16 항목 3개에 있다. Rust 브랜치(`b075e10`)와는 `git merge-tree`로 확인했을 때 충돌이 없었다.

## 하다 만 것 (WIP 커밋 `4bba848`, 검증 전)

기준 화면 3개(사원, 급여, 제조)를 공통 컴포넌트로 바꾸고 400줄 아래로 나눴다. 변경은 WIP 커밋 `4bba848`에 있다. push하지 않았다.

| 화면 | `page.tsx` 줄 수 | 새 파일 | 교체한 컨트롤                            |
| ---- | ---------------- | ------- | ---------------------------------------- |
| 제조 | 1,242 -> 171     | 10개    | 체크박스 2개                             |
| 급여 | 1,319 -> 229     | 9개     | 체크박스 6개, select 2개                 |
| 사원 | 1,574 -> 410     | 8개     | confirm/prompt 5곳, select 2개, 버튼 8개 |

공통 CSS도 같이 고쳤다. `workspace.css`와 `panels.css`의 조회 조건 label 기본값 3곳에 `:where(:not([data-ui]))`를 붙였고, CheckboxField story에 본문 안 조회 조건을 추가했다.

검증 상태:

- 제조와 급여: 타입 검사, ESLint(`--pass-on-unpruned-suppressions`) 통과를 직접 확인했다.
- 사원: 에이전트 보고만 있다. 결과를 검토하지 않았고 검사를 다시 돌리지 않았다.
- 돌리지 않은 것: `pnpm check`, 전체 단위 테스트, 빌드, Storybook 빌드, e2e.
- `pnpm check`는 지금 실패할 것이다. 쓰지 않는 ESLint 억제가 남았고, 컨벤션 기준선의 키 하나가 옮겨졌다(아래 2번).

## 이어서 할 일

1. 사원 화면을 검토한다.
   - `page.tsx`가 한도에 닿아 있다(ESLint 기준 약 398줄). 직접 `fetch` 5건을 `requestJson`으로 바꾸고 상세 조회와 출력을 `useEmployeeDetail.ts`, `useEmployeeExport.ts`로 빼는 것을 권한다.
   - `employee-workspace.css`에 `.employeeEditPopup[data-nested-dialog-open] { filter: brightness(0.4); }`가 추가됐다. 겹친 대화상자를 구분하려는 것이고 어느 화면에나 생기는 문제라 `workspace.css`의 `.workspaceModalPopup`으로 옮기는 것을 권한다.
   - ConfirmDialog 기본 문구 "확인"의 영어 번역 키가 없다. 번역 파일에 추가한다.
   - 사원 추가에서 빈 값은 전에는 취소였고 지금은 required 검증이 막는다. 의도한 변화다.
2. 기준선을 정리한다.
   - `package.json`의 lint 스크립트와 같은 인자에 `--prune-suppressions`를 붙여 쓰지 않는 억제를 지운다.
   - `pnpm exec tsx scripts/check-conventions.ts --update`. `manufacturing/page.tsx`의 화면 간 import 1건이 `manufacturing/Register.tsx`로 옮겨질 뿐 전체 49건은 늘지 않아야 한다. `git diff`로 확인한다.
3. `pnpm check`, 단위 테스트, `pnpm build`, `pnpm storybook:build`를 돌린다.
4. e2e를 돌린다. `bash output/ds-261216/run-e2e.sh final <spec...>`. 실행 파일과 Compose 덮어쓰기 파일은 `output/ds-261216/`에 남아 있다. 대상은 `output/ds-261216/baseline-e2e.log`의 17개 파일에 `density`, `grid-interactions`, `lot-trace`, `inventory-valuation`, `pay-profiles`, `nonconformance`를 더한다. 끝나면 AGENTS.md 8번대로 `ax-ds-261216` 프로젝트와 전용 이미지를 정리한다.
5. [진행 기록](PROGRESS.md)에 성공 기준, 실제로 돌린 명령과 결과, 아래 "보이는 변화"를 적고 커밋한다.
6. main 반영은 사용자에게 묻는다.

## 지킬 방향

- 화면 분리는 코드 이동이다. 요청 본문, requestId, rowVersion, 권한 판정을 바꾸지 않는다.
- 화면 간 import는 쓰는 파일에서 직접 한다. 기준선을 피하려고 props로 돌리지 않는다. 기준선은 줄이기만 한다.
- 새 공통 입력은 `data-ui` 속성을 달고, 화면 CSS의 요소 기본값은 `:where(:not([data-ui]))`로 그것을 뺀다.
- 공통 컴포넌트를 화면에 맞춰 구부리지 않는다. 1:1로 안 맞으면 그대로 두고 기록한다. 지금 남긴 것은 옵션에 `disabled`가 붙거나 빈 항목이 없는 select 11개, 파일 입력, textarea다.
- `<p role="alert" className="inboxError">`를 Notice로 바꾸는 일은 모양이 바뀌므로 화면 확인과 함께 따로 한다.
- 이수 CI는 색 토큰까지만 지킨다.
- 문서, 주석, 화면 문구에 U+00B7, U+2013, U+2014를 쓰지 않는다.

## 보이는 변화

- 급여대장의 "조직" 빈 항목이 "조직 선택"에서 "선택"으로 바뀌고 폭이 옆 입력과 같아진다.
- 체크박스 줄 높이가 36px가 된다. 제조의 체크박스 2곳은 입력 폭 전체에서 16px 상자와 레이블 한 줄로 바뀐다.
- 사원 추가는 prompt 2번에서 대화상자 1개로, 삭제 예정과 수정 버리기 확인은 ConfirmDialog로 바뀐다.

## 실행할 때 주의

- 타입 검사: `node node_modules/@typescript/native/bin/tsc --noEmit`. `node_modules/typescript/bin/tsc`는 없다. 없는 경로를 `grep`에 물리면 출력이 비어 통과처럼 보인다.
- ESLint: `node node_modules/eslint/bin/eslint.js`. Prettier: `node node_modules/prettier/bin/prettier.cjs --write --end-of-line auto`. 단위 테스트: `node node_modules/vitest/vitest.mjs run tests/unit`. 셸 훅이 `pnpm exec`와 `grep` 출력을 바꾼다.
- 많은 파일이 CRLF다. 스크립트로 고칠 때는 LF로 바꿔 고친 뒤 되돌린다. python은 없다.
- Storybook: `pnpm storybook` (6006).
- 지금 떠 있는 것은 없다. Storybook 서버와 `ax-ds-261216` 컨테이너, 네트워크, volume, 전용 이미지 3개를 모두 내렸다.

## 뒤로 미룬 것

- 나머지 화면 약 40개.
- TextField와 SelectField가 담는 곳의 CSS 대신 자기 모양을 갖게 하기. PageShell 화면 26개를 눈으로 확인해야 한다.
- `home/navigation` 이동은 Rust Phase 10.2 뒤. Codex checkout의 `vitest.config.ts` exclude와 `.gitignore` 수정은 Task 5.2 뒤.
- 로고 SVG 색(`#008FD5`)과 CI 색(`#008FD4`)의 차이.
- main checkout의 `docs/HANDOFF-rust-unification-codex.md` 13절에 있는 결정 5개.
