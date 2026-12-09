import {
  and,
  desc,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import {
  financeBankFilter,
  financeBankMatch,
  financeBankSave,
  type FinanceBankCandidates,
  type FinanceBankSummary,
  type FinanceBankWorkspace,
} from "../../contracts/finance";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  conflict,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { authorize, journalNumber, pageNumber, pageSize } from "./service";
import {
  financeAccounts as accounts,
  financeBankTransactions as bank,
  financeJournals as journals,
  financeLedgerEntries as ledger,
} from "./tables";

const unavailable = () =>
  new ApiError(404, "NOT_FOUND", "은행 거래를 찾을 수 없습니다.");
const linked = () =>
  new ApiError(
    409,
    "ALREADY_MATCHED",
    "이미 대사한 은행 거래 또는 원장 행입니다.",
  );

async function readBankAccount(
  tx: ApprovalTx,
  id: string,
  requireActive = false,
) {
  const query = tx
    .select({ active: accounts.active })
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.isBank, true)));
  const [account] = await (requireActive ? query.for("share") : query);
  if (!account || (requireActive && !account.active))
    throw new ApiError(
      422,
      "VALIDATION",
      "은행 계정과 사용 상태를 확인하세요.",
    );
}

function summarize(rows: {
  deposit: string;
  withdrawal: string;
  count: number;
}): FinanceBankSummary {
  return {
    ...rows,
    net: (BigInt(rows.deposit) - BigInt(rows.withdrawal)).toString(),
  };
}

