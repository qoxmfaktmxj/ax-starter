export function depreciationThrough(
  cost: string,
  residual: string,
  months: number,
  period: number,
) {
  return ((BigInt(cost) - BigInt(residual)) * BigInt(period)) / BigInt(months);
}
export function depreciationDate(available: string, period: number) {
  const date = new Date(available.slice(0, 7) + "-01T00:00:00Z");
  date.setUTCMonth(date.getUTCMonth() + period, 0);
  return date.toISOString().slice(0, 10);
}
