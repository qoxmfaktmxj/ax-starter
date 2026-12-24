# 코딩 컨벤션

화면 코드와 공통 UI에 적용하는 규칙이다. 규칙마다 검사 수단이 있고 `pnpm check`가 모두 실행한다. 검사가 없는 규칙은 이 문서에 넣지 않는다. 화면의 모양과 동작 기준은 [DESIGN.md](../DESIGN.md), 저장소 작업 규칙은 [AGENTS.md](../AGENTS.md)에 있다.

## 기존 위반을 다루는 방법

규칙을 넣은 시점에 이미 있던 위반은 기준선 파일에 고정했다. 새 위반은 실패하고 기존 위반은 고치는 만큼 기준선에서 빠진다.

| 검사 | 기준선 | 고친 뒤 할 일 |
| --- | --- | --- |
| ESLint | [eslint-suppressions.json](../eslint-suppressions.json) | `pnpm lint --prune-suppressions` |
| 컨벤션 검사 | [conventions-baseline.json](../scripts/conventions-baseline.json) | `pnpm conventions --update` |

기준선을 늘리는 방향으로 고치지 않는다. 새 코드가 규칙에 걸리면 코드를 고친다. 규칙이 틀렸다면 규칙과 이 문서를 함께 바꾼다.

## 화면 코드 (`apps/web/app`, `apps/web-portal`)

