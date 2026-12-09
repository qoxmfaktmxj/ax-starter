import { and, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import {
  financeClosePeriod,
  financeMonth,
  financeReviewPeriod,
  type FinancePeriod,
  type FinancePeriodEvidence,
} from "../../contracts/finance";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  conflict,
  digest,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError, PASSWORD_ISSUER } from "../auth/context";
import { db } from "../db";
import { appUsers, employees } from "../db/schema";
import { lockFinanceMonth } from "./posting-period";
import { authorize } from "./service";
import {
  financeAccounts as accounts,
  financeJournals as journals,
  financeLedgerEntries as ledger,
  financePeriods as periods,
} from "./tables";

const closed = () =>
  new ApiError(409, "PERIOD_CLOSED", "이미 마감한 회계기간입니다.");

async function evidence(tx: ApprovalTx, month: string) {
  const start = month + "-01";
  const range = and(
    gte(journals.postingDate, start),
    lt(journals.postingDate, sql`(${start}::date + interval '1 month')::date`),
  );
  const [counts] = await tx
    .select({
      draftCount: sql<number>`count(*) filter (where ${isNull(journals.postedAt)})::int`,
      journalCount: sql<number>`count(*) filter (where ${isNotNull(journals.postedAt)})::int`,
    })
    .from(journals)
    .where(range);
  const rows = await tx
    .select({
      code: accounts.code,
      debit: sql<string>`sum(${ledger.debit})::text`,
      credit: sql<string>`sum(${ledger.credit})::text`,
      lineCount: sql<number>`count(*)::int`,
    })
    .from(ledger)
    .innerJoin(journals, eq(ledger.journalId, journals.id))
    .innerJoin(accounts, eq(ledger.accountId, accounts.id))
    .where(and(range, isNotNull(journals.postedAt)))
    .groupBy(accounts.code)
    .orderBy(accounts.code);
  const totals = rows.reduce(
    (result, row) => ({
      debit: result.debit + BigInt(row.debit),
      credit: result.credit + BigInt(row.credit),
      ledgerCount: result.ledgerCount + row.lineCount,
    }),
    { debit: 0n, credit: 0n, ledgerCount: 0 },
  );
  return {
    draftCount: counts.draftCount,
    current: {
      journalCount: counts.journalCount,
      ledgerCount: totals.ledgerCount,
      debit: totals.debit.toString(),
      credit: totals.credit.toString(),
      accounts: rows.map(({ code, debit, credit }) => ({
        code,
        debit,
        credit,
      })),
    },
  };
}

function evidenceKey(snapshot: FinancePeriodEvidence) {
  return digest([
    snapshot.journalCount,
    snapshot.ledgerCount,
    snapshot.debit,
    snapshot.credit,
    snapshot.accounts.map(({ code, debit, credit }) => [code, debit, credit]),
  ]);
}

function verifyPeriod(snapshot: Awaited<ReturnType<typeof evidence>>) {
  if (snapshot.draftCount)
    throw new ApiError(
      409,
      "DRAFTS_REMAIN",
      "이 기간의 전표 초안을 전기하거나 다른 기간으로 옮기세요.",
    );
  if (
    snapshot.current.debit !== snapshot.current.credit ||
    snapshot.current.ledgerCount < snapshot.current.journalCount * 2
  )
    throw new ApiError(
      409,
      "PERIOD_UNBALANCED",
      "기간 원장과 시산표의 차변/대변을 확인하세요.",
    );
}

