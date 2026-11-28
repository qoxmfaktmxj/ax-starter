# AX Starter 그룹웨어 1차 인계

2026-11-28. 인계 대상은 `qoxmfaktmxj/ax-starter`의 `main`이다. 이 저장소에서 실행되는 것은 그룹웨어 로그인, HR, ERP 구매와 메일의 첫 구현이다. 통합 플랫폼 v0.3의 별도 Rust 저장소 이관과 임원 데모는 다음 단계다. [아키텍처 결정과 단계별 차이](docs/PLATFORM_ARCHITECTURE_V0_3.md)

## 다른 PC에서 시작

Git과 Linux 컨테이너용 Docker Compose를 준비한다. 아래 PowerShell 명령은 새 폴더에서 실행한다. 이 구성은 포트를 교체하는 `!override`를 사용한다. 실행 검증 버전은 Docker Compose 2.40.3-desktop.1이다.

```powershell
git clone --branch main https://github.com/qoxmfaktmxj/ax-starter.git
Set-Location ax-starter
git log -1 --oneline
docker compose version
$gw = @('-p','ax-groupware-demo','-f','compose.yaml','-f','compose.groupware.yaml','--profile','local')
docker compose @gw config --quiet
docker compose @gw build web migrate
docker compose @gw up -d db oidc groupware-mail init-files
docker compose @gw run --rm migrate
docker compose @gw run --rm seed
docker compose @gw up -d --no-build web worker
docker compose @gw ps
```

[그룹웨어 로그인](http://localhost:3188/login)을 연다. 데모 포트는 웹 3188, 로컬 SSO 8188이다. 기존 체크아웃에서 이어갈 때는 작업 내용을 확인한 뒤 `main`에서 `git pull --ff-only origin main`으로 갱신한다. 새 PC의 시드는 가상 계정과 업무 데이터를 만든다. 받은편지함은 비어 있으므로 아래 4번에서 첫 메일을 보낸다. 가상 DB, 검사 캡처와 실제 메일 자격 증명은 Git으로 이동하지 않는다. 종료는 `docker compose @gw stop`, 다시 열 때는 `docker compose @gw up -d web worker`다.

## 첫 확인 순서

모든 비밀번호 테스트 계정의 로컬 비밀번호는 `local-fixture-pass-2026`이다. 다른 역할은 별도 브라우저 프로필이나 로그아웃 후 로그인해 확인한다.

| 순서 | 계정과 확인할 동작 |
| --- | --- |
| 1. 그룹웨어 | `hr-admin`으로 로그인한다. 메인에서 HR 시스템, ERP 시스템, 메일을 확인한다. ‘내 업무’와 ‘포털’ 선택은 계정에 저장된다. |
| 2. HR | HR 시스템에서 사원관리, 인사/조직, 내 신청함을 연다. 교육 신청은 `org-manager`, `education-reviewer`가 순서대로 결재한다. |
| 3. ERP | `purchase-user`가 구매요청을 작성한다. `org-manager`, `purchase-manager`가 승인하고 `purchase-buyer`가 공급사별 발주 초안을 만든다. |
| 4. 메일 | `hr-admin`의 메일에서 `org-manager@ax.example.test`로 한 통 보내고 `org-manager`로 로그인해 열고 답장한다. 받은편지함, 보낸편지함과 답장 제목을 확인한다. |

외부 주소 송수신용 SMTP/IMAP 어댑터도 있다. 격리 환경에서는 별도 도메인 사서함으로 왕복을 확인했다. 실제 인터넷 사서함을 지정하는 절차는 [메일 설정](README.md#외부-메일-서비스-연결)에 있다. 테스트용 GreenMail은 메모리 사서함이며 재시작하면 받은 메일이 초기화된다. 그룹웨어로 보낸 내역은 PostgreSQL에 저장된다.

## 이번 체크아웃에서 추가로 확인할 항목

- 로그인 배경의 ISU 심볼은 876바이트 SVG다. 데스크톱에서는 입력 폼 왼쪽, 모바일에서는 위쪽에 표시한다. [디자인 기준](DESIGN.md#그룹웨어-로그인과-결재-진입)
- 교육이나 구매를 상신한 뒤 조직 책임자로 ‘내 업무’를 열면 현재 처리할 최신 3건이 보인다. 제목이나 접수번호를 선택해 결재 상세로 이동한다.
- SAP는 가상 원화 일반전표를 XML로 만들어 로컬 수신기에 두 번 접수하는 단계다. 실행 명령, 입력 예시와 중복 검사 방법은 [SAP 회계 전표 파일 시연](README.md#sap-회계-전표-파일-시연)에 있다.

로그인 또는 화면 설정에서 한국어/English를 선택한다. 구매 담당자는 승인된 요청의 발주를 확정한 뒤 부분 입고하고, ERP의 입고 장부에서 위치와 수량을 확인한다. 기존 시연 DB에는 웹을 갱신하기 전에 migrate를 실행한다. 운영 계열사와 적용 후보, 실제 구현 범위는 [계열사별 ERP 분석](docs/ISU_ERP_SCOPE.md)에 있다.

## 다음 개발자가 볼 파일

| 작업 | 시작점 |
| --- | --- |
| 로그인, 홈과 시스템 진입점 | [로그인](apps/web/app/login/LoginScreen.tsx), [그룹웨어 홈](apps/web/app/home/WorkspaceHome.tsx) |
| 교육과 구매 | [결재 서비스](packages/server/approvals/service.ts), [구매 서비스](packages/server/purchasing/service.ts) |
| 메일 계약과 연결 | [계약](packages/contracts/mail.ts), [서버 계정 설정](packages/server/mail/account.ts), [발송](packages/server/mail/service.ts), [수신](packages/server/mail/imap.ts), [화면](apps/web/app/mail/page.tsx) |
| 검증 재현 | [그룹웨어 브라우저 테스트](tests/e2e/groupware-mail.spec.ts), [메일 DB 통합 테스트](tests/integration/mail.test.ts), [전체 검사 명령](README.md#검사), [실행 결과](docs/PROGRESS.md#2026-11-28-그룹웨어-메인-hr과-erp-진입-smtpimap-메일) |

## 1차 인계 당시 검증 결과

`05fea20` 기준 정적 검사와 Docker runtime 빌드 통과. 단위 41개, PostgreSQL 통합 51개, 최종 이미지의 브라우저 테스트 75개가 통과했다. 별도 TLS 메일 서버로 계정 설정 파일을 적용해 양방향 송수신도 확인했다. 인터넷 실계정, v0.3 성능 벤치, 사내 운영 환경은 후속 범위다.

## 다음 작업의 기준

이 저장소에서 제품 시연을 이어가려면 먼저 위 네 흐름을 실행한다. 그룹웨어의 다음 기능 후보는 공지, 일정/회의실, 통합 알림함이다. 실메일 연동은 사용자가 정한 후속 작업이다. 이번 인계에는 테스트 데이터만 포함한다.

통합 플랫폼 개발을 시작하는 경우 [v0.3의 P0](docs/PLATFORM_ARCHITECTURE_V0_3.md#로드맵과-완료-기준)부터 시작한다. 새 저장소 위치와 원본 이관 기준 커밋을 확인하고, vibe-hr 이력 보존 이관 전후 테스트와 측정 환경을 고정한다. 현재 AX Starter 로컬 기능 검사 건수는 v0.3의 성능, 운영 또는 M1 완료 증거로 쓰지 않는다.
