# 자정을 넘는 교대 실제 화면

2026-12-11 3190 로컬 포털에서 `node output/overnight/web.mjs`, `windows.mjs`, `pwa.mjs`로 E007의 월말 익일 교대를 배정, 익일 정정 신청, 승인, 월 마감, 다음 달 조회 순서로 확인했다. 세 환경 모두 22:00~익일 06:00, 휴게 익일 02:00~02:30이며 근무일 실근로 450분, 야간 450분, 시작일 120분/다음 날 330분이다.

| 환경 | 근무일 | 크기 | 화면 |
| --- | --- | --- | --- |
| 웹 Chrome | 2026-04-30 | 1440x900 | [배정](web-schedule.png), [정정 신청](web-request.png), [승인](web-review.png), [주간](web-week.png), [마감](web-closed.png), [다음 달](web-next-month.png) |
| Windows WebView2 | 2026-05-31 | 1152x736 | [배정](windows-schedule.png), [정정 신청](windows-request.png), [승인](windows-review.png), [주간](windows-week.png), [마감](windows-closed.png), [다음 달](windows-next-month.png) |
| 설치형 PWA (Windows Chrome 독립 창) | 2026-11-30 | 390x844 터치 | [배정](pwa-schedule.png), [정정 신청](pwa-request.png), [승인](pwa-review.png), [주간](pwa-week.png), [마감](pwa-closed.png), [다음 달](pwa-next-month.png) |

Windows의 5월 달력일 합계 450분은 5월 31일 교대의 120분과 웹 검증에서 5월 1일로 넘어온 330분의 합이다. PWA의 12월 합계에는 기존 12월 타각이 함께 들어간다. 모든 화면에서 문서 가로 넘침이 없음을 확인했다.
