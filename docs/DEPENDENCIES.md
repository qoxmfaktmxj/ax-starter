# 로컬 MVP 의존성 기록

기준일: 2026-09-24. 정확한 선택은 `package.json`, `pnpm-lock.yaml`, `Dockerfile`, `compose.yaml`에 고정했다. 이 문서는 현재 설치 결과와 로컬 실행 판단을 기록한다. 2026-12-20 Task 10.4에서 Next, Better Auth, Drizzle, pg-boss, pino, three를 지웠고 아래 표는 그 뒤의 npm 의존성이다. 서버와 Worker의 Rust 의존성은 [기술 스택](../TECH_STACK.md)과 Cargo.lock에 있다.

Windows 채팅 알림은 Cargo.lock의 Microsoft windows 0.61.3, windows-core 0.61.2와 winreg 0.56.0을 사용한다. 사용자별 앱 등록과 알림 센터 활성화를 지원하며 별도 푸시 서비스를 요구하지 않는다.

Windows 그룹웨어에서 사용하는 `gpui-component-assets` 0.5.1은 `gpui-component` 0.5.1의 체크 표시 등 표준 아이콘을 실행 파일에 포함한다. 패키지 manifest에서 Apache-2.0을 확인했다. [Windows 의존성](../apps/approval-desktop/Cargo.toml)

채팅 게이트웨이 `/api/chat/live`는 ax-server(`ax-groupware::chat`)가 axum `ws`(`tokio-tungstenite`/`tungstenite` 0.29, MIT/Apache-2.0)로 처리하고, Caddy가 `/api/*` 전체를 api로 보낸다. Node Worker의 `ws` 게이트웨이(`ax-chat-events:3011`)는 Task 10.4에서 apps/worker와 함께 지웠고, `ws` 8.23.1(MIT)은 채팅 e2e 시험(tests/e2e/chat-live.spec.ts)에만 남는다. Windows 클라이언트는 `async-tungstenite` 0.35.0(MIT)을 사용한다.

| 구성                         | 채택                                                         | 확인 내용                                                                                                                           |
| ---------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Node                         | 24.21.0 컨테이너                                             | 호스트 Node 22 설정은 변경하지 않음                                                                                                 |
| pnpm                         | 10.33.0                                                      | `minimumReleaseAge: 1440`, lockfile SHA-256 `44D0E53E816661BD066E30E160A2781ED102D3C799C1A83E24FA1FDFF2F39D32`                      |
| TypeScript                   | native CLI 7.0.2, 도구 API용 `@typescript/typescript6` 6.0.2 | `tsc --version`은 7.0.2, 설치된 6 패키지 manifest는 6.0.2이며 `tsc6 --version` 출력은 6.0.3                                         |
| React                        | 19.3.0                                                       | Vite 포털 빌드                                                                                                                      |
| PostgreSQL                   | 18.6                                                         | 개발 DB와 통합, 브라우저 테스트 DB를 분리                                                                                           |
| pg                           | 8.23.0                                                       | HTTP 시험 하네스와 export-reconcile 스크립트의 DB 접근. 마이그레이션은 `ax-server migrate`                                         |
| AG Grid Community, React     | 36.2.0, 36.2.0                                               | Enterprise 패키지 미도입                                                                                                            |
| Base UI                      | 1.8.0                                                        | 일괄편집 이동 확인 Dialog에 사용                                                                                                    |
| Blender                      | 5.2.1 LTS (빌드 도구)                                        | jarvis의 스튜디오 모델과 렌더 이미지 생성에 사용한 원본 도구. GPL-3.0-or-later 도구이며 저장소와 이미지에는 포함하지 않는다. Starter는 원본 GLB와 WebP를 가져오며 이전 블록 생성 스크립트는 제거했다 |
| ExcelJS, Playwright          | 4.4.0, 1.63.0                                                | 시험에서 출력 xlsx 읽기와 브라우저 검사. 출력물 생성은 Rust Worker(rust_xlsxwriter, Chromium 인쇄)                                 |
| Vitest, ESLint               | 5.0.1, 9.39.1                                                | ESLint TypeScript 플러그인은 8.70.1로 TS6 peer 범위 확인                                                                            |
| 로컬 글꼴                    | Pretendard v1.3.9, Geist Sans v1.7.2                         | 출처, SHA-256, OFL 전문은 [FONTS.md](FONTS.md)                                                                                      |

직접 설치된 앱 라이브러리 React, Base UI, AG Grid Community, ExcelJS, pg, zod, decimal.js, ws는 각 설치 package manifest에서 MIT를 확인했다. Playwright는 Apache-2.0을 확인했다. 이 결과는 전이 의존성, OS 패키지, 브라우저, 전체 이미지, 판매용 납품물의 라이선스 심사를 대신하지 않는다.

## 컨테이너 이미지

| 이미지                                    | 고정 digest                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `node:24-bookworm-slim`                   | `sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6` |
| `postgres:18.6`                           | `sha256:86c951e05bf56c93d95d397747fb8820ac76cc3bedb78f43abd83eedbe3666ae` |
| `ghcr.io/navikt/mock-oauth2-server:3.0.3` | `sha256:876229d27fc99d7b1ab00dcd64a59a8c10826a6260b68f042558d83a0323dfb7` |
| `busybox:1.37.0`                          | `sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e` |

계획의 OIDC 시작 후보 `3.1.4`는 registry에서 찾을 수 없었다. 실제 게시된 3.x 태그 `3.0.3`을 사용했다. Windows Docker Desktop에서 fixture에 `hostname: host.docker.internal`을 설정하면 Web의 같은 이름이 fixture 컨테이너 IP로 해석된다. 따라서 fixture가 내부와 호스트에서 모두 8090 포트를 사용하게 했고, 두 경로에서 동일 issuer discovery 응답을 확인했다. production 프로필은 fixture 사용을 거부한다.

외부 AI 키, 외부 글꼴, CDN, 관측 exporter는 없다. Next 텔레메트리 설정은 Task 10.4에서 Next와 함께 지웠다.

## 그룹웨어 메일

서버(`ax-groupware`)는 SMTP 제출에 lettre, IMAP 조회에 async-imap, MIME 본문 해석에 mail-parser를 사용한다. Nodemailer, ImapFlow, MailParser는 메일 시험(tests/api/mail.test.ts, tests/e2e/groupware-mail.spec.ts)의 개발 의존성으로만 남는다. 실제 메일 서버 주소와 자격은 서버에만 둔다. 로컬 및 격리 검사는 GreenMail 2.1.15를 사용한다. 앱 라이브러리 버전은 package.json, 검사 이미지 digest는 compose.yaml에 고정했다. [SMTP](https://nodemailer.com/smtp), [IMAP](https://imapflow.com/docs/api/imapflow-client/), [MIME](https://nodemailer.com/extras/mailparser), [검사 서버](https://greenmail-mail-test.github.io/greenmail/)