| 규칙 | 이유 | 검사 |
| --- | --- | --- |
| 화면 폴더는 다른 화면 폴더의 모듈이나 CSS를 가져오지 않는다. 두 화면이 같이 쓰면 아래 [공유 코드의 위치](#공유-코드의-위치)로 옮긴다. | 한 화면을 고치면 다른 화면이 깨진다. | 컨벤션 검사 `cross-screen-import` |
| 서버 요청은 `packages/ui/request`의 `requestJson`, `postJson`, `useRemote`로 한다. `fetch`를 직접 부르지 않는다. | 401 처리와 오류 문구가 화면마다 달라지지 않게 한다. | ESLint `no-restricted-globals` |
| `packages`는 `@/packages/...`로 가져온다. | 파일을 옮겨도 경로가 그대로다. | ESLint `no-restricted-imports` |
| `window.alert`, `confirm`, `prompt`를 쓰지 않는다. 공통 대화상자를 쓴다. | 번역, 초점 복귀, 입력 검증을 적용할 수 없다. | ESLint `no-alert` |
| hook은 최상위에서 부르고 의존성 배열을 빠짐없이 적는다. | 오래된 값으로 저장하거나 조회하는 버그를 막는다. | ESLint `react-hooks/rules-of-hooks`, `react-hooks/exhaustive-deps` |
| 파일은 400줄(빈 줄과 주석 제외)을 넘기지 않는다. | 조회, 열 정의, 저장 명령, 화면 조립을 한 파일에 두지 않는다. | ESLint `max-lines` |
| UI는 repository와 서버 구현을 가져오지 않는다. | AGENTS.md 3항. | `scripts/check-boundaries.ts` |

### 공유 코드의 위치

| 성격 | 위치 | 지금 있는 것 |
| --- | --- | --- |
| 세션과 메뉴를 모르는 UI | `packages/ui` | `workspace/Workspace.tsx`(셸, 버튼, 입력, 패널), `workspace/SelectField.tsx`, `workspace/CheckboxField.tsx`, `workspace/Notice.tsx`, `workspace/Pages.tsx`(이전/다음), `ConfirmDialog.tsx`, `DirtyDialog.tsx`, `request.ts` |
| 표 | `packages/grid` | `DataGrid.tsx`(서버 페이징, 편집), `Table.tsx`(받은 행을 보여주는 읽기 전용 표) |
| 여러 화면이 쓰는 CSS | `packages/ui/workspace` | `panels.css`(패널, 목록 행, 행동 줄, 알림), `page.css`(PageShell 본문), `forms.css`(입력 묶음, 폼) |
| 로그인한 사용자, 메뉴, 화면 이동을 아는 코드 | `apps/web/app` 루트 파일 | `PageShell.tsx`(권한 확인, 저장 요청, 작성 중 입력), `UserShell.tsx`(메뉴, 조회 범위), `navigation.ts`(메뉴 목록), `NavigationGuard.tsx`(저장하지 않은 입력 보호), `useWorkspaceUser.ts`, `leaveWorkspace.ts` |
| 한 업무 영역의 두세 화면이 같이 쓰는 폼과 상태 | `apps/web/app` 루트 파일. CSS는 `forms.css` | `LotFields.tsx`(로트 배부), `InspectionFields.tsx`(검사 측정값), `MesStatus.tsx`(MES 상태와 수량 표시), `PickList.tsx`(한 행을 고르는 목록), `useLive.ts`(주기적으로 다시 읽기) |

`packages/ui`는 `apps`와 `packages/grid`를 가져올 수 없다(`scripts/check-boundaries.ts`).

### 화면 파일을 나누는 기준

400줄을 넘으면 아래 순서로 떼어낸다. 줄 수를 맞추려고 임의로 자르지 않는다.

1. 다른 화면도 쓰는 것은 `packages/ui`로 옮긴다.
2. 그리드 열 정의와 표시 형식은 `columns.ts`.
3. 저장, 삭제, 출력 요청과 그 진행 상태는 `use<업무>.ts` hook.
4. 대화상자와 상세 패널은 각자 컴포넌트 파일.
5. `page.tsx`에는 권한에 따른 조립과 배치만 남긴다.

## CSS와 디자인 토큰

| 규칙 | 이유 | 검사 |
| --- | --- | --- |
| 색은 토큰만 쓴다. `#hex`, `rgb()`, `hsl()`은 `packages`의 토큰 정의(`--이름: 값`)에만 쓴다. | 브랜드 4종과 라이트/다크가 토큰으로 바뀐다. | 컨벤션 검사 `raw-color` |
| `z-index`는 `--z-*` 토큰을 쓴다. 한 컴포넌트 안의 겹침은 `0`, `1`, `-1`까지 쓸 수 있다. | 대화상자, 메뉴, 건너뛰기 링크의 순서가 한 곳에서 정해진다. | 컨벤션 검사 `z-index` |
| `@media` 폭은 `max-width` 660, 900, 1080px과 `min-width` 661, 901, 1081px만 쓴다. | 화면마다 다른 폭에서 배치가 바뀌지 않게 한다. | 컨벤션 검사 `breakpoint` |
| 화면 CSS는 다른 화면 CSS를 가져오지 않는다. | 위와 같다. | 컨벤션 검사 `cross-screen-import` |

화면 CSS에 `.화면 label`, `.화면 input`처럼 요소 이름으로 거는 기본값을 새로 쓰지 않는다. 공통 입력 컴포넌트를 쓰고 배치는 감싸는 요소의 class로 정한다. 이미 있는 기본값은 `:where(:not([data-ui]))`를 붙여 새 공통 컴포넌트(`data-ui` 속성)를 건드리지 않게 한다. `page.css`, `panels.css`, `workspace.css`에는 붙여 두었다.

빌드가 화면별로 CSS를 나누므로 `forms.css`, `panels.css`, `page.css`와 화면 CSS가 실리는 순서는 화면마다 다르다. 공용 규칙을 덮어쓸 때는 순서에 기대지 말고 `.benefitForm.benefitDecision`처럼 선택자 구체성을 높인다.

폭 기준의 뜻: 660px 이하는 한 손 화면(입력을 한 열로), 900px 이하는 표를 한 열로, 1080px 이하는 메뉴를 버튼으로 접는다. 컴포넌트 자신의 폭에 따라 바뀌는 배치는 `@container`를 쓰며 값에 제한이 없다.

브라우저 시험에서 가로 넘침은 `document.body.scrollWidth`로 잰다. 업무 셸이 `html`과 `body`를 `overflow-x: clip`으로 자르므로 `document.documentElement.scrollWidth`는 내용이 넘쳐도 창 폭과 같다.

토큰 파일과 범위:

| 파일 | 내용 |
| --- | --- |
| [tokens/index.css](../packages/ui/tokens/index.css) | 원시 값. ISU CI 색, 중립색, 글자, 간격, 컨트롤 높이, 쌓임 순서, 그림자 |
| [semantic.css](../packages/ui/semantic.css) | 역할 토큰. 브랜드 4종, 다크 모드, 비활성, 업무 상태, 표 구역(`--grid-*`) |
| [tokens/workspace.css](../packages/ui/tokens/workspace.css) | 업무 화면의 값. 셸이 있는 페이지와 `html[data-surface="workspace"]`에 적용 |
| [density.css](../packages/ui/density.css) | 표 밀도 |
| [grid.css](../packages/grid/grid.css) | DataGrid 전용 모양. 토큰은 semantic.css에 둔다 |

## 공통 컴포넌트와 Storybook

- 공통 컴포넌트는 `packages/ui`와 `packages/grid`에 둔다. 컴포넌트 옆에 `<이름>.stories.tsx`를 둔다.
- story는 컴포넌트가 지원하는 상태를 모두 보여준다. 기본, 포커스, 진행 중, 비활성, 오류, 읽기 전용 중 해당하는 것을 넣는다.
- story는 업무 셸 없이 그려져야 한다. 그려지지 않으면 컴포넌트 CSS가 조상 선택자에 기대고 있는 것이므로 CSS를 고친다.
- story의 데이터는 가상 데이터다. 서버 요청을 보내지 않는다.
- `pnpm storybook`으로 띄우고 `pnpm storybook:build`로 정적 파일을 만든다. 사용 통계와 버전 확인은 꺼져 있고 글꼴과 이미지는 저장소 안의 파일만 쓴다.
- 도구 모음에서 브랜드, 명암, 표 밀도, 언어를 바꿔 확인한다. `기초 규칙/토큰`의 대비 표가 조합마다 4.5:1을 다시 계산한다.

## 문서와 문구

| 규칙 | 검사 |
| --- | --- |
| U+00B7(가운뎃점), U+2013(en dash), U+2014(em dash)를 쓰지 않는다. 나열에는 쉼표, 결합에는 슬래시, 구분에는 ASCII 하이픈을 쓴다. | 컨벤션 검사 `forbidden-character`. 기준선 없이 0건이어야 한다. |

## 다음에 넣을 규칙

검사를 붙일 수 있을 때 위 표로 올린다.

- 글자 크기와 간격은 토큰만 쓴다. 지금은 리터럴이 많아 기준선이 규칙보다 커진다. 화면을 옮기면서 줄인 뒤 검사를 켠다.
- Rust 규칙(의존성 버전은 `[workspace.dependencies]`, 업무 crate의 SQL은 `.sql` 파일, JS 동작을 흉내 내는 함수는 `ax-kernel`, 역할 이름은 상수).
- `pnpm check`에 단위 테스트를 넣는다.
