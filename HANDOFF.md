# AX Workspace 실행과 인계

2026-12-11에 Claude로 작업을 넘겼다. 현재 제품 기준점, 검증 결과, 미완성 교대근무 초안과 다음 작업의 인수 기준은 [Claude 개발 인계서](docs/CLAUDE_HANDOFF_2026-12-11.md)에 있다. 이 파일의 실행/설치 절차는 계속 사용할 수 있다.

## 세 가지 진입점

| 환경 | 실행 방법 | 확인할 업무 |
| --- | --- | --- |
| 웹사이트 | [브라우저 로그인](http://localhost:3190/login) | 같은 계정으로 홈, 사원, 결재, 구매, 메일, 채팅을 연다. |
| Windows | [현재 PC용 설치 프로그램](output/web-first/release/AX-Workspace-Setup.exe) 또는 [실행 파일](output/web-first/release/AX-Workspace.exe) | 비밀번호 또는 시스템 브라우저 SSO, WebView2 실창, 최소화 상태의 알림과 해당 방 복원 |
| 모바일 PWA | 사설 HTTPS 포털을 열고 Android Chrome의 ‘앱 설치’ 또는 iOS Safari의 공유/‘홈 화면에 추가’를 선택한다. | 결재, 직원 채팅과 알림, 세로 화면 입력, 연결 단절과 재접속 |

기본 실행 파일의 서버 주소는 `http://localhost:3190/`이다. 다른 직원 PC에 배포할 때는 아래 방법으로 공통 HTTPS 주소를 지정해 설치 파일을 빌드한다. 로컬 시연은 가상 계정과 데이터만 사용한다.

## 웹부터 시작

Node 24, pnpm 10.33.0, Docker Desktop Linux 컨테이너, Compose 2.40 이상이 필요하다. 저장소 루트 PowerShell에서 실행한다.

```powershell
pnpm install --frozen-lockfile
pnpm start
```

`pnpm start`는 포털과 서비스 이미지를 빌드한 뒤 DB 이관, 빈 DB 시드, 웹/API/Worker 기동을 수행한다. 기존 `ax-platform-pilot` 프로젝트의 저장소를 이어 쓴다. 개발 중에는 `pnpm dev`로 React/CSS 변경을 계속 빌드하고 브라우저나 앱에서 새로고침한다. `pnpm build`는 정적 포털 빌드, `pnpm stop`은 현재 프로젝트 중지다. 사내 TLS 검사로 컨테이너가 인증서를 신뢰하지 못하면 빌드 전에 `AX_BUILD_CA_FILE`에 신뢰할 공개 CA PEM 파일의 절대 경로를 지정한다.

## Windows 설치 및 개발

Windows x64 MSVC Rust, Visual C++ 빌드 도구, Windows SDK가 필요하다. 배포 PC는 WebView2 Runtime 및 포털 서버 연결이 필요하다. 이 PC의 격리 Rust 도구는 `. ./output/migration-261203/tool-env.ps1`로 적용할 수 있다.

```powershell
pnpm desktop:build
```

Tauri CLI 출력에 실행 파일과 NSIS 설치 파일 경로가 표시된다. 설치 범위는 현재 Windows 사용자다. 로컬 산출물은 코드 서명 전 버전이다. 웹에서는 브라우저 SSO 로그인, Windows에서는 앱의 ‘SSO로 로그인’과 ‘기본 브라우저 열기’를 누른 뒤 표시된 기기 코드를 별도 브라우저에서 확인하고 승인한다.

## 휴대폰 연결

Android USB 개발 기기가 연결돼 있으면 아래 두 포트를 포워딩하고 휴대폰 Chrome에서 `http://localhost:3190/login`을 연다. 이 주소는 휴대폰에서 연결된 개발 PC를 가리킨다.

```powershell
adb reverse tcp:3190 tcp:3190
adb reverse tcp:8190 tcp:8190
```

여러 기기를 같은 사설망에서 사용할 때는 포털과 테스트 IdP가 사용할 서로 다른 DNS 이름을 서버의 사설 IP에 매핑한다. 두 이름이 인증서의 SAN에 있어야 하며 PC와 휴대폰에서 그 CA를 신뢰해야 한다. 다음은 전용 시연 환경 예시다. DNS와 인증서 값은 실제 소유 환경 값으로 바꾼다.

```powershell
$env:AX_PORTAL_HOST = 'workspace.corp.example'
$env:AX_IDP_HOST = 'login.corp.example'
$env:AX_PRIVATE_IP = '192.168.1.20'
$env:AX_SITE_CERT = 'C:\certs\workspace-chain.pem'
$env:AX_SITE_KEY = 'C:\certs\workspace-key.pem'
$env:AX_SITE_CA = 'C:\certs\workspace-root.pem'
# 저장소에 공개된 local 비밀값 대신 쓴다. 값은 저장소와 문서에 남기지 않는다.
$env:AX_AUTH_SECRET = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48))
$env:AX_FIXTURE_PASSWORD = Read-Host '시연 계정 비밀번호(8자 이상)'
pnpm start
$env:AX_PORTAL_URL = "https://$env:AX_PORTAL_HOST/"
pnpm desktop:build
```

`pnpm start`가 [사설 HTTPS 구성](deploy/compose/private-https.yaml)을 선택한다. `AX_AUTH_SECRET`, `AX_FIXTURE_PASSWORD`가 없으면 compose가 시작을 거부한다. 시연 계정 비밀번호는 빈 DB에 시드할 때만 반영되므로, 이미 시드한 사설 DB는 비밀번호를 바꾸려면 DB를 새로 만든다. 세션 서명 비밀값을 바꾸면 기존 로그인 세션은 끊긴다. 기본 프로젝트 이름은 `ax-private-workspace`이며 DB/파일을 로컬 3190 프로젝트와 분리한다. 외부 공개 또는 운영 배포는 실제 IdP, 직원 계정 정책과 서명 인증서가 필요하다. PWA는 공개 오프라인 안내만 저장한다. 승인, 조회, 메시지 발송은 서버에 연결됐을 때 수행한다.

## 개발 완료 확인

```powershell
pnpm check
pnpm test
pnpm test:platforms
```

전용 Compose 프로젝트에서 PostgreSQL 통합/브라우저 회귀 후 Windows 실창과 모바일/PWA 검사를 실행한다. Windows와 PWA 검사에는 Chrome이 필요하다. 웹만 실행할 때는 `pnpm test:platforms -Stage Web`, 기기 검사만 할 때는 `pnpm test:platforms -Stage Devices`를 사용한다. 기기 검사의 기본 포트는 3194와 8194이며 환경변수 `AX_TEST_PORT`와 `AX_TEST_IDP_PORT`로 바꿀 수 있다. 테스트 프로젝트는 종료할 때 컨테이너/네트워크/볼륨을 정리하고 사용하지 않는 전용 이미지 태그를 제거한다.

[현재 구조](ARCHITECTURE.md), [기술 스택](TECH_STACK.md), [웹 우선 작업 순서](MIGRATION_PLAN.md), [검증 기록](docs/PROGRESS.md)

## 첫 확인 순서

모든 비밀번호 테스트 계정의 로컬 비밀번호는 compose.yaml의 `LOCAL_FIXTURE_PASSWORD` 값이다. 다른 역할은 별도 브라우저 프로필이나 로그아웃 후 로그인해 확인한다.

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
| 교육과 구매 | [결재 서비스](crates/approval/src/approvals), [구매 서비스](crates/purchasing/src/service.rs) |
| 메일 계약과 연결 | [계약](packages/contracts/mail.ts), [서버 계정 설정](crates/groupware/src/mail/account.rs), [발송](crates/groupware/src/mail/smtp.rs), [수신](crates/groupware/src/mail/imap.rs), [화면](apps/web/app/mail/page.tsx) |
| 검증 재현 | [그룹웨어 브라우저 테스트](tests/e2e/groupware-mail.spec.ts), [메일 API 시험](tests/api/mail.test.ts), [전체 검사 명령](README.md#테스트와-검증), [실행 결과](docs/PROGRESS.md#2026-11-28-그룹웨어-메인-hr과-erp-진입-smtpimap-메일) |

## 1차 인계 당시 검증 결과

`05fea20` 기준 정적 검사와 Docker runtime 빌드 통과. 단위 41개, PostgreSQL 통합 51개, 최종 이미지의 브라우저 테스트 75개가 통과했다. 별도 TLS 메일 서버로 계정 설정 파일을 적용해 양방향 송수신도 확인했다. 인터넷 실계정, v0.3 성능 벤치, 사내 운영 환경은 후속 범위다.

## 다음 작업의 기준

새 기능은 [웹 우선 개발 순서](MIGRATION_PLAN.md)를 따른다. 서버 이관은 기존 권한과 업무 규칙의 동등성을 먼저 검증한다.

## HR, ERP 전용 가상 계정

기본 데이터가 있는 DB에는 seed 컨테이너에서 `seed --business`를 실행해 ERP 전용 가상 계정과 원화 계정과목을 추가한다([명령](README.md#기존-db-갱신)). 기존 직원 계정/비밀번호는 이 명령으로 갱신하지 않는다. 새 DB에서는 `pnpm start`가 함께 만든다. 전용 계정은 환경의 LOCAL_FIXTURE_PASSWORD로 로그인한다.

| 계정 | 업무 |
| --- | --- |
| hr-admin | HR 기준, 조직, 급여, 휴가, 복리후생, 교육, 평가, 채용과 퇴직 |
| finance-manager, finance-closer | 회계/고정자산. 회계 월 검토자와 확정자를 분리한다. |
| production-manager | 재고, 생산/MES, 품질, 외주가공, 설비보전 |
| production-operator | 작업 현장 단말 |
| sales-manager | CRM, 견적/수주/납품/청구, 프로젝트 원가 |
| purchase-user | 본인 휴가/급여/복리후생/교육/평가 등 직원 셀프서비스 |

3190 로컬 포털의 가상 계정 `admin`에는 전체 업무를 확인하도록 `PLATFORM_ADMIN`을 부여했다. 위 전용 계정은 역할별 검증에 사용한다.
