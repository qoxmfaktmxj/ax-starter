# 근로소득 간이세액표 운영 기준

급여 담당자가 거주자의 주된 근무지 정기급여에 대해 국세 소득세를 조회한다. 상여, 일용근로, 종된 근무지, 비거주자, 별도 감면, 의제지급과 분할 지급은 별도 검토 대상이다. 지방소득세와 보험료 등은 별도 검증 근거를 확인해 수기 입력한다. 원천징수 시 별표 2를 적용하는 원칙과 조정신청 효력은 시행령 제194조를 따른다. [소득세법 시행령 제194조](https://www.law.go.kr/LSW/lsLinkCommonInfo.do?lsJoLnkSeq=1019675433) [소득세법 제136조](https://law.go.kr/lsLinkCommonInfo.do?lsJoLnkSeq=1032212913)

| 실제 지급일 | 원본 | SHA-256 |
| --- | --- | --- |
| 2024-03-01부터 2026-02-28까지 | [홈택스 2024년 XLSX](https://teht.hometax.go.kr/doc/sf/a/a/%EA%B7%BC%EB%A1%9C%EC%86%8C%EB%93%9D%20%EA%B0%84%EC%9D%B4%EC%84%B8%EC%95%A1%ED%91%9C_2024.03.01.xlsx) | `ccb2607de97e64c4828396dec53fb90acf8dd9ed9cf6770d598aa9b83219ca53` |
| 2026-03-01 이후 | [홈택스 2026년 XLSX](https://teht.hometax.go.kr/doc/sf/a/a/%EA%B7%BC%EB%A1%9C%EC%86%8C%EB%93%9D%20%EA%B0%84%EC%9D%B4%EC%84%B8%EC%95%A1%ED%91%9C_2026.03.01.xlsx) | `7b5acca8405fc40ddcc8524db65f067eb5eff267b5a8c2d1b2fde2c129490346` |

홈택스 원본 두 파일의 월급 범위 647행과 공제대상가족 1~11인의 국세 세액 7,117개가 일치함을 확인했다. 저장소에는 법령 별표의 월급 범위를 원 단위 이상/미만으로 변환한 숫자표와 자녀 공제 개정값을 보존한다. 저작권법 제7조제1호의 법령 수치와 공식 출처를 사용한다. 재사용 범위는 법령 별표의 수치와 출처 정보다. [홈택스 조견표 화면](https://teht.hometax.go.kr/websquare/websquare.html?w2xPath=/ui/sf/a/a/UTESFAAF99.xml) [2026년 개정 별표 2](https://law.go.kr/flDownload.do?bylClsCd=110201&flSeq=163623339&gubun=) [개정 부칙 제15조](https://www.law.go.kr/LSW/lsRvsDocInfoR.do?lsiSeq=283631) [저작권법 제7조](https://www.law.go.kr/LSW/lsLinkProc.do?joNo=000700&lsClsCd=L&lsNm=%EC%A0%80%EC%9E%91%EA%B6%8C%EB%B2%95&mode=11) [국세청 저작권정책](https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?cntntsId=8169&mi=6791)

계산은 비과세 급여와 제외 대상 학자금을 뺀 월급을 기준으로 한다. 1,000만원을 넘으면 별표 2의 구간별 금액을 더한다. 공제대상가족 수가 11명을 넘으면 10인/11인 세액 차이에 초과 인원을 곱해 공제한다. 공제대상가족 중 8세 이상 20세 이하 적격 자녀 수에 해당하는 공제액을 적용하고 0원 아래로 내리지 않는다. 신청에 따라 80%, 100%, 120% 비율을 적용한 뒤 10원 미만을 버린다. 최종 국세 원천징수액이 1,000원 미만이면 소액 부징수로 처리한다. 홈택스 조회 화면의 비율별 표시액과 소액 부징수까지 반영한 실제 급여 적용액은 소액 경계에서 달라질 수 있다. [시행령 별표 2](https://law.go.kr/flDownload.do?bylClsCd=110201&flSeq=163623339&gubun=) [소득세법 시행령 제194조](https://www.law.go.kr/LSW/lsLinkCommonInfo.do?lsJoLnkSeq=1019675433) [국고금 관리법 제47조](https://www.law.go.kr/lsLinkCommonInfo.do?lsJoLnkSeq=1031067671) [소득세법 제86조](https://law.go.kr/lsLinkCommonInfo.do?chrClsCd=010202&lsJoLnkSeq=1021862057)

기존 급여 수기 계산과 이력은 같은 방식으로 조회한다. 담당자가 조회한 금액을 선택하면 계산 시 지급일과 입력을 서버에서 다시 검증한다. 선택한 소득세 항목은 조회액을 적용하고, 다른 수기 법정 공제는 확인한 근거를 입력한다. 급여 스냅샷에는 계산액, 원천징수 비율과 원본 출처/버전을 보존한다. 공제대상가족 수와 적격 자녀 수는 조회와 급여 계산 요청에만 사용한다.

정규화한 647행 배열을 공백 없이 JSON UTF-8로 직렬화한 SHA-256은 `2ff0a4281373f30d544b3bd041139786d73b691bab38180a315c8e2e8888abba`다.

사원 과세 프로필을 등록한 경우 공제대상가족 수, 적격 자녀 수, 비율은 효력일별 프로필에 보존하고 급여 계산은 지급일의 프로필을 읽는다. 지방소득세는 소득세 줄에서 자동 계산한다. [과세 프로필과 지방소득세](LOCAL_INCOME_TAX.md)
