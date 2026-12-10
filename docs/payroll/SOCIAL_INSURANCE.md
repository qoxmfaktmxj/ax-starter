# 사회보험 예상액

상용 근로자의 일반 사업장 월별 근로자 부담 예상액을 2025년 1월분부터 2026년 12월분까지 계산한다. 기준월은 보험료 귀속월이다. 실제 고지의 발송월이나 급여 지급일로 요율을 결정하지 않는다.

## 계산 입력

| 입력 | 기준 |
| --- | --- |
| 국민연금 소득월액 | 해당 달 국민연금 기준소득월액의 원자료 또는 이미 결정된 기준소득월액 |
| 건강보험 보수월액 | 해당 달 직장가입자 보수월액보험료 산정에 적용하는 보수월액 |
| 고용보험 월 보수 | 해당 달 일반 근로자의 실업급여 보험료 산정 대상 월 보수 |
| 장기요양 | 예상 건강보험 근로자 부담액에 그 달의 장기요양 비율을 적용 |

입력은 원 단위 정수 문자열이다. `null`은 해당 항목을 예상 계산에서 제외한다. 건강보험 기준이 `null`이면 장기요양도 제외한다. 과세 월급, 소득세 간이세액 기준, 기본급을 다른 보험의 기준으로 자동 사용하지 않는다. 국민연금과 건강보험은 정규 계산에 숫자 0을 넣어도 적용 하한을 사용한다. 휴직이나 자격 제외를 표현할 때는 기준을 0으로 입력하지 않고, 해당 월의 공단 고지나 명시적으로 제외한 상태를 적용한다. [국민연금공단 사업장 기준소득 안내](https://www.nps.or.kr/pnsinfo/ntpsklg/getOHAF0016M0.do?menuId=MN24001107), [국민건강보험법 제69조 및 제70조](https://www.nhis.or.kr/lm/lmxsrv/law/lawFullContent.do?SEQ=27&SEQ_HISTORY=595288)

## 요율과 기준

| 보험 | 2025년 | 2026년 | 근거 |
| --- | --- | --- | --- |
| 국민연금 | 근로자 4.5% | 1월분부터 근로자 4.75% | [국민연금공단 2025 업무 자료](https://www.nps.or.kr/fileDown.do?atchFileId=FL25001337&atchFileSn=5#page=15), [2026 사업장 실무안내 p.47](https://m.nps.or.kr/fileDown.do?atchFileId=FL26000090&atchFileSn=1), [법률 제20903호 부칙 제4조](https://www.law.go.kr/lsRvsDocListP.do?chrClsCd=010202&lsId=001781&lsRvsGubun=all) |
| 건강보험 | 총요율 7.09%, 직장 보수월액 총보험료 19,780~9,008,340원, 근로자 50% | 1월분부터 총요율 7.19%, 직장 보수월액 총보험료 20,160~9,183,480원, 근로자 50% | [국민건강보험공단 2025 보험료 기준](https://www.nhis.or.kr/upload/e-book/promotion/files/basic-html/page48.html), [2025 상한/하한 고시](https://www.nhis.or.kr/lm/lmxsrv/law/lawFullContent.do?SEQ_HISTORY=46322), [2026 공단 EDI 요율](https://edi.nhis.or.kr/portal/images/popup/20251204_pop01longdesc.html), [2026 상한/하한 고시](https://www.nhis.or.kr/lm/lmxsrv/law/lawLinkContentView.do?LINKCODE=c000300000&SEQ=39) |
| 장기요양 | 건강보험 부담액 × (0.9182% ÷ 7.09%) | 1~10월분은 건강보험 부담액 × (0.9448% ÷ 7.19%). 11월분부터는 건강보험 부담액 × 13.14% | [2025 보험료 기준](https://www.nhis.or.kr/upload/e-book/promotion/files/basic-html/page48.html), [2026 공단 EDI 요율](https://edi.nhis.or.kr/portal/images/popup/20251204_pop01longdesc.html), [노인장기요양보험법 제9조 및 제21690호 부칙 제3조](https://law.go.kr/LSW/lsRvsDocListP.do?chrClsCd=010202&lsId=010436&lsRvsGubun=all) |
| 고용보험 | 근로자 실업급여 0.9% | 근로자 실업급여 0.9% | [고용24 고용보험료 안내](https://www.work24.go.kr/cm/c/f/1100/selecSystInfo.do?systClCd=0000000001&systId=SI00000419), [고용산재보험료징수법 제13조](https://www.law.go.kr/lsLinkCommonInfo.do?chrClsCd=010202&lsJoLnkSeq=1029337291), [같은 법 시행령 제12조](https://www.law.go.kr/lsLinkCommonInfo.do?lsJoLnkSeq=1031431105) |

국민연금은 소득월액의 1,000원 미만을 버리고 해당 월의 상하한을 적용한다. 2025년 1~6월은 390,000~6,170,000원, 2025년 7월~2026년 6월은 400,000~6,370,000원, 2026년 7월분부터는 410,000~6,590,000원이다. [국민연금공단 상하한 이력](https://nps.or.kr/pnsinfo/ntpsklg/getOHAF0038M0.do?menuId=MN24001113&tab=tab5)

노인장기요양보험법 제21690호의 시행일은 2026년 11월 27일이며, 부칙 제3조는 시행일이 속한 달의 보험료부터 적용한다. 따라서 2026년 10월분까지는 비율을 나눈 그대로 계산한다. 11월분부터는 0.1314047…의 소수점 이하 다섯째 자리에서 반올림해 0.1314를 사용한다. 2025년 비율도 12.95% 표시값에 고정하지 않고 9,182/70,900으로 계산한다. [제21690호 개정문과 부칙](https://law.go.kr/LSW/lsRvsDocListP.do?chrClsCd=010202&lsId=010436&lsRvsGubun=all)

## 계산과 검산

근로자 예상 부담액의 10원 미만을 항목별로 버린다. 장기요양 비율은 이 끝수 처리를 적용한 건강보험 근로자 부담액에 곱한다. 계산은 정수와 유리수로 수행한다. [국민연금법 제117조](https://www.law.go.kr/LSW/lsSideInfoP.do?docCls=jo&joBrNo=00&joNo=0117&lsiSeq=280269&urlMode=lsScJoRltInfoR), [공단 기여금 절사 안내 p.38](https://nps.or.kr/html/download/insure_cal_download.pdf#page=38), [건강보험공단 가입자부담보험료 끝수 안내 p.102](https://www.nhis.or.kr/bbs7/attachments/8929#page=102), [근로복지공단 월 보험료 끝수 업무편람 p.67](https://file.ltoss.co.kr/updata/newout/upload/185/180330160717000001989/%EA%B7%BC%EB%A1%9C%EB%B3%B5%EC%A7%80%EA%B3%B5%EB%8B%A8-2018%EC%82%B0%EC%9E%AC%EA%B3%A0%EC%9A%A9%EB%B3%B4%ED%97%98%EA%B0%80%EC%9E%85%EB%B0%8F%EB%B6%80%EA%B3%BC%EC%97%85%EB%AC%B4%EC%8B%A4%EB%AC%B4%ED%8E%B8%EB%9E%8C180200.pdf#page=81)

| 합성 검산 입력 | 기대값 |
| --- | --- |
| 각 보험 기준 2,000,000원, 2025년 | 연금 90,000원 / 건강 70,900원 / 요양 9,180원 / 고용 18,000원 |
| 각 보험 기준 2,000,000원, 2026년 | 연금 95,000원 / 건강 71,900원 / 요양 9,440원 / 고용 18,000원 |
| 국민연금 상한 초과, 2025년 6월/7월 | 277,650원 / 286,650원 |
| 국민연금 상한 초과, 2026년 6월/7월 | 302,570원 / 313,020원 |
| 건강 보수월액 5,000,000원, 2026년 10월/11월 | 건강 179,750원/179,750원, 요양 23,620원/23,610원 |

## 고지와 미지원 범위

공단이 확정한 개인별 근로자 부담 고지액이 있으면 예상액보다 우선한다. 자격 취득/상실, 중도 입퇴사, 납부예외, 복수 사업장, 휴직/복직, 면제/감면, 공단 지원금, 소급, 정산 및 환급은 고지 근거로 처리한다. 일반 월 기준의 양수 예상액과 정산/환급의 음수 고지액은 별도 업무 값이다. 사업주 부담, 고용안정/직업능력개발, 산재보험, 지역가입 및 보험별 특례는 계산 범위 밖이다. 2024년 이전 및 2027년 이후는 자동 추정하지 않는다. [국민연금 사업장 실무안내 p.48~49](https://m.nps.or.kr/fileDown.do?atchFileId=FL26000090&atchFileSn=1), [국민건강보험공단 EDI 개인별 고지 안내](https://www.nhis.or.kr/static/file/Web_EDI_Manual.pdf#page=71)
