# ISU 그룹웨어 Windows 앱

[ISU Workspace 실행 파일](../../output/native-workspace/ISU-Workspace.exe)을 열고 앱의 **아이디**와 **비밀번호** 칸에 그룹웨어 계정을 입력한다. **로그인**을 누르거나 비밀번호 칸에서 Enter를 누르면 현재 PC의 그룹웨어 서버 `http://localhost:3188`에 접속한다. 서버를 다시 켤 때는 [로컬 그룹웨어 실행 순서](../../HANDOFF.md)를 따른다.

| 사용하려는 업무                                                | 로컬 테스트 계정 | 앱에서 여는 위치                  |
| -------------------------------------------------------------- | ---------------- | --------------------------------- |
| 결재 목록과 원문 확인, 승인/반려                               | `org-manager`    | 홈의 내 결재함에서 문서 제목 선택 |
| 사원 일괄 편집, 첨부, Excel/PDF, 조직, 교육, 결재선 관리, 감사 | `hr-admin`       | HR 또는 관리                      |
| 구매 신청과 상신                                               | `purchase-user`  | ERP에서 구매요청                  |
| 분할 발주와 입고 등록                                          | `purchase-buyer` | ERP에서 발주 대기 또는 입고 장부  |

시연 계정의 로컬 기본 비밀번호는 `local-fixture-pass-2026`이다. **SSO로 로그인**을 누르면 기본 브라우저가 열린다. 로컬 SSO에서 업무 계정으로 로그인한 뒤 앱에 표시된 기기 코드를 입력한다. 브라우저에서 계정과 코드를 확인하고 승인하면 앱이 홈을 연다. 세션은 현재 Windows 사용자의 자격 증명 관리자에 저장한다.

메일 권한이 있으면 받은편지함, 보낸편지함, 새 메일과 답장을 사용할 수 있다. 메뉴 이동 시 작성 중인 입력은 현재 앱 창에서 유지된다. 설정에서 한국어/English, 라이트/다크, ISU/코발트, 표 밀도를 선택할 수 있다. 가상 계정과 사내 메일을 모사하는 로컬 서버를 사용한다.

결재 원문을 읽는 중에 **새로고침**을 누르면 같은 문서와 작성 중인 반려 사유가 유지된다. **목록으로**를 누르면 결재함으로 돌아간다. 메일 작성 중에는 폼을 스크롤해도 **보내기**와 **작성 취소**가 창 하단에 남는다. 입력을 버릴지 묻는 창에서 **Esc**를 누르면 편집을 계속할 수 있다.

### 직원 그룹채팅

왼쪽 **채팅 > 대화방 > 새 대화방**에서 이름을 정하고 동료를 한 명 이상 선택한다. 이름이나 사번의 일부, 또는 정확한 업무 이메일로 찾을 수 있다. 같은 이름은 사번과 조직으로 구분한다. 로컬 예시로 조직 책임자 계정에서 `E001`과 `employee7@example.invalid`를 각각 검색할 수 있다.

기존 방에서는 **직원 초대**를 눌러 사람을 선택한 뒤 해당 초대의 공개 범위를 고른다. **초대 이후만**은 초대가 처리된 뒤의 메시지부터, **이전 대화도 공유**는 현재 보관 중인 이력 전체를 공개한다. 기존 참여자의 범위는 유지된다. 대화방과 메시지는 서버에 저장되고, 새 메시지는 방을 열어 두면 자동으로 표시된다. 긴 이력은 이전 메시지로 이동해 읽는다.

채팅 권한이 있는 계정으로 로그인하면 같은 서버의 `/api/chat/live`에 WebSocket으로 연결한다. 메시지 전송은 요청 ID가 있는 기존 HTTP API를 사용한다. 서버가 저장을 확정하면 참여자에게 새 본문을 보내고, 앱은 메시지 순번으로 중복을 걸러낸다. 연결이 복구되면 현재 페이지를 서버와 다시 맞추며 방별로 작성하던 입력을 유지한다.

왼쪽 채팅 메뉴에는 모든 방의 안 읽은 메시지 수가 표시된다. 다른 업무를 보거나 창을 최소화한 상태에서 동료가 메시지를 보내면 Windows 알림에 방 이름과 보낸 사람이 표시된다. 알림을 누르면 기존 창에서 해당 방으로 이동한다. 같은 방의 새 알림은 이전 알림을 갱신한다. 앱이 앞에 있고 해당 방의 최신 페이지가 열렸을 때 읽음으로 처리하며, 다른 기기에서 읽으면 배지도 갱신된다. Windows 방해 금지 설정에 따라 배너 표시가 달라질 수 있다.

대화방 위쪽의 **전체 알림** 메뉴에서 내 설정을 고른다. **@멘션만**은 내가 지정된 메시지에만 Windows 알림을 띄우고, **알림 끄기**는 해당 방의 알림을 끈다. 설정은 방별로 계정에 저장되며 안 읽은 수와 대화 이력은 계속 갱신된다.

작성 중 `@`를 입력하고 참여자의 이름이나 사번을 검색한다. 후보에서 이름과 사번을 확인하고 Enter 또는 클릭으로 선택한다. 예를 들어 `@김가람[E002]`로 전송하면 그 사원에게 멘션이 전달된다.

기본 보관 기간은 무기한이다. HR 관리자는 **채팅 > 채팅 보관 설정**에서 전체 대화방에 적용할 30일 보관으로 변경할 수 있다. 발송 후 30일이 지난 본문은 조회에서 제외되고 Worker가 삭제한다. 정책을 무기한으로 되돌려도 이미 만료된 메시지는 다시 보이지 않는다.

### 통합 앱 빌드

Windows x64에서 통합 앱만 빌드하려면 아래 명령을 실행한다. 필요한 도구는 아래 빌드 항목에 있다.

