# 공통 결재선 관리와 구매요청 구현 계획

[업무 예시와 인수 기준](../specs/2026-11-23-purchase-request-to-order.md)을 기준으로 한다. 첫 작업은 기존 교육 결재가 새 정책 저장소에서도 같은 사람에게 같은 순서로 도착하는지 증명하는 것이다. 단계별로 격리 PostgreSQL의 서비스 테스트를 통과시킨 뒤 화면을 연결한다.

| 순서 | 구현 단위와 대상 | 완료 조건 |
| --- | --- | --- |
| 1 | **정책 저장소와 교육 이관.** [DB 스키마](../../../packages/server/db/schema.ts), 마이그레이션, [시드](../../../scripts/seed.ts)에 정책 헤더/버전/단계 및 접수의 선택적 정책 버전 FK를 추가한다. [교육 상신](../../../packages/server/education-requests/approval.ts)의 직접 결재자 조합을 공통 해석기 호출로 교체한다. 상신과 정책 적용은 같은 정책 헤더를 기준으로 읽기/쓰기 순서를 보장한다. | 0006 DB에 기존 대기/완료 접수와 담당 설정을 넣고 업그레이드한다. 과거 건을 열고 처리할 수 있으며 새 교육 신청은 이관한 두 단계를 저장한다. 설정 누락, 자기 결재, 재전송과 기존 교육 테스트 포함. AC02, AC03. |
| 2 | **결재선 관리.** `packages/contracts/approval-policies.ts`, `packages/server/approvals/policies.ts`, `/api/approval-policies`, `/approval-policies` 제안. 한 번의 편집에서 업무 유형, 단계 순서, 선정 기준과 지정 사원을 관리한다. Service에서 현재 권한을 재검사하고 게시된 버전은 불변으로 유지한다. | 관리자 직접 변경, 무권한 거부, 충돌, 미리보기와 실제 상신의 일치, 기존 접수 불변을 확인한다. AC01, AC03. |
| 3 | **구매 초안과 상신.** `packages/contracts/purchase-requests.ts`, `packages/server/purchasing/`, `/api/purchase-requests`와 ‘내 신청함’의 구매 작성 화면을 추가한다. 활성 품목 검색, 행 추가/삭제, 수량 검증, 본인 초안 재열기와 검토를 연결한다. 최종 상신은 정책 해석, 공통 `createApproval`, 구매 본문/행 스냅샷, 감사/멱등 결과를 같은 트랜잭션에 둔다. | 2개 품목의 재저장, 오래된 버전 충돌, 유효하지 않은 수량/품목, 결재선 공석, 응답 유실을 검사한다. 좁은 화면에서 키보드로 품목과 수량 오류를 수정한다. AC03, AC04, AC09. |
| 4 | **같은 결재함에서 구매 처리.** [소유자 권한과 전이](../../../packages/server/approvals/service.ts), [상세 조합](../../../packages/server/approvals/detail.ts), [결재함](../../../apps/web/app/approvals/page.tsx)에 `purchase`를 추가한다. 상세 응답은 `kind`로 좁히고 교육/구매 각각의 본문과 복사 경로를 사용한다. 현재 클라이언트의 교육 전용 ‘상신한 건’ 권한도 업무 유형별로 확장한다. | 같은 URL과 기존 decision/withdraw API로 조직 책임자 승인, 구매 책임자 최종 승인, 단계별 반려, 회수를 처리한다. 교육만 허용된 사용자에게 구매 본문이 노출되지 않는지도 확인한다. AC05, AC08. |
| 5 | **발주 대기와 공급사별 분할 전환.** 구매 서비스에 담당 범위 조회, 공급사 검증, 잠금 후 잔량 계산, 헤더/행 저장, PO 상세를 추가한다. 기존 [결재 명령](../../../packages/server/approvals/service.ts)의 반환 타입은 `ApprovalResult`다. 멱등 저장 패턴은 재사용하고 PO를 결재 DTO로 변환하지 않는다. | 두 공급사/두 품목 사례, 두 담당자 경합, 동일 키 재전송, 초과 수량, 중간 실패 롤백을 실제 PostgreSQL에서 대조한다. 320px 확인 화면에서 부분 수량을 입력하고 결과를 다시 연다. AC06~AC09. |
| 6 | **계정별 브라우저 회귀.** `tests/integration/`, `tests/e2e/`에 구매와 정책 사례를 추가한다. 신청자, 조직 책임자, 구매 책임자, 구매 담당자는 서로 다른 로그인 세션을 쓴다. 권한 관리 검사는 별도 관리자 세션에서 실행한다. | 예시의 두 PO 번호, 원요청 행, 잔량 0, 실제 처리자, 성공 감사 수를 DB와 화면에서 대조한다. 기존 [교육 E2E](../../../tests/e2e/education-approvals.spec.ts), `pnpm check`, `pnpm test`, 격리 통합/E2E, `pnpm build` 결과를 [진행 기록](../../PROGRESS.md)에 남긴다. AC01~AC09. |

[정책 구현](../../../packages/server/approvals/policies.ts), [구매 서비스](../../../packages/server/purchasing/service.ts), [실제 DB 검사](../../../tests/integration/purchasing.test.ts), [브라우저 검사](../../../tests/e2e/purchasing.spec.ts)에서 계획에 대응하는 동작을 확인할 수 있다.

**첫 통합 테스트**는 관리자가 구매 책임자를 A에서 B로 바꾼 경우다. 변경 전에 상신한 요청의 2차 담당자는 A이고, 변경 후 새로 상신한 요청은 B에게 간다. 설정 변경 전 검토 화면을 열어 둔 세 번째 요청은 재검토를 요구한다. 이 테스트로 공통 관리 화면이 실제 업무 규칙을 바꾸는지, 이미 접수한 문서가 보호되는지를 함께 확인할 수 있다.
