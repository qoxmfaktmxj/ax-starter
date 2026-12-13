import { randomUUID } from "node:crypto";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  assetCommand,
  disposalInput,
  type AssetView,
} from "../../contracts/assets";
import type { FinanceLine } from "../../contracts/finance";
import { depreciationThrough, depreciationDate } from "../../core/assets";
import { businessDate } from "../../core/time-zone";
import type { ExecutionContext } from "../../core/authz";
import { db } from "../db";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import {
  postFinanceSource,
  financeSourceAccounts,
  createPostedJournal,
  journalNumber,
  assertInventoryAccountsUnrestricted,
} from "../finance/service";
import { financeAccounts, financeJournals } from "../finance/tables";
import { assertFinancePostingOpen } from "../finance/posting-period";
import {
  fixedAssets,
  assetCharges,
  assetClasses,
  assetDisposals,
} from "./tables";

function authorize(
  ctx: ExecutionContext,
  actor: Awaited<ReturnType<typeof approvalActor>>,
) {
  requireGrant(ctx, actor, "assets.manage");
  if (ctx.dataScope !== "ALL" || actor.dataScope !== "ALL")
    throw new ApiError(
      403,
      "FORBIDDEN",
      "전사 고정자산 관리 권한이 필요합니다.",
    );
}
const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
export async function assetView(
  ctx: ExecutionContext,
  rawPage: unknown,
): Promise<AssetView> {
  const page = z.coerce
    .number()
    .int()
    .min(1)
    .max(100000)
    .parse(rawPage ?? 1);
  return db.transaction(
    async (tx) => {
      authorize(ctx, await approvalActor(tx, ctx));
      const classes = await tx
        .select()
        .from(assetClasses)
        .orderBy(asc(assetClasses.code));
      const raw = await tx
        .select({
          asset: fixedAssets,
          className: assetClasses.name,
          disposal: assetDisposals,
          journalSequence: financeJournals.sequence,
        })
        .from(fixedAssets)
        .innerJoin(assetClasses, eq(fixedAssets.classId, assetClasses.id))
        .leftJoin(assetDisposals, eq(assetDisposals.assetId, fixedAssets.id))
        .leftJoin(
          financeJournals,
          eq(financeJournals.id, assetDisposals.journalId),
        )
        .orderBy(desc(fixedAssets.acquired), asc(fixedAssets.code))
        .limit(26)
        .offset((page - 1) * 25);
      const assets = raw
        .slice(0, 25)
        .map(({ asset, className, disposal, journalSequence }) => ({
          ...asset,
          className,
          disposal: disposal
            ? {
                ...disposal,
                journalNo:
                  journalSequence !== null
                    ? journalNumber(journalSequence)
                    : null,
              }
            : null,
          bookValue: disposal
            ? "0"
            : (
                BigInt(asset.cost) -
                depreciationThrough(
                  asset.cost,
                  asset.residual,
                  asset.months,
                  asset.posted,
                )
              ).toString(),
          nextDate:
            !disposal && asset.posted < asset.months
              ? depreciationDate(asset.available, asset.posted + 1)
              : null,
        }));
      const charges = assets.length
        ? await tx
            .select()
            .from(assetCharges)
            .where(
              inArray(
                assetCharges.assetId,
                assets.map((a) => a.id),
              ),
            )
            .orderBy(assetCharges.assetId, assetCharges.period)
        : [];
      return {
        classes,
        accounts: await financeSourceAccounts(tx),
        assets,
        charges,
        page,
        hasNext: raw.length > 25,
        today: businessDate(new Date()),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function writeAsset(ctx: ExecutionContext, body: unknown) {
  const input = assetCommand.parse(body);
  const operation = "assets." + input.type;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    authorize(ctx, actor);
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        if (input.type === "class") {
          const values = {
            code: input.code,
            name: input.name,
            months: input.months,
            assetAccount: input.assetAccount,
            expenseAccount: input.expenseAccount,
            accumulatedAccount: input.accumulatedAccount,
          };
          const accounts = await financeSourceAccounts(tx);
          if (
            !accounts.some(
              (a) => a.id === values.assetAccount && a.type === "ASSET",
            ) ||
            !accounts.some(
              (a) => a.id === values.accumulatedAccount && a.type === "ASSET",
            ) ||
            values.assetAccount === values.accumulatedAccount ||
            !accounts.some(
              (a) => a.id === values.expenseAccount && a.type === "EXPENSE",
            )
          )
            throw invalid("자산, 감가상각비와 상각누계액 계정을 확인하세요.");
          const [row] = await tx
            .insert(assetClasses)
            .values(values)
            .onConflictDoNothing()
            .returning({ id: assetClasses.id });
          if (!row)
            throw new ApiError(
              409,
              "DUPLICATE",
              "이미 등록된 자산분류 코드입니다.",
            );
          return row;
        }
        if (input.type === "acquire") {
          const today = businessDate(new Date());
          if (
            input.acquired > today ||
            input.available < input.acquired ||
            BigInt(input.cost) <= 0n ||
            BigInt(input.residual) > BigInt(input.cost)
          )
            throw invalid(
              "취득일, 사용 시작일, 취득가액과 잔존가액을 확인하세요.",
            );
          const [category] = await tx
            .select()
            .from(assetClasses)
            .where(eq(assetClasses.id, input.classId))
            .for("share");
          if (!category) throw invalid("자산분류를 확인하세요.");
          const accounts = await financeSourceAccounts(tx);
          if (
            !accounts.some(
              (a) => a.id === input.cashAccount && a.type === "ASSET",
            ) ||
            [category.assetAccount, category.accumulatedAccount].includes(
              input.cashAccount,
            )
          )
            throw invalid("지급 자산 계정을 확인하세요.");
          const id = randomUUID();
          const journal = await postFinanceSource(tx, ctx, {
            kind: "ASSET_ACQUISITION",
            id,
            description: input.name + " 취득",
            postingDate: input.acquired,
            amount: input.cost,
            debitAccountId: category.assetAccount,
            creditAccountId: input.cashAccount,
          });
          const [row] = await tx
            .insert(fixedAssets)
            .values({
              id,
              code: input.code,
              name: input.name,
              classId: category.id,
              acquired: input.acquired,
              available: input.available,
              cost: input.cost,
              residual: input.residual,
              months: category.months,
              posted: 0,
              acquisitionJournalId: journal.id,
            })
            .onConflictDoNothing()
            .returning({ id: fixedAssets.id });
          if (!row)
            throw new ApiError(
              409,
              "DUPLICATE",
              "이미 등록된 자산 코드입니다.",
            );
          return row;
        }
        const [asset] = await tx
          .select()
          .from(fixedAssets)
          .where(eq(fixedAssets.id, input.assetId))
          .for("update");
        if (!asset)
          throw new ApiError(404, "NOT_FOUND", "자산을 찾을 수 없습니다.");
        const [disposed] = await tx
          .select({ id: assetDisposals.assetId })
          .from(assetDisposals)
          .where(eq(assetDisposals.assetId, asset.id));
        if (disposed)
          throw new ApiError(409, "ASSET_DISPOSED", "이미 처분한 자산입니다.");
        if (input.type === "dispose") return disposeAsset(tx, asset, input);
        const period = asset.posted + 1;
        if (input.expectedPeriod !== period || period > asset.months)
          throw new ApiError(
            409,
            "CONFLICT",
            "상각 회차가 바뀌었습니다. 다시 조회하세요.",
          );
        const date = depreciationDate(asset.available, period);
        if (date > businessDate(new Date()))
          throw invalid("상각 예정일에 도달한 회차만 전기할 수 있습니다.");
        const amount = (
          depreciationThrough(
            asset.cost,
            asset.residual,
            asset.months,
            period,
          ) -
          depreciationThrough(
            asset.cost,
            asset.residual,
            asset.months,
            period - 1,
          )
        ).toString();
        const [category] = await tx
          .select()
          .from(assetClasses)
          .where(eq(assetClasses.id, asset.classId));
        const id = randomUUID();
        await assertFinancePostingOpen(tx, date);
        const journal =
          amount === "0"
            ? null
            : await postFinanceSource(tx, ctx, {
                kind: "ASSET_DEPRECIATION",
                id,
                description: asset.name + " 감가상각 " + period,
                postingDate: date,
                amount,
                debitAccountId: category.expenseAccount,
                creditAccountId: category.accumulatedAccount,
              });
        await tx.insert(assetCharges).values({
          id,
          assetId: asset.id,
          period,
          date,
          amount,
          journalId: journal?.id ?? null,
        });
        await tx
          .update(fixedAssets)
          .set({ posted: period })
          .where(eq(fixedAssets.id, asset.id));
        return { id };
      },
      [input.type],
    );
  });
}