```powershell
cargo build --release --locked --bin isu-workspace --manifest-path apps/approval-desktop/Cargo.toml
```

## 결재 조회 전용 앱

Rust와 GPUI로 만든 Windows x64 읽기 전용 클라이언트다. 로컬 AX 시연 서버 `http://localhost:3188`의 비밀번호 로그인을 사용한다. ‘처리할 건’ 목록, 페이지 이동, 교육/구매 상세와 결재 이력을 제공한다. 결재 결정은 기존 웹에서 처리한다.

### 실행

[Windows 실행 파일](../../output/gpui-inbox/ISU-Approvals.exe)을 열어 ‘로그인’을 선택한다. 시연 계정은 `org-manager`, 로컬 기본 비밀번호는 `local-fixture-pass-2026`이다. 목록에서 문서를 클릭하거나 위/아래 키로 고른 뒤 Enter를 누른다. Esc 또는 ‘목록으로’가 목록을 열고 F5는 서버에서 다시 읽는다. 시연 서버 실행 방법은 [그룹웨어 인계서](../../HANDOFF.md)에 있다.

앱은 기존 API에 직접 접속하며 문서 상세를 열 때마다 서버가 현재 계정과 문서 권한을 다시 확인한다. 세션은 현재 Windows 사용자의 자격 증명 관리자에 저장한다. 로그아웃하면 서버 세션을 종료하고 이 앱의 저장 항목을 지운다. 이 버전은 로컬 루프백 데모 전용이다.

## 빌드 및 검사

Windows x64 MSVC용 Rust, Visual C++ 빌드 도구와 Windows SDK의 x64 라이브러리 및 HLSL 컴파일러 `fxc.exe`가 필요하다. 저장소 루트에서 실행한다. GPUI가 컴파일러 위치를 찾지 못하면 `GPUI_FXC_PATH`를 해당 SDK의 x64 fxc.exe 경로로 지정한다.

```powershell
cargo build --release --locked --manifest-path apps/approval-desktop/Cargo.toml
cargo test --release --locked --manifest-path apps/approval-desktop/Cargo.toml
```

로컬 그룹웨어를 켠 상태에서 대기 문서가 있는 `org-manager`와 구매 담당 `purchase-buyer` 계정으로 결재 조회 API를 검사할 수 있다. `LOCAL_FIXTURE_PASSWORD` 환경 변수에 로컬 테스트 비밀번호를 설정하고 위 테스트 명령에 `--lib -- --include-ignored`를 붙인다. 통합 앱의 쓰기 테스트는 격리된 테스트 서버에서만 실행한다. [GPUI](https://www.gpui.rs/), [결재 API](../web/app/api/approvals/route.ts)

## 성능 비교 재현

Windows 11 데스크톱에서 Chrome, 저장소의 Playwright, Python 및 `requests psutil pillow numpy windows-capture`를 사용한다. 측정 중에는 창을 옮기거나 화면 배율을 바꾸지 않는다. 전용 임시 Chrome 프로필을 만들고 Windows 자격 증명 관리자에서도 benchmark 전용 항목을 사용한다. 테스트가 끝나면 이 항목을 삭제하고 테스트 세션을 종료한다.

1. `LOCAL_FIXTURE_PASSWORD`를 설정하고 `python apps/approval-desktop/bench/fixture.py`를 실행한다. 조직 책임자의 대기 문서가 비었을 때만 가상 교육 신청 한 건을 원래 API로 작성하고 상신한다. 검증 및 사용자 시연을 위해 이 문서를 대기 상태로 남긴다.
2. 릴리스 실행 파일을 `output/gpui-inbox/ISU-Approvals.exe`에 둔다. `python apps/approval-desktop/bench/compare.py capture-list`로 두 프로그램의 목록 화면을 캡처한다.
3. `bench/regions.example.json`을 `output/gpui-inbox/regions.json`에 복사한다. 각 창의 캡처 PNG에서 첫 행의 제목/접수번호를 포함하는 사각형을 `list`, 해당 행 안의 클릭 지점을 `click`으로 지정한다. 좌표는 캡처 좌상단 기준 실제 픽셀이다. 사각형은 왼쪽, 위, 오른쪽, 아래 순서다.
4. 같은 명령을 `capture-detail`로 실행한다. 두 캡처에서 같은 문서가 열린 것을 확인하고 신청 사유 또는 요청 품목 텍스트의 사각형을 각각 `detail`로 지정한다. 화면 배율, 브라우저 버전, 글꼴 또는 문서 내용에 따라 좌표를 조정한다.
5. `python apps/approval-desktop/bench/compare.py measure --pairs 8`을 실행한다. 각 프로그램은 연습 1회 뒤 두 프로그램의 실행 순서를 번갈아 8회씩 측정한다. 프로세스 생성 직전부터 첫 행이 그려지고 자동 클릭을 거쳐 실제 본문 픽셀이 기준과 일치할 때까지 잰다. 문서가 열렸을 때와 2초 뒤에 해당 프로세스 트리의 작업 집합, Private Bytes를 기록한다.

[이 PC의 비교 결과](../../output/gpui-inbox/results.md), [회차별 원자료](../../output/gpui-inbox/measurements.json)

통합 앱과 웹을 비교할 때는 각 명령에 `--workspace`를 붙인다. 양쪽 모두 로그인된 홈에서 같은 접수 문서의 제목을 선택한다. 통합 앱의 실행 파일 위치는 `output/native-workspace/ISU-Workspace.exe`, 좌표와 측정 결과 위치는 `output/native-workspace/benchmark`다. [통합 앱 측정](../../output/native-workspace/benchmark/results.md), [업무별 검증](../../output/native-workspace/coverage.md)
