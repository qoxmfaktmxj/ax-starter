import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { documentNumber } from "../../core/document-number";
import { z } from "zod";
import {
  financeAccountSave,
  financeJournalSave,
  financeJournalPost,
  financeReportFilter,
  financeMoney,
  type FinanceJournal,
  type FinanceLine,
  type FinanceReports,
  type FinanceTrialAmounts,
  type FinanceWorkspace,
} from "../../contracts/finance";
import type { ExecutionContext } from "../../core/authz";
import type { PayrollLine } from "../../contracts/payroll";
import {
  payrollJournalLines,
  type PayrollJournalRole,
} from "../../core/payroll-tax";
import { ApiError } from "../auth/context";
import {
  approvalActor,
  approvalWrite,
  command,
  conflict,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { db } from "../db";
import { auditEvents } from "../db/schema";
import { inventoryValuationSettings } from "../manufacturing/valuation-tables";
import { financeStatements } from "./statements";
import { assertFinancePostingOpen } from "./posting-period";
import {
  financeAccounts as accounts,
  financeJournals as journals,
  financeLedgerEntries as ledger,
  financeOpenItems as openItems,
} from "./tables";

export const pageSize = 50;
export const pageNumber = z.coerce.number().int().min(1).max(10000).default(1);
export const receivableCode = "1100";
export const payableCode = "2100";
export const cashCode = "1010";
const invalid = (message: string) => new ApiError(422, "VALIDATION", message);

export function authorize(
  ctx: ExecutionContext,
  actor: Awaited<ReturnType<typeof approvalActor>>,
) {
  requireGrant(ctx, actor, "finance.manage");
  if (ctx.dataScope !== "ALL" || actor.dataScope !== "ALL")
    throw new ApiError(403, "FORBIDDEN", "전체 장부 조회 권한이 필요합니다.");
}

export function journalNumber(sequence: bigint) {
  return documentNumber("journal", sequence);
}

function journalView(row: typeof journals.$inferSelect): FinanceJournal {
  return {
    id: row.id,
    number: journalNumber(row.sequence),
    postingDate: row.postingDate,
    description: row.description,
    lines: row.lines,
    status: row.postedAt ? "POSTED" : "DRAFT",
    rowVersion: row.rowVersion,
  };
}

export async function financeWorkspace(
  ctx: ExecutionContext,
  rawPage: unknown,
): Promise<FinanceWorkspace> {
  return db.transaction(async (tx) => {
    authorize(ctx, await approvalActor(tx, ctx));
    const page = pageNumber.parse(rawPage);
    const rows = await tx
      .select()
      .from(journals)
      .orderBy(desc(journals.sequence))
      .limit(pageSize + 1)
      .offset((page - 1) * pageSize);
    const valuation = await tx
      .select({
        inventory: inventoryValuationSettings.inventoryAccountId,
        accrual: inventoryValuationSettings.receivedNotBilledAccountId,
      })
      .from(inventoryValuationSettings);
    const controlled = new Set(
      valuation.flatMap(({ inventory, accrual }) => [inventory, accrual]),
    );
    const chart = await tx.select().from(accounts).orderBy(asc(accounts.code));
    return {
      accounts: chart.map((account) => ({
        ...account,
        inventoryControlled: controlled.has(account.id),
      })),
      journals: rows.slice(0, pageSize).map(journalView),
      hasNext: rows.length > pageSize,
    };
  });
}

export async function saveFinanceAccount(ctx: ExecutionContext, body: unknown) {
  return approvalWrite(ctx, "finance.account.save", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeAccountSave.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.account.save",
      input.requestId,
      input,
      async () => {
        if (
          input.isBank &&
          (input.type !== "ASSET" || input.code === receivableCode)
        )
          throw invalid(
            "매출채권을 제외한 자산 계정을 은행 계정으로 지정하세요.",
          );
        if (input.id) {
          const [current] = await tx
            .select()
            .from(accounts)
            .where(eq(accounts.id, input.id))
            .for("update");
          if (!current || current.rowVersion !== input.rowVersion)
            throw conflict();
          if (current.code !== input.code || current.type !== input.type)
            throw invalid("등록한 계정의 코드와 분류는 바꿀 수 없습니다.");
          if (current.isBank && input.isBank === false)
            throw invalid("등록한 은행 계정의 분류는 해제할 수 없습니다.");
          if (!input.active || input.isBank)
            await assertInventoryAccountsUnrestricted(tx, [current.id], true);
          const [updated] = await tx
            .update(accounts)
            .set({
              name: input.name,
              active: input.active,
              isBank: input.isBank ?? current.isBank,
              rowVersion: current.rowVersion + 1,
            })
            .where(eq(accounts.id, current.id))
            .returning();
          return updated;
        }
        const [created] = await tx
          .insert(accounts)
          .values({
            code: input.code,
            name: input.name,
            type: input.type,
            active: input.active,
            isBank: input.isBank ?? false,
          })
          .onConflictDoNothing({ target: accounts.code })
          .returning();
        if (!created)
          throw new ApiError(
            409,
            "DUPLICATE_ACCOUNT_CODE",
            "이미 등록된 계정코드입니다.",
          );
        return created;
      },
      ["code", "name", "type", "active", "isBank"],
    );
  });
}

