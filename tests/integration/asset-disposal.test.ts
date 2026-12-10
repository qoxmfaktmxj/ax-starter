import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { FinanceLine } from "../../packages/contracts/finance";
import { assetView, writeAsset } from "../../packages/server/assets/service";
import {
  assetCharges,
  assetClasses,
  assetDisposals,
  fixedAssets,
} from "../../packages/server/assets/tables";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import { auditEvents, commandResults } from "../../packages/server/db/schema";
import {
  closeFinancePeriod,
  reviewFinancePeriod,
} from "../../packages/server/finance/periods";
import {
  financeReports,
  saveFinanceAccount,
} from "../../packages/server/finance/service";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
  financePeriods,
} from "../../packages/server/finance/tables";

const financeId = "b39fe2e5-d523-4a11-95e0-d748e089de01";
const closerId = "b39fe2e5-d523-4a11-95e0-d748e089de04";
const staffId = "55555555-5555-4555-8555-555555555555";
const tag = randomUUID().slice(0, 8);
const assetIds: string[] = [];
const periodIds: string[] = [];
const accountIds: string[] = [];
let ctx: Awaited<ReturnType<typeof resolveActorContext>>;
let closer: typeof ctx;
let classId: string;
let accounts: Awaited<ReturnType<typeof assetView>>["accounts"];

function acct(code: string) {
  const account = accounts.find((row) => row.code === code);
  if (!account) throw Error("검사 계정 없음: " + code);
  return account.id;
}

beforeAll(async () => {
  ctx = await resolveActorContext(financeId);
  closer = await resolveActorContext(closerId);
  accounts = (await assetView(ctx, 1)).accounts;
  const category = await writeAsset(ctx, {
    type: "class",
    requestId: randomUUID(),
    code: "DIS-" + tag,
    name: "가상 장비 분류",
    months: 2,
    assetAccount: acct("1500"),
    expenseAccount: acct("5200"),
    accumulatedAccount: acct("1510"),
  });
  classId = category.id;
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const journals: string[] = [];
    if (periodIds.length)
      await tx
        .delete(financePeriods)
        .where(inArray(financePeriods.id, periodIds));
    for (const id of assetIds) {
      const [asset] = await tx
        .select()
        .from(fixedAssets)
        .where(eq(fixedAssets.id, id));
      journals.push(asset.acquisitionJournalId);
      const charges = await tx
        .delete(assetCharges)
        .where(eq(assetCharges.assetId, id))
        .returning();
      for (const charge of charges)
        if (charge.journalId) journals.push(charge.journalId);
      const disposals = await tx
        .delete(assetDisposals)
        .where(eq(assetDisposals.assetId, id))
        .returning();
      journals.push(...disposals.map(({ journalId }) => journalId));
      await tx.delete(fixedAssets).where(eq(fixedAssets.id, id));
    }
    if (classId)
      await tx.delete(assetClasses).where(eq(assetClasses.id, classId));
    if (journals.length) {
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, journals));
      await tx
        .delete(financeJournals)
        .where(inArray(financeJournals.id, journals));
    }
    if (accountIds.length)
      await tx
        .delete(financeAccounts)
        .where(inArray(financeAccounts.id, accountIds));
  });
});

async function acquire(code: string, residual = "10000", date = "2007-03-01") {
  const asset = await writeAsset(ctx, {
    type: "acquire",
    requestId: randomUUID(),
    code: code + tag,
    name: "가상 처분 " + code,
    classId,
    acquired: date,
    available: date,
    cost: "100000",
    residual,
    cashAccount: acct("1010"),
  });
  assetIds.push(asset.id);
  return asset.id;
}

async function depreciate(assetId: string, expectedPeriod: number) {
  return writeAsset(ctx, {
    type: "depreciate",
    requestId: randomUUID(),
    assetId,
    expectedPeriod,
  });
}

function disposal(
  assetId: string,
  kind: "SALE" | "SCRAP",
  extras: Record<string, unknown> = {},
) {
  return {
    type: "dispose",
    assetId,
    kind,
    date: "2007-04-10",
    expectedPosted: 1,
    proceeds: kind === "SALE" ? "70000" : "0",
    bankAccount: kind === "SALE" ? acct("1010") : null,
    gainLossAccount: acct(kind === "SALE" ? "4100" : "5300"),
    reference: "가상 증빙 " + tag,
    requestId: randomUUID(),
    ...extras,
  };
}

async function expectLedger(journalId: string, values: FinanceLine[]) {
  const rows = await db
    .select({
      accountId: financeLedgerEntries.accountId,
      debit: financeLedgerEntries.debit,
      credit: financeLedgerEntries.credit,
    })
    .from(financeLedgerEntries)
    .where(eq(financeLedgerEntries.journalId, journalId));
  expect(rows).toHaveLength(values.length);
  expect(rows).toEqual(expect.arrayContaining(values));
  expect(
    rows.reduce((sum, row) => sum + BigInt(row.debit) - BigInt(row.credit), 0n),
  ).toBe(0n);
}

