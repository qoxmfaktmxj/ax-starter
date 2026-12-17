import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { assetCommand } from "../../packages/contracts/assets";
import { api, db, RawBody } from "./harness";
import {
  assetFixture,
  assetRequest,
  assetView,
  checkAssetCommand,
  denied,
  invalid,
  writeAsset,
} from "./fixtures/assets";
import { expectInvalid, reused } from "./fixtures/finance";

const { users, acct } = assetFixture("assets");
it("출처, 인증과 입력 검증을 거쳐 전사 고정자산 권한을 확인한다", async () => {
  const anon = api.anonymous();
  await expect(assetView(anon)).rejects.toMatchObject({ status: 401 });
  await expect(
    assetRequest(
      anon,
      "",
      {},
      { origin: "https://invalid.example", "content-type": "text/plain" },
    ),
  ).rejects.toMatchObject(denied);
  await expect(
    assetRequest(anon, "", {}, { "content-type": "text/plain" }),
  ).rejects.toMatchObject({ ...invalid, message: "JSON 요청이 필요합니다" });
  await expect(writeAsset(anon, {})).rejects.toMatchObject({ status: 401 });
  const limited = users.second.client;
  await expect(assetView(limited, "0")).rejects.toMatchObject({
    ...invalid,
    body: { issues: expect.any(Array) },
  });
  await expect(assetView(limited)).rejects.toMatchObject({
    ...denied,
    message: "전사 고정자산 관리 권한이 필요합니다.",
  });
  await expectInvalid(
    writeAsset(limited, new RawBody("{")),
    assetCommand,
    null,
  );
  await expect(
    assetView(users.manager.client, "100000"),
  ).resolves.toMatchObject({
    page: 100000,
    hasNext: false,
    assets: [],
    charges: [],
  });
  const missing = {
    type: "depreciate",
    requestId: randomUUID(),
    assetId: randomUUID(),
    expectedPeriod: 1,
  };
  await expect(writeAsset(limited, missing)).rejects.toMatchObject(denied);
  await expect(writeAsset(users.manager.client, missing)).rejects.toMatchObject(
    { status: 404, code: "NOT_FOUND" },
  );
});

// 분류, 취득, 상각에는 optional, default와 배열이 없다. 분류와 취득의 코드, 이름만 trim한다.
it("취득과 상각은 원장에 한 번만 전기하고 세 회차 후 잔존가액과 일치한다", async () => {
  const { client: ctx, actor } = users.manager;
  const category = {
    type: "class",
    requestId: randomUUID(),
    code: "C-API73",
    name: "가상 검사장비",
    months: 3,
    assetAccount: acct("1500"),
    expenseAccount: acct("5200"),
    accumulatedAccount: acct("1510"),
  };
  await expect(
    writeAsset(ctx, { ...category, assetAccount: category.accumulatedAccount }),
  ).rejects.toMatchObject(invalid);
  const created = await writeAsset(ctx, category);
  await expect(
    writeAsset(ctx, {
      ...category,
      code: " " + category.code + " ",
      name: " " + category.name + " ",
    }),
  ).resolves.toEqual(created);
  await expect(
    writeAsset(ctx, { ...category, months: 4 }),
  ).rejects.toMatchObject(reused);
  await expect(
    writeAsset(ctx, { ...category, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409, code: "DUPLICATE" });
  await checkAssetCommand(actor, category, created);
  const cmd = {
    type: "acquire",
    requestId: randomUUID(),
    code: "API73-MEASURE",
    name: "가상 치수검사기",
    classId: created.id,
    acquired: "2025-01-01",
    available: "2025-01-19",
    cost: "10001",
    residual: "1",
    cashAccount: acct("1010"),
  };
  const bad = { ...cmd, cost: "001" };
  await expectInvalid(writeAsset(ctx, bad), assetCommand, bad);
  await expect(
    writeAsset(ctx, { ...cmd, residual: "10002" }),
  ).rejects.toMatchObject(invalid);
  await expect(
    writeAsset(ctx, { ...cmd, cashAccount: category.assetAccount }),
  ).rejects.toMatchObject(invalid);
  const acquired = await writeAsset(ctx, cmd);
  const assetId = acquired.id;
  await expect(
    writeAsset(ctx, {
      ...cmd,
      name: " " + cmd.name + " ",
      code: " " + cmd.code + " ",
    }),
  ).resolves.toEqual(acquired);
  await expect(
    writeAsset(ctx, { ...cmd, residual: "2" }),
  ).rejects.toMatchObject(reused);
  await expect(
    writeAsset(ctx, { ...cmd, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409, code: "DUPLICATE" });
  await checkAssetCommand(actor, cmd, acquired);
  const initial = (await assetView(ctx)).assets.find(
    (row) => row.id === assetId,
  )!;
  expect(initial).toMatchObject({
    acquisitionJournalId: assetId,
    posted: 0,
    nextDate: "2025-01-31",
    bookValue: "10001",
  });
  for (let period = 1; period <= 3; period++) {
    const dep = {
      type: "depreciate",
      requestId: randomUUID(),
      assetId,
      expectedPeriod: period,
    };
    const [charge, replay] = await Promise.all([
      writeAsset(ctx, dep),
      writeAsset(ctx, dep),
    ]);
    expect(replay).toEqual(charge);
    await expect(
      writeAsset(ctx, { ...dep, expectedPeriod: period + 1 }),
    ).rejects.toMatchObject(reused);
    await expect(
      writeAsset(ctx, { ...dep, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409, code: "CONFLICT" });
    await checkAssetCommand(actor, dep, charge);
  }
  const after = await assetView(ctx, "1");
  expect(after.assets.find((row) => row.id === assetId)).toMatchObject({
    bookValue: "1",
    posted: 3,
    nextDate: null,
  });
  const charges = after.charges.filter((c) => c.assetId === assetId);
  expect(charges.map((c) => [c.period, c.date, c.amount])).toEqual([
    [1, "2025-01-31", "3333"],
    [2, "2025-02-28", "3333"],
    [3, "2025-03-31", "3334"],
  ]);
  const ledger = await db.query(
    `select journal_id,account_id,debit,credit from finance_ledger_entries where journal_id=any($1) order by ordinal`,
    [[initial.acquisitionJournalId, ...charges.map((c) => c.journalId)]],
  );
  expect(ledger.rows).toHaveLength(8);
  for (const [journalId, amount, debit, credit] of [
    [
      initial.acquisitionJournalId,
      cmd.cost,
      category.assetAccount,
      cmd.cashAccount,
    ],
    ...charges.map((c) => [
      c.journalId,
      c.amount,
      category.expenseAccount,
      category.accumulatedAccount,
    ]),
  ]) {
    expect(ledger.rows.filter((row) => row.journal_id === journalId)).toEqual([
      { journal_id: journalId, account_id: debit, debit: amount, credit: "0" },
      { journal_id: journalId, account_id: credit, debit: "0", credit: amount },
    ]);
  }
  await db.query("update app_users set active=0 where id=$1", [actor]);
  await expect(assetView(ctx)).rejects.toMatchObject(denied);
  await expect(writeAsset(ctx, cmd)).rejects.toMatchObject(denied);
});