export async function readFinancePeriod(
  ctx: ExecutionContext,
  rawMonth: unknown,
): Promise<FinancePeriod> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      authorize(ctx, actor);
      const month = financeMonth.parse(rawMonth);
      const [period] = await tx
        .select()
        .from(periods)
        .where(eq(periods.month, month));
      const snapshot = await evidence(tx, month);
      const actorIds = [period?.reviewedBy, period?.closedBy].filter(
        (id): id is string => Boolean(id),
      );
      const names = actorIds.length
        ? await tx
            .select({
              id: appUsers.id,
              issuer: appUsers.issuer,
              subject: appUsers.subject,
              name: employees.name,
            })
            .from(appUsers)
            .leftJoin(employees, eq(appUsers.employeeId, employees.id))
            .where(inArray(appUsers.id, actorIds))
        : [];
      const labels = new Map(
        names.map((user) => [
          user.id,
          user.name ??
            (user.issuer === PASSWORD_ISSUER ? user.subject : user.id),
        ]),
      );
      const reviewed = period?.evidence ?? null;
      return {
        month,
        ...snapshot,
        status: period?.closedAt ? "CLOSED" : period ? "REVIEWED" : "OPEN",
        reviewed,
        reviewedBy: period
          ? (labels.get(period.reviewedBy) ?? period.reviewedBy)
          : null,
        reviewedAt: period?.reviewedAt.toISOString() ?? null,
        closedBy: period?.closedBy
          ? (labels.get(period.closedBy) ?? period.closedBy)
          : null,
        closedAt: period?.closedAt?.toISOString() ?? null,
        rowVersion: period?.rowVersion ?? null,
        canClose: Boolean(
          period &&
          !period.closedAt &&
          period.reviewedBy !== actor.id &&
          !snapshot.draftCount &&
          snapshot.current.debit === snapshot.current.credit &&
          evidenceKey(period.evidence) === evidenceKey(snapshot.current),
        ),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function reviewFinancePeriod(
  ctx: ExecutionContext,
  body: unknown,
) {
  return approvalWrite(ctx, "finance.period.review", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeReviewPeriod.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.period.review",
      input.requestId,
      input,
      async () => {
        await lockFinanceMonth(tx, input.month);
        const [current] = await tx
          .select()
          .from(periods)
          .where(eq(periods.month, input.month));
        if (current?.closedAt) throw closed();
        const snapshot = await evidence(tx, input.month);
        verifyPeriod(snapshot);
        const data = {
          evidence: snapshot.current,
          reviewedBy: actor.id,
          reviewedAt: new Date(),
        };
        const [reviewed] = current
          ? await tx
              .update(periods)
              .set({ ...data, rowVersion: current.rowVersion + 1 })
              .where(eq(periods.id, current.id))
              .returning()
          : await tx
              .insert(periods)
              .values({ ...data, month: input.month })
              .returning();
        return { id: reviewed.id, rowVersion: reviewed.rowVersion };
      },
      ["month", "evidence", "reviewedBy", "reviewedAt"],
    );
  });
}

export async function closeFinancePeriod(ctx: ExecutionContext, body: unknown) {
  return approvalWrite(ctx, "finance.period.close", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeClosePeriod.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.period.close",
      input.requestId,
      input,
      async () => {
        await lockFinanceMonth(tx, input.month);
        const [period] = await tx
          .select()
          .from(periods)
          .where(eq(periods.month, input.month));
        if (period?.closedAt) throw closed();
        if (!period)
          throw new ApiError(
            409,
            "REVIEW_REQUIRED",
            "마감을 확정하기 전에 기간을 검토하세요.",
          );
        if (period.rowVersion !== input.rowVersion) throw conflict();
        if (period.reviewedBy === actor.id)
          throw new ApiError(
            403,
            "SEPARATION_REQUIRED",
            "검토자와 다른 업무 계정으로 마감을 확정하세요.",
          );
        const snapshot = await evidence(tx, input.month);
        verifyPeriod(snapshot);
        if (evidenceKey(period.evidence) !== evidenceKey(snapshot.current))
          throw new ApiError(
            409,
            "REVIEW_STALE",
            "검토 후 기간 원장이 바뀌었습니다. 다시 검토하세요.",
          );
        const [locked] = await tx
          .update(periods)
          .set({
            closedBy: actor.id,
            closedAt: new Date(),
            rowVersion: period.rowVersion + 1,
          })
          .where(eq(periods.id, period.id))
          .returning();
        return { id: locked.id, rowVersion: locked.rowVersion };
      },
      ["closedBy", "closedAt"],
    );
  });
}