async function openJournal(tx: ApprovalTx, id: string, rowVersion: number) {
  const [row] = await tx
    .select()
    .from(journals)
    .where(eq(journals.id, id))
    .for("update");
  if (!row) throw new ApiError(404, "NOT_FOUND", "전표를 찾을 수 없습니다.");
  if (row.rowVersion !== rowVersion) throw conflict();
  if (row.postedAt)
    throw new ApiError(409, "ALREADY_POSTED", "이미 전기한 전표입니다.");
  return row;
}

async function validateAccounts(tx: ApprovalTx, lines: FinanceLine[]) {
  const ids = [...new Set(lines.map((line) => line.accountId))];
  const found = await tx
    .select({ id: accounts.id, active: accounts.active, code: accounts.code })
    .from(accounts)
    .where(inArray(accounts.id, ids))
    .orderBy(accounts.id)
    .for("share");
  if (found.length !== ids.length || found.some(({ active }) => !active))
    throw invalid("사용 중인 계정과목을 선택하세요.");
  if (found.some(({ code }) => code === receivableCode || code === payableCode))
    throw invalid("매출채권과 매입채무는 청구/수납/지급 업무에서 전기하세요.");
  await assertInventoryAccountsUnrestricted(tx, ids);
}

export async function assertInventoryAccountsUnrestricted(
  tx: ApprovalTx,
  ids: string[],
  managingAccount = false,
) {
  const [configured] = await tx
    .select({ orgId: inventoryValuationSettings.orgId })
    .from(inventoryValuationSettings)
    .where(
      or(
        inArray(inventoryValuationSettings.inventoryAccountId, ids),
        inArray(inventoryValuationSettings.receivedNotBilledAccountId, ids),
        managingAccount
          ? or(
              inArray(inventoryValuationSettings.cogsAccountId, ids),
              inArray(inventoryValuationSettings.adjustmentAccountId, ids),
              inArray(inventoryValuationSettings.priceVarianceAccountId, ids),
            )
          : undefined,
      ),
    )
    .limit(1);
  if (configured)
    throw invalid(
      managingAccount
        ? "재고평가에 사용 중인 계정은 중지하거나 은행 계정으로 지정할 수 없습니다."
        : "평가 재고자산과 미청구매입 계정은 재고/매입 업무에서 전기하세요.",
    );
}

export function validateFinancePosting(lines: FinanceLine[]) {
  let debit = 0n;
  let credit = 0n;
  for (const line of lines) {
    const d = BigInt(line.debit);
    const c = BigInt(line.credit);
    if (d > 0n === c > 0n)
      throw invalid("분개 행마다 차변과 대변 중 한쪽에만 금액을 입력하세요.");
    debit += d;
    credit += c;
  }
  if (debit !== credit)
    throw invalid("차변 합계와 대변 합계가 같아야 전기할 수 있습니다.");
}

async function recordLedger(tx: ApprovalTx, id: string, lines: FinanceLine[]) {
  await tx.insert(ledger).values(
    lines.map((line, index) => ({
      ...line,
      journalId: id,
      ordinal: index + 1,
    })),
  );
}

export async function financeSourceAccounts(tx: ApprovalTx) {
  return tx
    .select()
    .from(accounts)
    .where(eq(accounts.active, true))
    .orderBy(accounts.code);
}

