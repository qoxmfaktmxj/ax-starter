import { eq, sql } from "drizzle-orm";
import type { ApprovalTx } from "../approvals/service";
import { ApiError } from "../auth/context";
import { financePeriods } from "./tables";

export async function lockFinanceMonth(tx: ApprovalTx, month: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"finance.period:" + month}, 0))`,
  );
}

export async function assertFinancePostingOpen(
  tx: ApprovalTx,
  ...postingDates: string[]
) {
  const months = [
    ...new Set(postingDates.map((date) => date.slice(0, 7))),
  ].sort();
  for (const month of months) {
    await lockFinanceMonth(tx, month);
    const [period] = await tx
      .select({ closedAt: financePeriods.closedAt })
      .from(financePeriods)
      .where(eq(financePeriods.month, month));
    if (period?.closedAt)
      throw new ApiError(
        409,
        "PERIOD_CLOSED",
        "마감된 회계기간에는 전표를 저장하거나 전기할 수 없습니다.",
      );
  }
}
