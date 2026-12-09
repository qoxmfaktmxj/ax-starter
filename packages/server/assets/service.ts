import { randomUUID } from "node:crypto";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { assetCommand, type AssetView } from "../../contracts/assets";
import { depreciationThrough, depreciationDate } from "../../core/assets";
import { seoulDate } from "../../core/attendance";
import type { ExecutionContext } from "../../core/authz";
import { db } from "../db";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { postFinanceSource, financeSourceAccounts } from "../finance/service";
import { assertFinancePostingOpen } from "../finance/posting-period";
import { fixedAssets, assetCharges, assetClasses } from "./tables";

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
        .select({ asset: fixedAssets, className: assetClasses.name })
        .from(fixedAssets)
        .innerJoin(assetClasses, eq(fixedAssets.classId, assetClasses.id))
        .orderBy(desc(fixedAssets.acquired), asc(fixedAssets.code))
        .limit(26)
        .offset((page - 1) * 25);
      const assets = raw.slice(0, 25).map(({ asset, className }) => ({
        ...asset,
        className,
        bookValue: (
          BigInt(asset.cost) -
          depreciationThrough(
            asset.cost,
            asset.residual,
            asset.months,
            asset.posted,
          )
        ).toString(),
        nextDate:
          asset.posted < asset.months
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
        today: seoulDate(new Date()),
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
          const today = seoulDate(new Date());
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
        const period = asset.posted + 1;
        if (input.expectedPeriod !== period || period > asset.months)
          throw new ApiError(
            409,
            "CONFLICT",
            "상각 회차가 바뀌었습니다. 다시 조회하세요.",
          );
        const date = depreciationDate(asset.available, period);
        if (date > seoulDate(new Date()))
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
