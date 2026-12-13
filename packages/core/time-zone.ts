// 근태, 급여, 전표 날짜를 정하는 업무 기준 시간대.
export const businessTimeZone = "Asia/Seoul";

// 서울은 일광절약시간이 없어 UTC 오프셋이 고정이다. 날짜 경계 계산에 쓴다.
export const businessUtcOffset = "+09:00";

const isoDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: businessTimeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// 업무 기준 시간대의 날짜를 YYYY-MM-DD로 돌려준다.
export function businessDate(at: Date = new Date()): string {
  return isoDate.format(at);
}
