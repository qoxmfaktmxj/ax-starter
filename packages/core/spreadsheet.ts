// 스프레드시트 셀에 넣는 자유 입력 문자열이 수식으로 해석되지 않도록
// 수식 시작 문자(=, +, -, @, 탭, 캐리지 리턴) 앞에 작은따옴표를 붙인다.
const formulaStart = /^[=+\-@\t\r]/;

export function spreadsheetText(value: string | null | undefined): string {
  if (!value) return "";
  return formulaStart.test(value) ? "'" + value : value;
}
