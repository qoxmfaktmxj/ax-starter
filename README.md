# AX Starter 로컬 MVP

가상 사원 데이터로 로그인, 권한별 조회, 일괄 수정, 첨부, Excel/PDF 출력, 감사를 한 화면 흐름에서 확인하는 로컬 Docker 앱이다. 로그인 화면은 ISU 얼음 블록 장면과 로컬 계정 비밀번호 로그인을 제공하며, SSO 버튼은 로컬 OIDC fixture로 연결된다. 실제 사내 계정이나 실데이터를 연결하지 않는다.

## 처음 실행

Windows Docker Desktop의 Linux 엔진을 켠다. 저장소 루트에서 다음 명령을 순서대로 실행한다.

```powershell
docker version
docker compose version
docker compose --profile local build
docker compose --profile local up -d db oidc init-files
docker compose --profile local run --rm migrate
docker compose --profile local run --rm seed
docker compose --profile local up -d web worker
```

브라우저에서 [로컬 로그인](http://host.docker.internal:3000/login)을 연다. 아이디 `hr-admin` 또는 `org-manager`와 compose의 `LOCAL_FIXTURE_PASSWORD` 값(로컬 기본 `local-fixture-pass-2026`)으로 로그인한다. 화면 장면은 WebGL을 사용할 수 없는 경우 정지 화면으로 대체된다. 'SSO로 로그인'은 로컬 OIDC fixture를 열며, subject에 같은 아이디를 입력한다. 비밀번호 로그인과 OIDC 로그인은 서로 다른 인증 경로이고 별도 업무 계정으로 감사에 기록된다. `inactive-user`와 등록되지 않은 subject는 인증 경로와 무관하게 업무 접근이 거부된다. 초기 데이터는 A/B 조직 각 12명이다. 첨부의 다운로드 가능 상태를 시험하려면 [고정 가상 PNG](tests/fixtures/local-allowed.png)를 올린다. 일반 업로드는 검사기가 없으므로 격리된다.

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

서비스 상태와 로그:

```powershell
docker compose --profile local ps
docker compose --profile local logs --tail 100 web worker oidc db
```

마이그레이션과 시드는 다시 실행해도 기존 사원을 중복 생성하지 않는다. 로컬 DB나 파일 volume을 기본 명령에서 삭제하지 않는다. 종료할 때는 `docker compose --profile local stop`을 사용한다.

## 검사

```powershell
docker compose --profile local run --rm tools pnpm check
docker compose --profile local run --rm tools pnpm test
docker compose -p isu-login-check --profile test build test-web test
docker compose -p isu-login-check --profile test up -d test-db test-oidc test-web test-worker
docker compose -p isu-login-check --profile test run --rm test pnpm test:integration
docker compose -p isu-login-check --profile test run --rm test pnpm e2e
docker compose --profile local run --rm tools pnpm build
```

`e2e`에는 로컬 비밀번호 로그인과 OIDC 인증 흐름 검사, 텍스처 로딩 중 폼 사용, WebGL 미지원 및 모션 감소 시 정지 이미지 표시 검사가 포함된다. WebGL 장면의 등장 애니메이션 검사는 브라우저가 WebGL 2를 지원하지 않으면 건너뛴다. 명령은 검사 절차이며 실행 결과를 뜻하지 않는다.

위의 `isu-login-check`는 테스트 전용 Compose 프로젝트 이름 예시다. 동시에 실행 중인 프로젝트와 겹치지 않는 이름을 정하고, 테스트 명령마다 같은 `-p` 값을 사용한다. 통합 테스트는 `ax_integration`, 브라우저 테스트는 `ax_e2e` DB와 해당 프로젝트의 별도 파일 volume을 쓴다. 통합 검사 명령은 다른 DB 이름에서 실행을 거부한다. 테스트 컨테이너에 Docker socket을 넣지 않는다.

검사를 마친 뒤에는 프로젝트 이름을 다시 확인하고, 해당 프로젝트가 이 테스트만을 위해 만들어졌는지 확인한 다음 테스트 서비스와 네트워크 및 전용 volume을 정리한다.

```powershell
docker compose -p isu-login-check --profile test ps -a
docker compose -p isu-login-check --profile test down --volumes --remove-orphans
```

`down --volumes`는 해당 Compose 프로젝트의 테스트 volume 데이터를 삭제한다. 기본 `ax-starter` 프로젝트나 `local` 프로필에는 이 정리 명령을 사용하지 않는다. 기본 프로젝트의 DB와 파일 volume은 로컬 데이터를 보관한다. `docker system prune` 같은 전역 정리 명령은 사용하지 않는다. 테스트 빌드 이미지를 따로 지울 때도 먼저 그 이미지를 사용하는 컨테이너가 없는지 확인한다. 실제 검사 결과와 남은 검증은 [진행 기록](docs/PROGRESS.md)을 확인한다.

## 범위

Web와 Worker는 같은 Node 24 runtime 이미지를 다른 명령으로 실행한다. ISU 로그인 장면과 로컬 인증 흐름은 로컬 테스트용이다. 운영 IdP/NAS/S3/악성코드 검사기, 실제 AI API, 두 번째 업무 모듈, 판매용 구성은 연결하지 않았다. 상태별 파일 다운로드와 출력물 다운로드는 현재 업무 권한을 다시 확인한다. 실제 운영과 판매 전 조건은 [제품 기준](PRODUCT.md), [의존성 기록](docs/DEPENDENCIES.md), [복구 절차](docs/RECOVERY.md)에 남겼다.
