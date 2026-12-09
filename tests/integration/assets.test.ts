import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, it, expect } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../packages/server/db";
import { appUsers, commandResults } from "../../packages/server/db/schema";
import { resolveActorContext } from "../../packages/server/auth/context";
import { assetView, writeAsset } from "../../packages/server/assets/service";
import {
  assetCharges,
  assetClasses,
  fixedAssets,
} from "../../packages/server/assets/tables";
import {
  financeJournals,
  financeLedgerEntries,
} from "../../packages/server/finance/tables";
const actor = randomUUID(),
  tag = actor.slice(0, 8);
let assetId = "",
  classId = "";
const journalIds: string[] = [];
beforeAll(async () => {
  await db.insert(appUsers).values({
    id: actor,
    issuer: "asset-test",
    subject: tag,
    roleCode: "FINANCE_MANAGER",
    dataScope: "ALL",
  });
});
afterAll(async () => {
  await db.transaction(async (tx) => {
    if (assetId) {
      const charges = await tx
        .select()
        .from(assetCharges)
        .where(eq(assetCharges.assetId, assetId));
      for (const c of charges) if (c.journalId) journalIds.push(c.journalId);
      await tx.delete(assetCharges).where(eq(assetCharges.assetId, assetId));
      await tx.delete(fixedAssets).where(eq(fixedAssets.id, assetId));
    }
    if (classId)
      await tx.delete(assetClasses).where(eq(assetClasses.id, classId));
    if (journalIds.length) {
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, journalIds));
      await tx
        .delete(financeJournals)
        .where(inArray(financeJournals.id, journalIds));
    }
    await tx.delete(commandResults).where(eq(commandResults.actorId, actor));
    await tx.delete(appUsers).where(eq(appUsers.id, actor));
  });
});
it("취득과 상각은 원장에 한 번만 전기하고 세 회차 후 잔존가액과 일치한다", async () => {
  const ctx = await resolveActorContext(actor);
  const v = await assetView(ctx, 1),
    account = (code: string) => v.accounts.find((a) => a.code === code)!.id;
  const c = await writeAsset(ctx, {
    type: "class",
    requestId: randomUUID(),
    code: "C" + tag,
    name: "가상 검사장비",
    months: 3,
    assetAccount: account("1500"),
    expenseAccount: account("5200"),
    accumulatedAccount: account("1510"),
  });
  classId = c.id;
  const cmd = {
    type: "acquire",
    requestId: randomUUID(),
    code: "A" + tag,
    name: "가상 치수검사기",
    classId: c.id,
    acquired: "2025-01-01",
    available: "2025-01-19",
    cost: "10001",
    residual: "1",
    cashAccount: account("1010"),
  };
  assetId = (await writeAsset(ctx, cmd)).id;
  expect((await writeAsset(ctx, cmd)).id).toBe(assetId);
  const [asset] = await db
    .select()
    .from(fixedAssets)
    .where(eq(fixedAssets.id, assetId));
  journalIds.push(asset.acquisitionJournalId);
  for (let period = 1; period <= 3; period++) {
    const d = {
      type: "depreciate",
      requestId: randomUUID(),
      assetId,
      expectedPeriod: period,
    };
    const charge = await writeAsset(ctx, d);
    expect((await writeAsset(ctx, d)).id).toBe(charge.id);
    await expect(
      writeAsset(ctx, { ...d, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
  }
  const after = await assetView(ctx, 1);
  expect(after.assets.find((a) => a.id === assetId)).toMatchObject({
    bookValue: "1",
    posted: 3,
    nextDate: null,
  });
  expect(
    after.charges.filter((c) => c.assetId === assetId).map((c) => c.amount),
  ).toEqual(["3333", "3333", "3334"]);
  const js = await db
    .select()
    .from(financeLedgerEntries)
    .where(
      inArray(financeLedgerEntries.journalId, [
        asset.acquisitionJournalId,
        ...after.charges
          .filter((c) => c.assetId === assetId)
          .map((c) => c.journalId!),
      ]),
    );
  expect(js).toHaveLength(8);
  await db.update(appUsers).set({ active: 0 }).where(eq(appUsers.id, actor));
  await expect(assetView(ctx, 1)).rejects.toMatchObject({ status: 403 });
});
