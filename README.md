# AX Starter

웹, Windows, 모바일 PWA에서 인사, 구매, 결재, 메일과 직원 채팅을 사용하는 업무 플랫폼이다. 내부 업무 화면은 React + TypeScript + Vite/CSS로 개발하고 Windows에서 Tauri 2로 실행한다.

| 사용 환경 | 시작점 |
| --- | --- |
| 웹 | [그룹웨어 로그인](http://localhost:3190/login) |
| Windows | [현재 PC용 설치 파일](output/web-first/release/AX-Workspace-Setup.exe), [실행 파일](output/web-first/release/AX-Workspace.exe) |
| 모바일 | 같은 포털의 사설 HTTPS 주소에서 브라우저의 앱 설치 또는 홈 화면에 추가 사용 |

채팅 메뉴에서 대화방을 만들고 이름/사번으로 동료를 초대한다. 초대 범위, 멘션, 읽음과 방별 알림 설정은 세 환경이 공유한다. Windows는 알림으로 기존 창을 열고 모바일은 연결이 끊기면 다시 연결할 수 있는 안내를 표시한다. [실행 및 테스트](HANDOFF.md), [기술 구조](ARCHITECTURE.md), [개발 순서](MIGRATION_PLAN.md)

## 업무 메뉴와 작성 중 이동

PC에서는 ISU 심볼 아래에서 권한별 업무 이름을 찾는다. 화면 너비가 1080px 이하이면 ‘업무 메뉴’를 열어 같은 목적지로 이동한다. 내 신청함에서 교육을 상신하면 ‘상신한 건’의 접수 상세로 이동하며, 같은 메뉴에서 바로 메일을 열 수 있다.

HR의 ‘내 인사정보’는 계정에 연결된 사번, 이름, 재직 상태, 소속과 조직 책임자를 표시한다. 관리자용 HR 바로가기로 계정 연결과 조직 책임자 지정을 열 수 있다. 수정 중 다른 업무를 선택하면 현재 입력을 유지하거나 버릴 수 있다. ‘저장 후 이동’이 있는 업무는 저장이 끝난 뒤 이동한다.

## 한국어/English와 ERP 입고

로그인 화면의 ‘언어’ 또는 업무 메뉴의 ‘화면 설정’에서 한국어와 English를 선택한다. 기본값은 한국어다. 언어는 브라우저에 1년간 저장하고, 문서의 입력값과 메일 본문, 사원 이름은 원문으로 표시한다. 언어 변경은 업무 권한과 회계 통화에 영향을 주지 않는다.

로그인용 WOFF2는 기존 Pretendard의 글리프 일부를 사용한다. 로그인 문구가 바뀌면 fontTools와 Brotli가 있는 환경에서 `python tools/fonts/build_login_subset.py`로 재생성한다. 공개 심볼과 글꼴은 브라우저에 1시간 저장하고, 권한별 업무 조회는 서버에서 매번 확인한다.

구매 담당 테스트 계정 `purchase-buyer`로 ‘ERP 시스템 > 발주 대기’를 연다. 승인된 구매요청에 공급사별 초안을 만들고 ‘발주 확정’을 누른다. 품목, 입고 위치와 수량을 지정하고 ‘입고 등록’을 누르면 누적 입고와 잔량이 갱신된다. ‘입고 장부’에서 조직 범위 내의 입고 시각, 위치, 발주번호를 확인한다. 기존 DB에는 먼저 `pnpm migrate`에 해당하는 Compose migrate 작업을 실행한다. [계열사 26개와 ERPNext 모듈 적용 범위](docs/ISU_ERP_SCOPE.md)

## SAP 회계 전표 파일 시연

Python 3.10 이상에서 저장소 루트를 기준으로 실행한다. 원화 일반전표 JSON의 양수는 차변, 음수는 대변이다. 회사 코드, 원전표 참조번호, 계정 코드와 금액은 가상 데이터다. 아래 명령은 SAP 비동기 전표 인터페이스의 시뮬레이션 표시(`TestDataIndicator=true`)가 담긴 SOAP XML을 새 파일로 만들고 로컬 SQLite 수신함에 접수한다. [SAP Journal Entry - Post (Asynchronous)](https://help.sap.com/docs/SAP_S4HANA_ON-PREMISE/3cb1182b4a184bdd93f8d62e3f1f0741/22a267e571e948499fda007a65b27c64.html)

```powershell
New-Item -ItemType Directory -Force output/sap | Out-Null
python tools/sap/journal.py export tests/fixtures/sap-journal.json output/sap/journal.xml
python tools/sap/journal.py receive output/sap/journal.xml output/sap/receipts.db
python tools/sap/journal.py receive output/sap/journal.xml output/sap/receipts.db
python -B -m unittest discover -s tools/sap
```

첫 수신은 ‘접수’, 같은 파일의 재수신은 ‘기접수’로 표시한다. 차대 불일치, 지원하지 않는 통화, 같은 회사/참조번호에 다른 내용이 들어오면 오류로 종료한다. 기존 XML 파일은 덮어쓰기 전에 새 출력 이름을 지정한다. 사내 SAP 샌드박스 전기는 회사별 계정/권한 매핑과 통신 약정 확인이 필요하다. 급여 마감에서 원전표를 만드는 작업은 v0.3의 P4 범위다.

## 처음 실행

Docker Desktop의 Linux 엔진, Node 24와 pnpm 10을 준비한다. 저장소 루트에서 실행한다.

```powershell
pnpm install --frozen-lockfile
pnpm start
```

브라우저에서 [로컬 로그인](http://localhost:3190/login)을 연다. 아이디 `hr-admin` 또는 `org-manager`와 compose의 `LOCAL_FIXTURE_PASSWORD` 값(로컬 기본 `local-fixture-pass-2026`)으로 로그인한다. 'SSO로 로그인'은 로컬 OIDC fixture를 열며, subject에 같은 아이디를 입력한다. 비밀번호 로그인과 OIDC 로그인은 서로 다른 인증 경로이고 별도 업무 계정으로 감사에 기록된다. `inactive-user`와 등록되지 않은 subject는 인증 경로와 무관하게 업무 접근이 거부된다. 초기 데이터는 A/B 조직 각 12명이다. 첨부의 다운로드 가능 상태를 시험하려면 [고정 가상 PNG](tests/fixtures/local-allowed.png)를 올린다. 일반 업로드는 검사기가 없으므로 격리된다.

사원관리에서는 사번이나 이름으로 조회하고 결과 행을 눌러 상세를 연다. 한 명을 선택한 상태에서 수정 버튼으로 이름, 직책, 입사일 등을 바꿀 수 있다. 모바일은 상세 보기로 이동하고 목록으로 버튼으로 같은 검색 결과에 돌아온다.

사원관리의 일괄편집은 최대 100행이다. 셀을 드래그해 범위를 선택하고 Ctrl+C, Ctrl+V로 복사와 붙여넣기를 사용한다. 선택 끝의 점을 드래그하면 날짜와 금액 문자열 등을 채운다. 실행 취소와 다시 실행은 저장 전 초안에만 적용된다. 조회형에서는 현재 불러온 행을 복사할 수 있지만 붙여넣기는 할 수 없다.

‘인사/조직’ 메뉴에서 로그인 계정에 연결된 사원, 현재 소속, 조직 책임자를 확인한다. 새 테스트 DB는 `hr-admin`을 E001, `org-manager`를 E002에 연결하고 가상조직A의 책임자를 E002로 지정한다. `hr-admin`의 ‘계정 연결’ 또는 ‘조직 책임자’ 탭에서 같은 조직의 재직 사원을 지정하거나 기존 지정을 해제할 수 있다. 대상 계정은 아이디와 로그인 방식을 함께 확인한다. 기존 DB를 업데이트할 때는 마이그레이션을 먼저 실행한다. 재시드는 기존 연결과 공석을 보존하므로 이전 미연결 계정은 관리 화면에서 지정한다.

기존 DB에 내 신청함을 추가할 때도 위의 `migrate`, `seed`를 차례로 실행해 가상 교육 과정 24개를 준비한다. ‘내 신청함’에서 ‘새 신청’을 열고 교육 과정과 사유를 입력해 임시저장한다. 브라우저를 닫은 뒤 같은 계정과 로그인 방식으로 다시 로그인하면 저장한 초안에서 ‘이어서 작성’할 수 있다. 디자인 시스템의 교육 신청서는 가상 입력을 시험하는 예시다.

교육 신청 결재는 저장소의 최신 마이그레이션과 `seed`를 실행한 뒤 확인한다. 각 역할을 다른 브라우저 프로필로 로그인한다.

| 테스트 계정 | 역할과 확인 방법 |
| --- | --- |
| `hr-admin` | ‘내 신청함’에서 과정과 사유를 입력하고 ‘검토하기’, ‘상신하기’를 누른다. ‘상신한 건’에서 접수번호와 진행 단계를 확인한다. |
| `org-manager` | ‘내 결재함’의 ‘처리할 건’에서 같은 접수번호를 열어 조직 책임자로 승인한다. |
| `education-reviewer` | 1차 승인 뒤 ‘내 결재함’에서 최종 승인한다. 이 계정에는 결재 기능만 있다. |

반려 시 사유를 입력한다. 신청자는 대기 중인 건을 회수하거나 반려/회수한 건의 내용을 새 초안으로 복사할 수 있다. 구매요청도 같은 결재함과 결정 API를 사용한다.

### 구매요청과 분할 발주 확인

`0007_purchasing` 이관 후 local/test 환경의 `seed`를 실행한다. 기존 교육 담당자 설정은 교육 정책 v1로 이관되고 이미 상신한 문서는 저장된 결재선을 유지한다. 기존 설치의 교육 담당자가 비어 있으면 ‘결재선 관리’에서 교육 정책을 먼저 적용한다.

| 테스트 계정 | 확인할 흐름 |
| --- | --- |
| `hr-admin` | ‘결재선 관리’에서 교육/구매를 선택하고 실제 계정의 결재선을 미리 본다. 새 버전은 이후 상신부터 적용된다. |
| `purchase-user` | ‘구매요청’에서 노트북 10대와 도킹스테이션 4개를 입력한 뒤 검토하고 상신한다. |
| `org-manager`, `purchase-manager` | 각자 ‘내 결재함’에서 조직 책임자, 구매 책임자 순서로 승인한다. |
| `purchase-buyer` | ‘발주 대기’에서 승인 건을 열고 공급사 A에 6대/4개, B에 나머지 4대를 배정한다. 생성된 PO 번호와 원요청 행을 확인한다. |

생성물은 읽기 전용 내부 발주 초안이다. 공급사 전송, 입고, 회계 처리는 후속 업무다.

로그인하면 ‘내 업무’ 홈에서 최근 초안을 이어 쓰거나 새 교육 신청을 시작할 수 있다. 홈 제목 옆에서 ‘포털’을 선택하면 권한별 업무 바로가기가 열린다. 같은 업무 계정으로 다시 로그인하면 마지막에 고른 모드가 열린다. 기존 DB에는 `0005_home_mode` 이관을 적용한다.

### 그룹웨어와 메일

그룹웨어 홈의 ‘HR 시스템’에서 사원관리, 인사/조직, 교육 신청을 연다. ‘ERP 시스템’에서는 권한에 따라 구매요청이나 발주 대기를 연다. 공통 결재는 ‘내 결재함’에서 처리한다. ‘메일’에서 받은편지함, 보낸편지함, 메일 쓰기와 답장을 사용한다.

`0008_groupware_mail` 이관 후 Web을 올리면 local 프로필의 격리 메일 서버도 시작한다. 비밀번호 계정 `hr-admin`의 주소는 `hr-admin@ax.example.test`, `org-manager`는 `org-manager@ax.example.test`다. SSO 계정은 주소 앞에 `sso-`가 붙는다. 계정을 달리해 로그인하고 첫 계정에서 보낸 메일에 두 번째 계정으로 답장할 수 있다. `partner@partner.example.test`는 그룹웨어 외부 역할의 시험 사서함이다. 로컬 서버는 메일을 메모리에 보관하며 인터넷으로 전달하지 않는다. 그룹웨어에서 발송한 기록은 PostgreSQL에 남는다.

#### 외부 메일 서비스 연결

실제 송수신에는 테스트용 이메일 주소 한 개와 해당 제공자의 SMTP 제출 및 IMAP 접속 정보가 필요하다. 아래 예시에서 서버명, 주소, 인증값과 업무 계정 UUID를 교체한다. 업무 계정 UUID는 해당 계정으로 로그인한 뒤 `/api/me`의 `actorId`에서 확인한다. 비밀 JSON 파일은 체크아웃 밖에 저장한다.

```json
{
  "smtp": { "host": "smtp.example.org", "port": 587, "secure": false },
  "imap": { "host": "imap.example.org", "port": 993, "secure": true },
  "accounts": {
    "dddddddd-dddd-4ddd-8ddd-dddddddddddd": {
      "address": "employee@example.org",
      "user": "employee@example.org",
      "pass": "REPLACE_WITH_TEST_MAILBOX_APP_PASSWORD"
    }
  }
}
```

Compose override의 `web`에 다음 설정을 추가한다. 로컬 환경변수 `AX_MAIL_SECRET_PATH`는 위 파일의 절대 경로다. `docker compose -f compose.yaml -f <override 경로> --profile local up -d web`으로 적용한다. 파일을 읽을 수 없거나 계정 매핑이 빠지면 메일 화면에 설정 오류가 표시된다.

```yaml
services:
  web:
    environment:
      AX_MAIL_CONFIG_FILE: /run/secrets/ax-mail.json
      AX_MAIL_FIXTURE: "0"
    volumes:
      - type: bind
        source: ${AX_MAIL_SECRET_PATH:?set a local mail secret path}
        target: /run/secrets/ax-mail.json
        read_only: true
```

`secure: true`는 연결 시점부터 TLS를 사용하고, 실서버의 `secure: false`는 STARTTLS 업그레이드가 성공해야 인증한다. 자격 증명은 서버에서만 읽는다. 연결할 서비스가 사용자 이름과 비밀번호 또는 앱 비밀번호를 통한 SMTP/IMAP 인증을 지원해야 한다. 받은 메일은 텍스트로 열리며, 보낸편지함은 이 그룹웨어가 발송한 건과 서버 접수 상태를 표시한다. ‘접수 여부 확인 필요’가 보이면 발송 서버 기록을 확인한 뒤 재발송 여부를 결정한다.

서비스 상태와 로그:

```powershell
docker compose --profile local ps
docker compose --profile local logs --tail 100 web worker oidc db
```

마이그레이션과 시드는 다시 실행해도 기존 사원을 중복 생성하지 않는다. 로컬 DB나 파일 volume을 기본 명령에서 삭제하지 않는다. 종료할 때는 `docker compose --profile local stop`을 사용한다.

## 검사

```powershell
pnpm check
pnpm test
pnpm test:platforms
```

같은 기능을 웹에서 먼저 완성한 뒤 Windows와 모바일에서 검증한다. [플랫폼 검사 및 사설 HTTPS 설정](HANDOFF.md), [실행 결과](docs/PROGRESS.md)

## 범위

Web와 Worker는 같은 Node 24 runtime 이미지를 다른 명령으로 실행한다. ISU 로그인 장면과 로컬 인증 흐름은 로컬 테스트용이다. 운영 IdP/NAS/S3/악성코드 검사기, 실제 AI API, 판매용 구성은 연결하지 않았다. 상태별 파일 다운로드와 출력물 다운로드는 현재 업무 권한을 다시 확인한다. 실제 운영과 판매 전 조건은 [제품 기준](PRODUCT.md), [의존성 기록](docs/DEPENDENCIES.md), [복구 절차](docs/RECOVERY.md)에 남겼다.
