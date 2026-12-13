// 근태, 급여, 전표 날짜를 정하는 업무 기준 시간대.
export const businessTimeZone = "Asia/Seoul";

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
