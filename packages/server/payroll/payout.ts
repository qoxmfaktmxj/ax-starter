import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import {
  payrollPayoutDownload,
  payrollPayoutFilter,
  type PayrollPayout,
  type PayrollPayoutRow,
} from "../../contracts/payroll";
import {
  canReadField,
  policyForRole,
  type ExecutionContext,
} from "../../core/authz";
import { monthEnd } from "../../core/day-work";
import {
  approvalActor,
  approvalWrite,
  digest,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { auditEvents } from "../db/schema";
import { lockFinanceMonth } from "../finance/posting-period";
import { journalNumber } from "../finance/service";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
} from "../finance/tables";
import { renderPayrollPayout } from "./payout-report";
import { registerOrg } from "./service";
import { requireManager } from "./access";
import { payrollRuns } from "./tables";

const payoutPageSize = 25;
const exportAction = "payroll.payout.export";

function mayExport(
  ctx: ExecutionContext,
  actor: Awaited<ReturnType<typeof approvalActor>>,
) {
  const salary = policyForRole(actor.roleCode).fieldGrants.salary;
  return Boolean(
    salary?.read && salary.export && canReadField(ctx, "salary", true),
  );
}

async function payoutSnapshot(
  tx: ApprovalTx,
  organization: PayrollPayout["organization"],
  month: string,
) {
  const records = await tx
    .select({
      id: payrollRuns.id,
      rowVersion: payrollRuns.rowVersion,
      finalizedAt: payrollRuns.finalizedAt,
      snapshot: payrollRuns.snapshot,
      journal: {
        sequence: financeJournals.sequence,
        postingDate: financeJournals.postingDate,
        postedAt: financeJournals.postedAt,
        rowVersion: financeJournals.rowVersion,
      },
      entry: {
        id: financeLedgerEntries.id,
        code: financeAccounts.code,
        debit: financeLedgerEntries.debit,
        credit: financeLedgerEntries.credit,
      },
    })
    .from(payrollRuns)
    .leftJoin(financeJournals, eq(financeJournals.id, payrollRuns.id))
    .leftJoin(
      financeLedgerEntries,
      eq(financeLedgerEntries.journalId, financeJournals.id),
    )
    .leftJoin(
      financeAccounts,
      eq(financeAccounts.id, financeLedgerEntries.accountId),
    )
    .where(
      and(
        eq(payrollRuns.orgId, organization.id),
        eq(payrollRuns.month, month),
        isNotNull(payrollRuns.finalizedAt),
      ),
    )
    .orderBy(
      asc(sql`${payrollRuns.snapshot}->>'employeeNo'`),
      asc(payrollRuns.id),
      asc(financeLedgerEntries.ordinal),
    );

  type Record = (typeof records)[number];
  const grouped = new Map<
    string,
    { source: Record; entries: NonNullable<Record["entry"]>[] }
  >();
  for (const record of records) {
    const found = grouped.get(record.id) ?? { source: record, entries: [] };
    if (record.entry?.id) found.entries.push(record.entry);
    grouped.set(record.id, found);
  }
  const cumulative = {
    gross: 0n,
    deductions: 0n,
    net: 0n,
    ledgerPayable: 0n,
    unmatched: 0,
  };
  const rows: PayrollPayoutRow[] = [];
  const signature = [];
  for (const { source, entries } of grouped.values()) {
    const { id, snapshot, rowVersion, finalizedAt, journal } = source;
    const { employeeNo, employeeName, payDate, gross, deductions, net } =
      snapshot;
    const payable = journal?.postedAt
      ? entries
          .filter((entry) => entry.code === "2200")
          .reduce(
            (sum, entry) =>
              sum + BigInt(entry.credit ?? "0") - BigInt(entry.debit ?? "0"),
            0n,
          )
      : null;
    const expected = [
      { code: "5100", debit: gross, credit: "0" },
      { code: "2200", debit: "0", credit: net },
      { code: "2300", debit: "0", credit: deductions },
    ].filter(({ debit, credit }) => debit !== "0" || credit !== "0");
    const matched =
      journal?.postedAt &&
      journal.postingDate === monthEnd(month + "-01") &&
      BigInt(gross) === BigInt(deductions) + BigInt(net) &&
      expected.length === entries.length &&
      expected.every((line) =>
        entries.some(
          (entry) =>
            entry.code === line.code &&
            entry.debit === line.debit &&
            entry.credit === line.credit,
        ),
      );
    const row: PayrollPayoutRow = {
      employeeNo,
      employeeName,
      payDate,
      gross,
      deductions,
      net,
      journalNo: journal ? journalNumber(journal.sequence) : null,
      postingDate: journal?.postingDate ?? null,
      ledgerPayable: payable?.toString() ?? null,
      reconciliation: !journal?.postedAt
        ? "unposted"
        : matched
          ? "matched"
          : "mismatch",
    };
    rows.push(row);
    cumulative.gross += BigInt(gross);
    cumulative.deductions += BigInt(deductions);
    cumulative.net += BigInt(net);
    cumulative.ledgerPayable += payable ?? 0n;
    cumulative.unmatched += row.reconciliation === "matched" ? 0 : 1;
    signature.push([
      id,
      rowVersion,
      finalizedAt,
      journal?.rowVersion,
      journal?.postedAt,
      entries.map((entry) => [entry.id, entry.code, entry.debit, entry.credit]),
    ]);
  }
  const report = {
    organization,
    month,
    rows,
    version: digest([organization, month, rows, signature]),
    totals: {
      count: rows.length,
      gross: cumulative.gross.toString(),
      deductions: cumulative.deductions.toString(),
      net: cumulative.net.toString(),
      ledgerPayable: cumulative.ledgerPayable.toString(),
      unmatched: cumulative.unmatched,
    },
  };
  return { report, runIds: [...grouped.keys()] };
}

