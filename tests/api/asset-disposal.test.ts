import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { assetCommand } from "../../packages/contracts/assets";
import { type FinanceLine } from "../../packages/contracts/finance";
import { api, type Client, db } from "./harness";
import { timeRequest } from "./time-fixtures";
import {
  assetFixture,
  assetView,
  writeAsset,
  checkAssetCommand,
  vatCode,
} from "./fixtures/assets";
import { expectInvalid, reused } from "./fixtures/finance";

const { users, acct, accountIds } = assetFixture("disposal");
let ctx: Client, closer: Client, staff: Client, classId: string;
const tag = "API73";
beforeAll(async () => {
  ctx = users.manager.client;
  closer = users.second.client;
  staff = await api.as("purchase-user");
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
async function acquire(code: string, residual = "10000", date = "2007-03-01") {
  const asset = await writeAsset(ctx, {
    type: "acquire",
    requestId: randomUUID(),
    code: tag + "-" + code,
    name: "가상 처분 " + code,
    classId,
    acquired: date,
    available: date,
    cost: "100000",
    residual,
    cashAccount: acct("1010"),
  });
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
  const { rows } = await db.query<{
    accountId: string;
    debit: string;
    credit: string;
  }>(
    'select account_id as "accountId",debit,credit from finance_ledger_entries where journal_id=$1',
    [journalId],
  );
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

async function disposalRows(ids: string[]) {
  return (
    await db.query(
      `select asset_id as "assetId",kind,journal_id as "journalId",carrying_value as "carryingValue",gain_loss as "gainLoss",
      proceeds,vat_amount as "vatAmount" from asset_disposals where asset_id=any($1)`,
      [ids],
    )
  ).rows;
}

// dispose에는 배열과 default가 없다. vatAmount와 vatAccount는 생략할 수 있고 reference만 trim한다.
it.each(["SALE", "SCRAP"] as const)(
  "처분 %s의 원장과 재전송을 검증한다",
  async (kind) => {
    const assetId = await acquire(kind);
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
      code: "VERSION_CONFLICT",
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
      attempts.map(({ actor, payload }) =>
        writeAsset(actor, payload, "dispose-" + kind),
      ),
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

    const storedRows = await disposalRows([assetId]);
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

    const saved = { id: assetId, journalId: stored.journalId };
    await checkAssetCommand(
      winnerIndex === 0 ? users.manager.actor : users.second.actor,
      winner.payload,
      saved,
    );
    await expect(
      writeAsset(winner.actor, {
        ...winner.payload,
        reference: " " + winner.payload.reference + " ",
      }),
    ).resolves.toEqual({ id: assetId, journalId: stored.journalId });
    await expect(
      writeAsset(winner.actor, { ...winner.payload, vatAccount: null }),
    ).rejects.toMatchObject(reused);
    await expect(
      writeAsset(winner.actor, { ...winner.payload, vatAmount: "0" }),
    ).rejects.toMatchObject(reused);
    const bad = { ...winner.payload, vatAmount: null };
    await expectInvalid(writeAsset(winner.actor, bad), assetCommand, bad);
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
      (await assetView(ctx, "1")).assets.find((asset) => asset.id === assetId),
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

  expect(await disposalRows([breakeven, fullyDepreciated])).toEqual(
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

  const vat = z.object({ id: z.uuid() }).parse(
    await timeRequest(ctx, "/api/finance/accounts", {
      requestId: randomUUID(),
      code: vatCode,
      name: "가상 처분 부가세 예수금",
      type: "LIABILITY",
      active: true,
    }),
  );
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

  const [stored] = await disposalRows([assetId]);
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

  const period = z.strictObject({ id: z.uuid(), rowVersion: z.number().int() });
  const reviewed = period.parse(
    await timeRequest(ctx, "/api/finance/periods", {
      month,
      requestId: randomUUID(),
    }),
  );
  const closed = period.parse(
    await timeRequest(closer, "/api/finance/periods/close", {
      month,
      rowVersion: reviewed.rowVersion,
      requestId: randomUUID(),
    }),
  );
  expect(closed).toEqual({
    id: reviewed.id,
    rowVersion: reviewed.rowVersion + 1,
  });
  const state = async () => ({
    asset: (await db.query("select * from fixed_assets where id=$1", [assetId]))
      .rows,
    charges: (
      await db.query("select * from asset_charges where asset_id=$1", [assetId])
    ).rows,
    report: await timeRequest(
      ctx,
      "/api/finance/reports?from=2007-05-01&to=2007-06-30",
    ),
  });
  const failed = async () =>
    (
      await db.query(
        "select count(*)::int as n from audit_events where actor_id=$1 and action='assets.dispose' and outcome='FAILED'",
        [users.manager.actor],
      )
    ).rows[0].n;
  const before = await state(),
    count = await failed();
  const rejected = disposal(assetId, "SALE", { date: "2007-06-10" });
  for (let i = 0; i < 2; i++) {
    await expect(writeAsset(ctx, rejected)).rejects.toMatchObject({
      status: 409,
      code: "PERIOD_CLOSED",
    });
  }
  expect(await disposalRows([assetId])).toEqual([]);
  expect(await state()).toEqual(before);
  const commands = await db.query(
    "select idempotency_key from command_results where actor_id=$1 and operation='assets.dispose' and idempotency_key=$2",
    [users.manager.actor, rejected.requestId],
  );
  expect(commands.rows).toEqual([]);
  expect(await failed()).toBe(count + 2);
});
