# 기본 주간근무 검증 화면

3190 로컬 포털의 가상 직원 E007(purchase-user)과 조직 관리자 E002(org-manager)가 사용한 화면이다. 각 환경에 지난 달의 타각을 테스트 자료로 준비하고, 근무표 배정, 정정 신청, 승인과 월 마감은 실제 화면과 API를 통해 수행했다.

| 단계 | 웹 / Chrome, 1440x900 | Windows 앱 / Tauri, 1152x736 | 설치형 PWA / 390x844 |
| --- | --- | --- | --- |
| 관리자 근무표 배정 | [7월 배정](web-schedule.png) | [9월 배정](windows-schedule.png) | [10월 배정](pwa-schedule.png) |
| 퇴근 누락과 예정/실제 대조 | [웹](web-missing.png) | [Windows](windows-missing.png) | [PWA](pwa-missing.png) |
| 직원 정정 신청 | [웹](web-request.png) | [Windows](windows-request.png) | [PWA](pwa-request.png) |
| 관리자 승인 대기 | [웹](web-review.png) | [Windows](windows-review.png) | [PWA](pwa-review.png) |
| 승인 후 주간 집계 | [웹](web-week.png) | [Windows](windows-week.png) | [PWA](pwa-week.png) |
| 직원별 월 마감 완료 | [웹](web-closed.png) | [Windows](windows-closed.png) | [PWA](pwa-closed.png) |

월별로 한 주씩 월~금 09:00~18:00, 휴게 12:00~13:00을 배정했다. 월요일은 실제 출퇴근이 각각 10분 늦어도 총 근무는 480분이었다. 금요일에는 09:00 출근, 12:00 휴게, 13:00 복귀까지의 원본만 있었다. 퇴근 시각이 빠진 상태에서 주간 예정 2,400분, 종료 확인 구간 2,100분, 미확정 1일이었고 마감은 불가능했다. 18:00 퇴근 보충 승인 후 실제도 2,400분, 미확정 0일이 됐다. 마감본 재조회와 마감월 쓰기 거절(409)을 검증했다.

PWA는 Windows Chrome에 설치해 독립 앱 창으로 실행한 뒤 390x844 터치 화면을 에뮬레이션했다. 실제 휴대폰 하드웨어 검사는 포함하지 않았다.