export async function readPayrollPayout(
  ctx: ExecutionContext,
  params: URLSearchParams,
): Promise<PayrollPayout> {
  const filter = payrollPayoutFilter.safeParse(Object.fromEntries(params));
  if (!filter.success)
    throw new ApiError(422, "VALIDATION", "급여 귀속월과 조직을 확인하세요.");
  const { orgId, month, page } = filter.data;
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireManager(ctx, actor);
      const org = await registerOrg(tx, actor, orgId);
      const { report, runIds } = await payoutSnapshot(tx, org, month);
      const start = (page - 1) * payoutPageSize;
      await tx.insert(auditEvents).values({
        actorId: actor.id,
        correlationId: ctx.correlationId,
        action: "payroll.payout.read",
        outcome: "SUCCESS",
        source: "web",
        subjectIds: [orgId, ...runIds.slice(start, start + payoutPageSize)],
      });
      return {
        ...report,
        page,
        rows: report.rows.slice(start, start + payoutPageSize),
        hasNext: report.rows.length > start + payoutPageSize,
        mayDownload:
          mayExport(ctx, actor) &&
          report.totals.count > 0 &&
          report.totals.unmatched === 0,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

export async function downloadPayrollPayout(
  ctx: ExecutionContext,
  params: URLSearchParams,
) {
  const filter = payrollPayoutDownload.safeParse(Object.fromEntries(params));
  if (!filter.success)
    throw new ApiError(422, "VALIDATION", "지급 대사 내역을 먼저 조회하세요.");
  const { orgId, month, version } = filter.data;
  return approvalWrite(ctx, exportAction, async (tx, actor) => {
    requireManager(ctx, actor);
    if (!mayExport(ctx, actor))
      throw new ApiError(403, "FORBIDDEN", "급여 출력 권한을 확인하세요.");
    const org = await registerOrg(tx, actor, orgId);
    await lockFinanceMonth(tx, month);
    const { report, runIds } = await payoutSnapshot(tx, org, month);
    if (report.version !== version)
      throw new ApiError(
        409,
        "PAYOUT_CHANGED",
        "급여 지급 대사 내역이 변경되었습니다. 다시 조회하세요.",
      );
    if (!report.totals.count)
      throw new ApiError(409, "PAYOUT_EMPTY", "확정된 급여가 없습니다.");
    if (report.totals.unmatched)
      throw new ApiError(
        409,
        "PAYOUT_NOT_RECONCILED",
        "급여 전표 차이를 해결한 뒤 다운로드하세요.",
      );
    const content = await renderPayrollPayout(report);
    await tx.insert(auditEvents).values({
      actorId: actor.id,
      correlationId: ctx.correlationId,
      action: exportAction,
      outcome: "SUCCESS",
      source: "web",
      subjectIds: [orgId, ...runIds],
    });
    return content;
  });
}