const debit = (code: string, amount: string): FinanceLine => ({
  accountId: acct(code),
  debit: amount,
  credit: "0",
});
const credit = (code: string, amount: string): FinanceLine => ({
  accountId: acct(code),
  debit: "0",
  credit: amount,
});

it.each(["SALE", "SCRAP"] as const)(
  "처분 %s의 원장과 재전송을 검증한다",
  async (kind) => {
    const assetId = await acquire(kind);
    const staff = await resolveActorContext(staffId);
    const beforeDepreciation = disposal(assetId, kind, { expectedPosted: 0 });
    await expect(writeAsset(staff, beforeDepreciation)).rejects.toMatchObject({
      status: 403,
    });
    await expect(writeAsset(ctx, beforeDepreciation)).rejects.toMatchObject({
      status: 422,
    });
    await depreciate(assetId, 1);
    await expect(writeAsset(ctx, beforeDepreciation)).rejects.toMatchObject({
      status: 409,
    });
    const post = disposal(assetId, kind);
    await expect(
      writeAsset(ctx, {
        ...post,
        requestId: randomUUID(),
        gainLossAccount: acct("1010"),
      }),
    ).rejects.toMatchObject({ status: 422 });
    if (kind === "SALE")
      await expect(
        writeAsset(ctx, {
          ...post,
          requestId: randomUUID(),
          bankAccount: acct("1100"),
        }),
      ).rejects.toMatchObject({ status: 422 });

    const attempts = [
      { actor: ctx, payload: post },
      { actor: closer, payload: { ...post, requestId: randomUUID() } },
    ];
    const results = await Promise.allSettled(
      attempts.map(({ actor, payload }) => writeAsset(actor, payload)),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === "rejected"),
    ).toMatchObject({ reason: { status: 409, code: "ASSET_DISPOSED" } });
    const winnerIndex = results.findIndex(
      (result) => result.status === "fulfilled",
    );
    const winner = attempts[winnerIndex];
    const storedRows = await db
      .select()
      .from(assetDisposals)
      .where(eq(assetDisposals.assetId, assetId));
    expect(storedRows).toHaveLength(1);
    const [stored] = storedRows;
    expect(stored).toMatchObject({
      carryingValue: "55000",
      gainLoss: kind === "SALE" ? "15000" : "-55000",
      kind,
    });
    expect(await writeAsset(winner.actor, winner.payload)).toEqual({
      id: assetId,
      journalId: stored.journalId,
    });
    expect(results[winnerIndex]).toMatchObject({
      value: { id: assetId, journalId: stored.journalId },
    });
    const counters =
      kind === "SALE"
        ? [debit("1010", "70000"), credit("4100", "15000")]
        : [debit("5300", "55000")];
    await expectLedger(stored.journalId, [
      credit("1500", "100000"),
      debit("1510", "45000"),
      ...counters,
    ]);
    await expect(depreciate(assetId, 2)).rejects.toMatchObject({
      status: 409,
      code: "ASSET_DISPOSED",
    });
    expect(
      (await assetView(ctx, 1)).assets.find((asset) => asset.id === assetId),
    ).toMatchObject({
      bookValue: "0",
      posted: 1,
      nextDate: null,
      disposal: { kind, journalId: stored.journalId },
    });
  },
);

it("장부가 매각과 완전상각 자산 폐기에는 처분손익 행을 올리지 않는다", async () => {
  const breakeven = await acquire("EVEN");
  const monthEnd = {
    proceeds: "55000",
    gainLossAccount: null,
    date: "2007-03-31",
  };
  await expect(
    writeAsset(
      ctx,
      disposal(breakeven, "SALE", { ...monthEnd, expectedPosted: 0 }),
    ),
  ).rejects.toMatchObject({ status: 422 });
  await depreciate(breakeven, 1);
  const sold = await writeAsset(ctx, disposal(breakeven, "SALE", monthEnd));
  if (!("journalId" in sold) || typeof sold.journalId !== "string")
    throw Error("매각 전표 누락");
  await expectLedger(sold.journalId, [
    credit("1500", "100000"),
    debit("1510", "45000"),
    debit("1010", "55000"),
  ]);

  const fullyDepreciated = await acquire("ZERO", "0");
  await depreciate(fullyDepreciated, 1);
  await depreciate(fullyDepreciated, 2);
  const scrapped = await writeAsset(
    ctx,
    disposal(fullyDepreciated, "SCRAP", {
      expectedPosted: 2,
      date: "2007-05-01",
      gainLossAccount: null,
    }),
  );
  if (!("journalId" in scrapped) || typeof scrapped.journalId !== "string")
    throw Error("폐기 전표 누락");
  await expectLedger(scrapped.journalId, [
    credit("1500", "100000"),
    debit("1510", "100000"),
  ]);
  expect(
    await db
      .select()
      .from(assetDisposals)
      .where(inArray(assetDisposals.assetId, [breakeven, fullyDepreciated])),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        assetId: breakeven,
        carryingValue: "55000",
        gainLoss: "0",
      }),
      expect.objectContaining({
        assetId: fullyDepreciated,
        carryingValue: "0",
        gainLoss: "0",
      }),
    ]),
  );
});

