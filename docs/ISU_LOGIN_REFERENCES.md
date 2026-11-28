# ISU 그룹웨어 로그인 참고 화면

반복해서 쓰는 사내 로그인 화면에서 살펴본 것은 심볼을 둘 자리, 폼의 읽기 순서, 비밀번호와 SSO를 구분하는 방법이다. Chrome 즐겨찾기의 공개 디자인 사이트에서 출발해 로그인 상세 설명이 있는 화면들을 비교했다. [로그인 사례 색인](https://www.saasframe.io/patterns/login)

| 살펴본 점 | 사례에서 확인한 내용 | AX Starter에 적용한 기준 |
| --- | --- | --- |
| 업무와 브랜드의 분리 | [Pivot](https://www.saasframe.io/examples/pivot-login)은 구매 서비스의 폼과 사진을 나란히 두고, [Neon](https://www.saasframe.io/examples/neon-login)은 브랜드 그래픽과 입력 영역을 두 면으로 나눈다. | 데스크톱 왼쪽은 ISU 심볼, 오른쪽은 인증에 쓴다. 작은 화면에서는 브랜드 면의 높이를 줄인다. |
| 로고 아래의 정보량 | [Prelude](https://www.saasframe.io/examples/prelude-login)와 [Privacyboard](https://www.saasframe.io/examples/privacyboard-log-in)는 제목, 인증 수단을 좁은 영역에 모은다. [Loops](https://www.saasframe.io/examples/loops-login-page)는 이메일과 비밀번호를 한 열에 둔다. | 로그인 폼의 최대 폭은 376px다. 화면에 보이는 레이블로 아이디와 비밀번호를 구분한다. |
| 인증 방식 선택 | [Lightspark](https://www.saasframe.io/examples/lightspark-login-options)는 이메일과 SSO를 독립된 버튼으로 둔다. [Supabase](https://www.saasframe.io/examples/supabase-login)는 조직 SSO와 비밀번호를 제공한다. | 기본 로그인은 채운 버튼, SSO는 테두리 버튼이다. 두 버튼을 같은 폭과 높이로 표시한다. |
| 색으로 구분하는 동작 | [Wise](https://www.saasframe.io/examples/wise-login)는 기본 로그인에 브랜드색을 쓴다. [Buffer](https://www.saasframe.io/examples/buffer-login)는 입력 폭 전체를 기본 버튼으로 사용한다. | 버튼색은 선택한 업무 테마, ISU 심볼은 공식 색을 따른다. Space와 Enter로도 동작한다. |
| 정적 배경의 표현 | [MindCloud](https://www.saasframe.io/examples/mindcloud-cirra-log-in)는 옅은 회색 바탕에서 입력 포커스를 강조한다. [Hyperline](https://www.saasframe.io/examples/hyperline-login-page)은 하단의 얇은 띠로 배경을 마무리한다. | 대각선 면에 빛이 한 번 지나가고 하단에는 그라데이션 CI 띠를 둔다. 키보드 포커스는 공통 테마의 외곽선으로 표시한다. |
| 그래픽에 쓰는 공간 | [Privy](https://www.saasframe.io/examples/privy-dashboard-login)는 넓은 면에 고객 사례를, [Surfe](https://www.saasframe.io/examples/surfe-login)는 일러스트를 배치한다. [Pitch](https://www.saasframe.io/examples/pitch-login)는 입체 배경 중앙에 폼을 둔다. | 그룹 전용 배경의 콘텐츠는 ISU 심볼 하나다. 모바일에서는 로그인 버튼이 첫 화면에 들어오는지 확인한다. |

국내 화면은 [유아이볼](https://uibowl.io/), 웹 사례는 [Recent](https://recent.design/), [Dribbble](https://dribbble.com/), [Inspora](https://www.inspora.design/), 모바일 분류는 [Mobbin](https://mobbin.com/)을 함께 살폈다. 공개 색인과 개별 설명을 기준으로 했으며, 유료 화면 전체를 열람한 것으로 집계하지 않았다.