export async function financeBankWorkspace(
  ctx: ExecutionContext,
  input: unknown,
): Promise<FinanceBankWorkspace> {
  return db.transaction(
    async (tx) => {
      authorize(ctx, await approvalActor(tx, ctx));
      const { accountId, from, to, page } = financeBankFilter.parse(input);
      await readBankAccount(tx, accountId);
      const statementRows = tx
        .select()
        .from(bank)
        .leftJoin(ledger, eq(bank.ledgerId, ledger.id))
        .leftJoin(journals, eq(ledger.journalId, journals.id));
      const rows = await statementRows
        .where(
          and(
            eq(bank.accountId, accountId),
            gte(bank.transactionDate, from),
            lte(bank.transactionDate, to),
          ),
        )
        .orderBy(desc(bank.transactionDate), desc(bank.id))
        .limit(pageSize + 1)
        .offset((page - 1) * pageSize);
      const [statement] = await tx
        .select({
          deposit: sql<string>`coalesce(sum(${bank.amount}) filter (where ${bank.direction} = 'DEPOSIT'), 0)::text`,
          withdrawal: sql<string>`coalesce(sum(${bank.amount}) filter (where ${bank.direction} = 'WITHDRAWAL'), 0)::text`,
          count: sql<number>`count(*)::int`,
        })
        .from(bank)
        .leftJoin(ledger, eq(bank.ledgerId, ledger.id))
        .leftJoin(journals, eq(ledger.journalId, journals.id))
        .where(
          and(
            eq(bank.accountId, accountId),
            lte(bank.transactionDate, to),
            or(isNull(bank.ledgerId), gt(journals.postingDate, to)),
          ),
        );
      const uncleared = or(
        isNull(bank.id),
        gt(bank.transactionDate, to),
      ) as SQL;
      const [book] = await tx
        .select({
          deposit: sql<string>`coalesce(sum(${ledger.debit}) filter (where ${uncleared}), 0)::text`,
          withdrawal: sql<string>`coalesce(sum(${ledger.credit}) filter (where ${uncleared}), 0)::text`,
          count: sql<number>`count(*) filter (where ${uncleared})::int`,
          balance: sql<string>`coalesce(sum(${ledger.debit} - ${ledger.credit}), 0)::text`,
        })
        .from(ledger)
        .innerJoin(journals, eq(ledger.journalId, journals.id))
        .leftJoin(bank, eq(bank.ledgerId, ledger.id))
        .where(
          and(
            eq(ledger.accountId, accountId),
            lte(journals.postingDate, to),
            isNotNull(journals.postedAt),
          ),
        );
      const { balance, ...bookAmounts } = book;
      const bankUnmatched = summarize(statement);
      const ledgerUnmatched = summarize(bookAmounts);
      return {
        rows: rows
          .slice(0, pageSize)
          .map(
            ({
              finance_bank_transactions: entry,
              finance_journals: journal,
            }) => ({
              id: entry.id,
              accountId: entry.accountId,
              transactionDate: entry.transactionDate,
              reference: entry.reference,
              direction: entry.direction,
              amount: entry.amount,
              ledgerId: entry.ledgerId,
              journalNumber: journal ? journalNumber(journal.sequence) : null,
              postingDate: journal?.postingDate ?? null,
              matchedAt: entry.matchedAt?.toISOString() ?? null,
              rowVersion: entry.rowVersion,
            }),
          ),
        hasNext: rows.length > pageSize,
        bankUnmatched,
        ledgerUnmatched,
        ledgerBalance: balance,
        difference: (
          BigInt(bankUnmatched.net) - BigInt(ledgerUnmatched.net)
        ).toString(),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function saveFinanceBankTransaction(
  ctx: ExecutionContext,
  body: unknown,
) {
  return approvalWrite(ctx, "finance.bank.register", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeBankSave.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.bank.register",
      input.requestId,
      input,
      async () => {
        await readBankAccount(tx, input.accountId, true);
        const { accountId, transactionDate, reference, direction, amount } =
          input;
        const [saved] = await tx
          .insert(bank)
          .values({ accountId, transactionDate, reference, direction, amount })
          .onConflictDoNothing({
            target: [bank.accountId, bank.transactionDate, bank.reference],
          })
          .returning({ id: bank.id });
        if (!saved)
          throw new ApiError(
            409,
            "DUPLICATE_BANK_REFERENCE",
            "같은 계정과 거래일에 이미 등록한 참조번호입니다.",
          );
        return saved;
      },
      ["accountId", "transactionDate", "reference", "direction", "amount"],
    );
  });
}

export async function findFinanceBankCandidates(
  ctx: ExecutionContext,
  query: unknown,
): Promise<FinanceBankCandidates> {
  return db.transaction(
    async (tx) => {
      authorize(ctx, await approvalActor(tx, ctx));
      const { id, page } = z
        .object({ id: z.uuid(), page: pageNumber })
        .parse(query);
      const [entry] = await tx.select().from(bank).where(eq(bank.id, id));
      if (!entry) throw unavailable();
      await readBankAccount(tx, entry.accountId);
      if (entry.ledgerId) return { rows: [], hasNext: false };
      const amountColumn =
        entry.direction === "DEPOSIT" ? ledger.debit : ledger.credit;
      const rows = await tx
        .select({
          id: ledger.id,
          sequence: journals.sequence,
          postingDate: journals.postingDate,
          description: journals.description,
          ordinal: ledger.ordinal,
          debit: ledger.debit,
          credit: ledger.credit,
        })
        .from(ledger)
        .innerJoin(journals, eq(ledger.journalId, journals.id))
        .leftJoin(bank, eq(bank.ledgerId, ledger.id))
        .where(
          and(
            eq(ledger.accountId, entry.accountId),
            eq(amountColumn, entry.amount),
            isNull(bank.id),
            isNotNull(journals.postedAt),
          ),
        )
        .orderBy(
          sql`abs(${journals.postingDate} - ${entry.transactionDate}::date)`,
          desc(journals.sequence),
          ledger.ordinal,
        )
        .limit(pageSize + 1)
        .offset((page - 1) * pageSize);
      return {
        rows: rows.slice(0, pageSize).map(({ sequence, ...row }) => ({
          ...row,
          number: journalNumber(sequence),
        })),
        hasNext: rows.length > pageSize,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function matchFinanceBankTransaction(
  ctx: ExecutionContext,
  body: unknown,
) {
  return approvalWrite(ctx, "finance.bank.match", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeBankMatch.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.bank.match",
      input.requestId,
      input,
      async () => {
        const [entry] = await tx
          .select()
          .from(bank)
          .where(eq(bank.id, input.id))
          .for("update");
        if (!entry) throw unavailable();
        if (entry.ledgerId) throw linked();
        if (entry.rowVersion !== input.rowVersion) throw conflict();
        await readBankAccount(tx, entry.accountId);
        const [line] = await tx
          .select({
            id: ledger.id,
            accountId: ledger.accountId,
            debit: ledger.debit,
            credit: ledger.credit,
          })
          .from(ledger)
          .innerJoin(journals, eq(ledger.journalId, journals.id))
          .where(
            and(eq(ledger.id, input.ledgerId), isNotNull(journals.postedAt)),
          )
          .for("update", { of: ledger });
        if (
          !line ||
          line.accountId !== entry.accountId ||
          (entry.direction === "DEPOSIT" ? line.debit : line.credit) !==
            entry.amount
        )
          throw new ApiError(
            422,
            "VALIDATION",
            "은행 거래의 계정, 입출금 방향, 금액과 일치하는 전기 원장 행을 선택하세요.",
          );
        const [used] = await tx
          .select({ id: bank.id })
          .from(bank)
          .where(eq(bank.ledgerId, line.id));
        if (used) throw linked();
        const [matched] = await tx
          .update(bank)
          .set({
            ledgerId: line.id,
            matchedBy: actor.id,
            matchedAt: new Date(),
            rowVersion: entry.rowVersion + 1,
          })
          .where(eq(bank.id, entry.id))
          .returning({ id: bank.id, rowVersion: bank.rowVersion });
        return matched;
      },
      ["ledgerId", "matchedBy", "matchedAt"],
    );
  });
}