type FinanceSource = {
  id: string;
  postingDate: string;
  description: string;
  amount: string;
} & (
  | {
      kind: "SALES_INVOICE";
      partyId: string;
      partyName: string;
      reference: string;
    }
  | {
      kind: "ASSET_ACQUISITION" | "ASSET_DEPRECIATION";
      debitAccountId: string;
      creditAccountId: string;
    }
);

// The source service authorizes the business action and owns the transaction.
export async function postFinanceSource(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  source: FinanceSource,
): Promise<FinanceJournal> {
  if (ctx.principal.kind !== "user")
    throw new ApiError(403, "FORBIDDEN", "사용자 계정이 필요합니다.");
  await assertFinancePostingOpen(tx, source.postingDate);
  const accountChoices =
    source.kind === "SALES_INVOICE"
      ? await tx
          .select()
          .from(accounts)
          .where(inArray(accounts.code, [receivableCode, "4100"]))
          .orderBy(accounts.id)
          .for("share")
      : await tx
          .select()
          .from(accounts)
          .where(
            inArray(accounts.id, [
              source.debitAccountId,
              source.creditAccountId,
            ]),
          )
          .orderBy(accounts.id)
          .for("share");
  const debitAccount = accountChoices.find((account) =>
    source.kind === "SALES_INVOICE"
      ? account.code === receivableCode
      : account.id === source.debitAccountId,
  );
  const creditAccount = accountChoices.find((account) =>
    source.kind === "SALES_INVOICE"
      ? account.code === "4100"
      : account.id === source.creditAccountId,
  );
  const debitType = source.kind === "ASSET_DEPRECIATION" ? "EXPENSE" : "ASSET";
  const creditTypes =
    source.kind === "SALES_INVOICE"
      ? ["INCOME"]
      : source.kind === "ASSET_ACQUISITION"
        ? ["ASSET", "LIABILITY"]
        : ["ASSET"];
  if (
    !debitAccount?.active ||
    !creditAccount?.active ||
    debitAccount.id === creditAccount.id ||
    debitAccount.type !== debitType ||
    !creditTypes.includes(creditAccount.type)
  )
    throw invalid(
      source.kind === "SALES_INVOICE"
        ? "매출채권(1100)과 매출(4100) 계정의 사용 상태와 분류를 확인하세요."
        : "자산 전기에 사용할 계정과목의 사용 상태와 분류를 확인하세요.",
    );
  if (
    source.kind !== "SALES_INVOICE" &&
    [debitAccount, creditAccount].some(
      ({ code }) => code === receivableCode || code === payableCode,
    )
  )
    throw invalid(
      "자산 전표에는 매출채권이나 매입채무 계정을 사용할 수 없습니다.",
    );
  if (source.kind !== "SALES_INVOICE")
    await assertInventoryAccountsUnrestricted(tx, [
      debitAccount.id,
      creditAccount.id,
    ]);
  const lines: FinanceLine[] = [
    { accountId: debitAccount.id, debit: source.amount, credit: "0" },
    { accountId: creditAccount.id, debit: "0", credit: source.amount },
  ];
  const posted = await createPostedJournal(tx, source, lines);
  if (source.kind === "SALES_INVOICE") {
    await tx.insert(openItems).values({
      id: posted.id,
      side: "AR",
      partyId: source.partyId,
      partyName: source.partyName,
      reference: source.reference,
      accountId: debitAccount.id,
      amount: source.amount,
    });
  }
  await auditSourcePosting(
    tx,
    ctx.principal.actorId,
    ctx.correlationId,
    posted.id,
  );
  return posted;
}

type PostingDetails = { id: string; postingDate: string; description: string };

export async function createPostedJournal(
  tx: ApprovalTx,
  source: PostingDetails,
  lines: FinanceLine[],
): Promise<FinanceJournal> {
  const fields = financeJournalSave.parse({
    id: source.id,
    rowVersion: 1,
    requestId: source.id,
    postingDate: source.postingDate,
    description: source.description,
    lines,
  });
  validateFinancePosting(fields.lines);
  await assertFinancePostingOpen(tx, fields.postingDate);
  const [posted] = await tx
    .insert(journals)
    .values({
      id: source.id,
      postingDate: fields.postingDate,
      description: fields.description,
      lines: fields.lines,
      postedAt: new Date(),
    })
    .onConflictDoNothing({ target: journals.id })
    .returning();
  if (!posted)
    throw new ApiError(409, "ALREADY_POSTED", "이미 원장에 반영한 거래입니다.");
  await recordLedger(tx, posted.id, fields.lines);
  return journalView(posted);
}