it("부가세 포함 입금액과 순매각대금의 처분이익을 분리한다", async () => {
  const assetId = await acquire("TAXED");
  await depreciate(assetId, 1);
  const vatCode =
    BigInt("0x" + tag)
      .toString()
      .padStart(10, "0") + "07";
  const vat = await saveFinanceAccount(ctx, {
    requestId: randomUUID(),
    code: vatCode,
    name: "가상 처분 부가세 예수금",
    type: "LIABILITY",
    active: true,
  });
  accountIds.push(vat.id);
  const taxableSale = disposal(assetId, "SALE", {
    vatAmount: "7000",
    vatAccount: vat.id,
  });
  for (const vatAccount of [null, acct("5300")]) {
    await expect(
      writeAsset(ctx, { ...taxableSale, vatAccount, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 422 });
  }
  await expect(
    writeAsset(
      ctx,
      disposal(assetId, "SCRAP", { vatAmount: "7000", vatAccount: vat.id }),
    ),
  ).rejects.toMatchObject({ status: 422 });
  const posted = await writeAsset(ctx, taxableSale);
  if (!("journalId" in posted) || typeof posted.journalId !== "string")
    throw Error("과세 매각 전표 누락");
  const [stored] = await db
    .select()
    .from(assetDisposals)
    .where(eq(assetDisposals.assetId, assetId));
  expect(stored).toMatchObject({
    proceeds: "70000",
    vatAmount: "7000",
    carryingValue: "55000",
    gainLoss: "15000",
  });
  await expectLedger(posted.journalId, [
    debit("1010", "77000"),
    debit("1510", "45000"),
    credit("1500", "100000"),
    credit("4100", "15000"),
    { accountId: vat.id, debit: "0", credit: "7000" },
  ]);
  expect(await writeAsset(ctx, taxableSale)).toEqual(posted);
});

it("월마감이 처분을 차단할 때 취득/상각/원장과 요청 상태가 모두 보존된다", async () => {
  const assetId = await acquire("LOCKED", "10000", "2007-05-01");
  await depreciate(assetId, 1);
  const month = "2007-06";
  const reviewed = await reviewFinancePeriod(ctx, {
    month,
    requestId: randomUUID(),
  });
  periodIds.push(reviewed.id);
  await closeFinancePeriod(closer, {
    month,
    rowVersion: reviewed.rowVersion,
    requestId: randomUUID(),
  });
  const readAsset = () =>
    db.select().from(fixedAssets).where(eq(fixedAssets.id, assetId));
  const readCharges = () =>
    db.select().from(assetCharges).where(eq(assetCharges.assetId, assetId));
  const filter = { from: "2007-05-01", to: "2007-06-30" };
  const before = {
    asset: await readAsset(),
    charges: await readCharges(),
    report: await financeReports(ctx, filter),
  };
  const rejected = disposal(assetId, "SALE", { date: "2007-06-10" });
  const lockedActor = await resolveActorContext(financeId);
  await expect(writeAsset(lockedActor, rejected)).rejects.toMatchObject({
    status: 409,
    code: "PERIOD_CLOSED",
  });
  await expect(writeAsset(lockedActor, rejected)).rejects.toMatchObject({
    status: 409,
    code: "PERIOD_CLOSED",
  });
  expect(
    await db
      .select()
      .from(assetDisposals)
      .where(eq(assetDisposals.assetId, assetId)),
  ).toEqual([]);
  expect(await readAsset()).toEqual(before.asset);
  expect(await readCharges()).toEqual(before.charges);
  expect(await financeReports(ctx, filter)).toEqual(before.report);
  expect(
    await db
      .select()
      .from(commandResults)
      .where(
        and(
          eq(commandResults.actorId, financeId),
          eq(commandResults.operation, "assets.dispose"),
          eq(commandResults.idempotencyKey, String(rejected.requestId)),
        ),
      ),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.actorId, financeId),
          eq(auditEvents.action, "assets.dispose"),
          eq(auditEvents.outcome, "FAILED"),
          eq(auditEvents.correlationId, lockedActor.correlationId),
        ),
      ),
  ).toHaveLength(2);
});