async function disposeAsset(
  tx: ApprovalTx,
  asset: typeof fixedAssets.$inferSelect,
  input: z.infer<typeof disposalInput>,
) {
  if (asset.posted !== input.expectedPosted)
    throw new ApiError(
      409,
      "VERSION_CONFLICT",
      "상각 회차가 바뀌었습니다. 다시 조회하세요.",
    );
  const latest = asset.posted
    ? depreciationDate(asset.available, asset.posted)
    : asset.acquired;
  if (input.date < latest || input.date > businessDate(new Date()))
    throw invalid(
      "처분일은 취득일 및 마지막 상각일 이후부터 오늘까지 입력하세요.",
    );
  if (
    asset.posted < asset.months &&
    depreciationDate(asset.available, asset.posted + 1) <= input.date
  )
    throw invalid("처분일까지 도래한 월말 상각을 먼저 전기하세요.");
  const proceeds = BigInt(input.proceeds);
  const vat = BigInt(input.vatAmount ?? "0");
  const deposit = proceeds + vat;
  if (
    vat > 0n !== Boolean(input.vatAccount) ||
    (input.kind === "SCRAP" && vat !== 0n) ||
    deposit.toString().length > 16
  )
    throw invalid("매각 부가세와 부채 계정, 총 입금액을 확인하세요.");
  if (
    input.kind === "SALE"
      ? proceeds <= 0n || !input.bankAccount
      : proceeds !== 0n || input.bankAccount !== null
  )
    throw invalid("매각 대금과 입금 계정을 확인하세요. 폐기 대금은 0원입니다.");
  const accumulated = depreciationThrough(
    asset.cost,
    asset.residual,
    asset.months,
    asset.posted,
  );
  const carryingValue = BigInt(asset.cost) - accumulated;
  const gainLoss = proceeds - carryingValue;
  if ((gainLoss !== 0n) !== Boolean(input.gainLossAccount))
    throw invalid("처분손익에 해당하는 계정을 선택하세요.");
  await assertFinancePostingOpen(tx, input.date);
  const [category] = await tx
    .select()
    .from(assetClasses)
    .where(eq(assetClasses.id, asset.classId));
  const ids = [
    category.assetAccount,
    category.accumulatedAccount,
    ...(input.bankAccount ? [input.bankAccount] : []),
    ...(input.gainLossAccount ? [input.gainLossAccount] : []),
    ...(input.vatAccount ? [input.vatAccount] : []),
  ];
  if (new Set(ids).size !== ids.length)
    throw invalid("처분 계정은 서로 달라야 합니다.");
  const accounts = await tx
    .select()
    .from(financeAccounts)
    .where(inArray(financeAccounts.id, ids))
    .orderBy(financeAccounts.id)
    .for("share");
  await assertInventoryAccountsUnrestricted(tx, ids);
  const account = (id: string | null) =>
    accounts.find((a) => a.id === id && a.active);
  if (
    account(category.assetAccount)?.type !== "ASSET" ||
    account(category.accumulatedAccount)?.type !== "ASSET" ||
    (input.bankAccount && !account(input.bankAccount)?.isBank) ||
    (input.vatAccount &&
      (account(input.vatAccount)?.type !== "LIABILITY" ||
        account(input.vatAccount)?.code === "2100")) ||
    (input.gainLossAccount &&
      account(input.gainLossAccount)?.type !==
        (gainLoss > 0n ? "INCOME" : "EXPENSE"))
  )
    throw invalid("처분 계정의 분류와 사용 상태를 확인하세요.");
  const lines: FinanceLine[] = [
    { accountId: category.assetAccount, debit: "0", credit: asset.cost },
  ];
  if (accumulated)
    lines.push({
      accountId: category.accumulatedAccount,
      debit: accumulated.toString(),
      credit: "0",
    });
  if (input.bankAccount)
    lines.push({
      accountId: input.bankAccount,
      debit: deposit.toString(),
      credit: "0",
    });
  if (input.gainLossAccount)
    lines.push({
      accountId: input.gainLossAccount,
      debit: gainLoss < 0n ? (-gainLoss).toString() : "0",
      credit: gainLoss > 0n ? gainLoss.toString() : "0",
    });
  if (input.vatAccount)
    lines.push({
      accountId: input.vatAccount,
      credit: vat.toString(),
      debit: "0",
    });
  const journal = await createPostedJournal(
    tx,
    {
      id: randomUUID(),
      postingDate: input.date,
      description:
        asset.code +
        " / " +
        (input.kind === "SALE" ? "고정자산 매각" : "고정자산 폐기"),
    },
    lines,
  );
  await tx.insert(assetDisposals).values({
    assetId: asset.id,
    date: input.date,
    kind: input.kind,
    proceeds: input.proceeds,
    vatAmount: vat.toString(),
    carryingValue: carryingValue.toString(),
    gainLoss: gainLoss.toString(),
    reference: input.reference,
    journalId: journal.id,
  });
  return { id: asset.id, journalId: journal.id };
}