async function auditSourcePosting(
  tx: ApprovalTx,
  actorId: string,
  correlationId: string,
  id: string,
) {
  await tx.insert(auditEvents).values({
    actorId,
    correlationId,
    action: "finance.source.post",
    outcome: "SUCCESS",
    subjectIds: [id],
    changedFields: ["ledger"],
    source: "web",
  });
}

export const payrollAccountTypes: Record<PayrollJournalRole, string[]> = {
  earning: ["EXPENSE"],
  payable: ["LIABILITY"],
  deduction: ["LIABILITY", "ASSET"],
};
// 급여 명세 줄의 계정별 전표. 줄이 없으면 지급/공제 합계를 기본 계정으로 나눈다.
export function payrollPostingAmounts(
  gross: string,
  deduction: string,
  net: string,
  lines?: Pick<PayrollLine, "kind" | "amount" | "accountCode">[],
) {
  try {
    const parts = payrollJournalLines(
      lines ?? [
        { kind: "earning", amount: gross },
        { kind: "statutoryDeduction", amount: deduction },
      ],
      net,
    );
    const earned = parts
      .filter(({ role }) => role === "earning")
      .reduce(
        (sum, { debit, credit }) => sum + BigInt(debit) - BigInt(credit),
        0n,
      );
    if (earned.toString() !== gross) throw new RangeError();
    return parts.map((part) => ({
      ...part,
      debit: financeMoney.parse(part.debit),
      credit: financeMoney.parse(part.credit),
    }));
  } catch {
    throw invalid("급여 지급/공제 합계와 실지급액을 확인하세요.");
  }
}

export async function postPayrollAccrual(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  source: PostingDetails & {
    gross: string;
    deduction: string;
    net: string;
    lines?: Pick<PayrollLine, "kind" | "amount" | "accountCode">[];
  },
): Promise<FinanceJournal> {
  if (ctx.principal.kind !== "user")
    throw new ApiError(403, "FORBIDDEN", "사용자 계정이 필요합니다.");
  await assertFinancePostingOpen(tx, source.postingDate);
  const amounts = payrollPostingAmounts(
    source.gross,
    source.deduction,
    source.net,
    source.lines,
  );
  const choices = await tx
    .select()
    .from(accounts)
    .where(
      inArray(
        accounts.code,
        amounts.map(({ code }) => code),
      ),
    )
    .orderBy(accounts.id)
    .for("share");
  const lines = amounts.map((part) => {
    const account = choices.find(
      ({ code, active, type }) =>
        code === part.code &&
        active &&
        payrollAccountTypes[part.role].includes(type),
    );
    if (!account)
      throw invalid(
        part.role === "earning"
          ? "급여 지급 계정(" +
              part.code +
              ")의 사용 상태와 비용 분류를 확인하세요."
          : part.role === "payable"
            ? "미지급급여(2200) 계정의 사용 상태와 분류를 확인하세요."
            : "급여 공제 계정(" +
              part.code +
              ")의 사용 상태와 부채/자산 분류를 확인하세요.",
      );
    return { accountId: account.id, debit: part.debit, credit: part.credit };
  });
  const posted = await createPostedJournal(tx, source, lines);
  await auditSourcePosting(
    tx,
    ctx.principal.actorId,
    ctx.correlationId,
    posted.id,
  );
  return posted;
}

export async function saveFinanceJournal(ctx: ExecutionContext, body: unknown) {
  return approvalWrite(ctx, "finance.journal.save", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeJournalSave.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.journal.save",
      input.requestId,
      input,
      async () => {
        const current = input.id
          ? await openJournal(tx, input.id, input.rowVersion)
          : undefined;
        await assertFinancePostingOpen(
          tx,
          current?.postingDate ?? input.postingDate,
          input.postingDate,
        );
        await validateAccounts(tx, input.lines);
        const { postingDate, description, lines } = input;
        const fields = { postingDate, description, lines };
        const [saved] = current
          ? await tx
              .update(journals)
              .set({ ...fields, rowVersion: current.rowVersion + 1 })
              .where(eq(journals.id, current.id))
              .returning()
          : await tx.insert(journals).values(fields).returning();
        return journalView(saved);
      },
      ["postingDate", "description", "lines"],
    );
  });
}

