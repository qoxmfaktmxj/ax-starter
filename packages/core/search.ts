// 사용자 입력을 LIKE/ILIKE 부분 일치 패턴으로 바꾼다.
// %, _, \ 는 글자로 취급한다(PostgreSQL 기본 이스케이프 문자 \).
export function likeContains(input: string): string {
  return "%" + input.replace(/[\\%_]/g, "\\$&") + "%";
}