export async function postFinanceJournal(ctx: ExecutionContext, body: unknown) {
  return approvalWrite(ctx, "finance.journal.post", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeJournalPost.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.journal.post",
      input.requestId,
      input,
      async () => {
        const row = await openJournal(tx, input.id, input.rowVersion);
        await assertFinancePostingOpen(tx, row.postingDate);
        validateFinancePosting(row.lines);
        await validateAccounts(tx, row.lines);
        await recordLedger(tx, row.id, row.lines);
        const [posted] = await tx
          .update(journals)
          .set({ postedAt: new Date(), rowVersion: row.rowVersion + 1 })
          .where(eq(journals.id, row.id))
          .returning();
        return journalView(posted);
      },
      ["status", "ledger"],
    );
  });
}

export async function financeReports(
  ctx: ExecutionContext,
  filter: unknown,
): Promise<FinanceReports> {
  return db.transaction(
    async (tx) => {
      authorize(ctx, await approvalActor(tx, ctx));
      const { from, to, accountId, page } = financeReportFilter.parse(filter);
      const rows = await tx
        .select({
          id: ledger.id,
          accountId: ledger.accountId,
          debit: ledger.debit,
          credit: ledger.credit,
          accountCode: accounts.code,
          accountName: accounts.name,
          sequence: journals.sequence,
          postingDate: journals.postingDate,
          description: journals.description,
        })
        .from(ledger)
        .innerJoin(journals, eq(ledger.journalId, journals.id))
        .innerJoin(accounts, eq(ledger.accountId, accounts.id))
        .where(
          and(
            isNotNull(journals.postedAt),
            gte(journals.postingDate, from),
            lte(journals.postingDate, to),
            accountId ? eq(ledger.accountId, accountId) : undefined,
          ),
        )
        .orderBy(journals.postingDate, journals.sequence, ledger.ordinal)
        .limit(pageSize + 1)
        .offset((page - 1) * pageSize);
      const balances = await tx
        .select({
          id: accounts.id,
          code: accounts.code,
          name: accounts.name,
          type: accounts.type,
          opening: sql<string>`coalesce(sum(${ledger.debit} - ${ledger.credit}) filter (where ${journals.postingDate} < ${from}), 0)::text`,
          debit: sql<string>`coalesce(sum(${ledger.debit}) filter (where ${journals.postingDate} >= ${from}), 0)::text`,
          credit: sql<string>`coalesce(sum(${ledger.credit}) filter (where ${journals.postingDate} >= ${from}), 0)::text`,
        })
        .from(ledger)
        .innerJoin(journals, eq(ledger.journalId, journals.id))
        .innerJoin(accounts, eq(ledger.accountId, accounts.id))
        .where(and(isNotNull(journals.postedAt), lte(journals.postingDate, to)))
        .groupBy(accounts.id, accounts.code, accounts.name)
        .orderBy(accounts.code);
      const sums = {
        openingDebit: 0n,
        openingCredit: 0n,
        debit: 0n,
        credit: 0n,
        closingDebit: 0n,
        closingCredit: 0n,
      };
      const keys = Object.keys(sums) as (keyof FinanceTrialAmounts)[];
      const trial = balances.map(
        ({ id, code, name, type, opening, debit, credit }) => {
          const closing = BigInt(opening) + BigInt(debit) - BigInt(credit);
          const amounts = {
            openingDebit: BigInt(opening) > 0n ? opening : "0",
            openingCredit:
              BigInt(opening) < 0n ? (-BigInt(opening)).toString() : "0",
            debit,
            credit,
            closingDebit: closing > 0n ? closing.toString() : "0",
            closingCredit: closing < 0n ? (-closing).toString() : "0",
          };
          for (const key of keys) sums[key] += BigInt(amounts[key]);
          return { id, code, name, type, ...amounts };
        },
      );
      const totals = Object.fromEntries(
        keys.map((key) => [key, sums[key].toString()]),
      ) as FinanceTrialAmounts;
      return {
        ledger: rows.slice(0, pageSize).map(({ sequence, ...row }) => ({
          ...row,
          number: journalNumber(sequence),
        })),
        hasNext: rows.length > pageSize,
        trial,
        totals,
        statements: financeStatements(trial),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
