import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  allocateFinanceCredit,
  issueFinanceCredit,
  readFinanceCredits,
  refundFinanceCredit,
} from "../../packages/server/finance/credits";
import {
  closeFinancePeriod,
  reviewFinancePeriod,
} from "../../packages/server/finance/periods";
import { postFinanceSource } from "../../packages/server/finance/service";
import {
  financeOpenItemList,
  settleFinanceItem,
} from "../../packages/server/finance/settlements";
import {
  financeAccounts,
  financeCreditApplications,
  financeCustomerCredits,
  financeJournals,
  financeLedgerEntries,
  financeOpenItems,
  financePeriods,
  financeSettlements,
} from "../../packages/server/finance/tables";
import {
  manufacturingItems,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../../packages/server/manufacturing/tables";
import {
  salesReturnLines,
  salesReturns,
} from "../../packages/server/sales/return-tables";
import {
  salesCustomers,
  salesDocuments,
} from "../../packages/server/sales/tables";

const manager = "b39fe2e5-d523-4a11-95e0-d748e089de01";
const peer = "b39fe2e5-d523-4a11-95e0-d748e089de04";
const seller = "b39fe2e5-d523-4a11-95e0-d748e089de03";
const orgId = "11111111-1111-4111-8111-111111111111";
const itemId = randomUUID(),
  warehouseId = randomUUID();
const tag = randomUUID().slice(0, 8);
const salesIds: string[] = [],
  journalIds: string[] = [],
  customerIds: string[] = [],
  entries: string[] = [];
const returnIds: string[] = [],
  returnLineIds: string[] = [],
  creditIds: string[] = [],
  periodIds: string[] = [];

afterAll(async () => {
  await db.transaction(async (tx) => {
    if (periodIds.length)
      await tx
        .delete(financePeriods)
        .where(inArray(financePeriods.id, periodIds));
    if (creditIds.length) {
      await tx
        .delete(financeCreditApplications)
        .where(inArray(financeCreditApplications.creditId, creditIds));
      await tx
        .delete(financeCustomerCredits)
        .where(inArray(financeCustomerCredits.id, creditIds));
    }
    if (returnLineIds.length)
      await tx
        .delete(salesReturnLines)
        .where(inArray(salesReturnLines.id, returnLineIds));
    if (returnIds.length)
      await tx.delete(salesReturns).where(inArray(salesReturns.id, returnIds));
    if (entries.length) {
      await tx
        .delete(stockMovements)
        .where(inArray(stockMovements.entryId, entries));
      await tx.delete(stockEntries).where(inArray(stockEntries.id, entries));
    }
    if (salesIds.length) {
      await tx
        .delete(financeSettlements)
        .where(inArray(financeSettlements.itemId, salesIds));
      await tx
        .delete(financeOpenItems)
        .where(inArray(financeOpenItems.id, salesIds));
    }
    if (journalIds.length) {
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, journalIds));
      await tx
        .delete(financeJournals)
        .where(inArray(financeJournals.id, journalIds));
    }
    for (const id of [...salesIds].reverse())
      await tx.delete(salesDocuments).where(eq(salesDocuments.id, id));
    if (customerIds.length)
      await tx
        .delete(salesCustomers)
        .where(inArray(salesCustomers.id, customerIds));
    await tx
      .delete(manufacturingItems)
      .where(eq(manufacturingItems.id, itemId));
    await tx
      .delete(manufacturingWarehouses)
      .where(eq(manufacturingWarehouses.id, warehouseId));
  });
});

it("물리 반품의 매출채권 크레딧을 배부하고 은행 환불까지 원장과 대사한다", async () => {
  const ctx = await resolveActorContext(manager);
  const other = await resolveActorContext(peer);
  const salesActor = await resolveActorContext(seller);
  const [bank] = await db
    .select()
    .from(financeAccounts)
    .where(eq(financeAccounts.code, "1010"));
  const [ar] = await db
    .select()
    .from(financeAccounts)
    .where(eq(financeAccounts.code, "1100"));
  const [income] = await db
    .select()
    .from(financeAccounts)
    .where(eq(financeAccounts.code, "4100"));
  await db
    .insert(manufacturingItems)
    .values({ id: itemId, orgId, code: tag, name: "가상 반품품", unit: "EA" });
  await db
    .insert(manufacturingWarehouses)
    .values({ id: warehouseId, orgId, code: tag, name: "가상 반품 창고" });
  const customer = async (suffix: string) => {
    const [row] = await db
      .insert(salesCustomers)
      .values({
        orgId,
        code: tag + suffix,
        name: "가상 고객 " + suffix,
        createdBy: seller,
      })
      .returning();
    customerIds.push(row.id);
    return row;
  };
  const firstCustomer = await customer("A");
  const secondCustomer = await customer("B");
  async function invoice(
    party: typeof firstCustomer,
    amount: string,
    ref: string,
  ) {
    const quantity = (BigInt(amount) / 100n).toString();
    const lines = [
      {
        itemId,
        code: tag,
        name: "가상 반품품",
        unit: "EA",
        quantity,
        unitPrice: "100",
      },
    ];
    const row = {
      orgId,
      customerId: party.id,
      customerName: party.name,
      title: ref,
      lines,
      total: amount,
      createdBy: seller,
    };
    const [lead] = await db
      .insert(salesDocuments)
      .values({ ...row, kind: "opportunity" })
      .returning();
    const [quote] = await db
      .insert(salesDocuments)
      .values({ ...row, kind: "quotation", sourceId: lead.id })
      .returning();
    const [order] = await db
      .insert(salesDocuments)
      .values({ ...row, kind: "order", sourceId: quote.id })
      .returning();
    const [delivery] = await db
      .insert(salesDocuments)
      .values({ ...row, kind: "delivery", sourceId: order.id, warehouseId })
      .returning();
    const [bill] = await db
      .insert(salesDocuments)
      .values({ ...row, kind: "invoice", sourceId: delivery.id, warehouseId })
      .returning();
    salesIds.push(lead.id, quote.id, order.id, delivery.id, bill.id);
    await db.transaction((tx) =>
      postFinanceSource(tx, salesActor, {
        kind: "SALES_INVOICE",
        id: bill.id,
        postingDate: "2004-02-01",
        description: ref,
        partyId: party.id,
        partyName: party.name,
        reference: ref,
        amount,
      }),
    );
    journalIds.push(bill.id);
    return { id: bill.id, delivery: delivery.id };
  }
  const source = await invoice(firstCustomer, "1000", "INV-ORIGINAL-" + tag);
  const target = await invoice(firstCustomer, "500", "INV-SECOND-" + tag);
  const forbidden = await invoice(secondCustomer, "300", "INV-FOREIGN-" + tag);
  const receipt = await settleFinanceItem(ctx, {
    id: source.id,
    rowVersion: 1,
    requestId: randomUUID(),
    postingDate: "2004-02-02",
    amount: "950",
    description: "가상 실제 수납",
  });
  journalIds.push(receipt.id);

  const [issue] = await db
    .insert(stockEntries)
    .values({ orgId, kind: "SALES_ISSUE", salesDeliveryId: source.delivery })
    .returning();
  const [physical] = await db
    .insert(stockEntries)
    .values({ orgId, kind: "SALES_RETURN" })
    .returning();
  entries.push(issue.id, physical.id);
  const [movement] = await db
    .insert(stockMovements)
    .values({ entryId: issue.id, itemId, warehouseId, quantity: "-10" })
    .returning();
  await db
    .insert(stockMovements)
    .values({ entryId: physical.id, itemId, warehouseId, quantity: "5" });
  const [returned] = await db
    .insert(salesReturns)
    .values({
      orgId,
      warehouseId,
      deliveryId: source.delivery,
      stockEntryId: physical.id,
      reason: "가상 반품",
      createdBy: seller,
      createdAt: new Date("2004-02-03T00:00:00Z"),
    })
    .returning();
  returnIds.push(returned.id);
  const [billedLine, nonBilled] = await db
    .insert(salesReturnLines)
    .values([
      {
        returnId: returned.id,
        itemId,
        originalMovementId: movement.id,
        invoiceId: source.id,
        quantity: "4",
      },
      {
        returnId: returned.id,
        itemId,
        originalMovementId: movement.id,
        quantity: "1",
      },
    ])
    .returning();
  returnLineIds.push(billedLine.id, nonBilled.id);
  const input = {
    returnLineId: billedLine.id,
    quantity: "4",
    requestId: randomUUID(),
    postingDate: "2004-02-03",
    description: "가상 매출 환입",
  };
  await expect(issueFinanceCredit(salesActor, input)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    issueFinanceCredit(ctx, { ...input, returnLineId: nonBilled.id }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    issueFinanceCredit(ctx, { ...input, quantity: "5" }),
  ).rejects.toMatchObject({ status: 422 });
  expect((await readFinanceCredits(ctx)).sources).toContainEqual(
    expect.objectContaining({
      id: billedLine.id,
      remainingQuantity: "4",
      unitPrice: "100",
    }),
  );

  const submissions = [
    { actor: ctx, body: input },
    { actor: other, body: { ...input, requestId: randomUUID() } },
  ];
  const issued = await Promise.allSettled(
    submissions.map(({ actor, body }) => issueFinanceCredit(actor, body)),
  );
  expect(issued.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  const winnerIndex = issued.findIndex(({ status }) => status === "fulfilled");
  const winner = issued[winnerIndex];
  if (winner.status !== "fulfilled") throw Error("크레딧 미발행");
  const credit = winner.value;
  creditIds.push(credit.id);
  journalIds.push(credit.id);
  expect(
    await issueFinanceCredit(
      submissions[winnerIndex].actor,
      submissions[winnerIndex].body,
    ),
  ).toEqual(credit);
  expect(credit.amount).toBe("400");
  const journal = async (id: string) =>
    db
      .select({
        accountId: financeLedgerEntries.accountId,
        debit: financeLedgerEntries.debit,
        credit: financeLedgerEntries.credit,
      })
      .from(financeLedgerEntries)
      .where(eq(financeLedgerEntries.journalId, id))
      .orderBy(financeLedgerEntries.ordinal);
  expect(await journal(credit.id)).toEqual([
    { accountId: income.id, debit: "400", credit: "0" },
    { accountId: ar.id, debit: "0", credit: "400" },
  ]);
  const distribution = {
    id: credit.id,
    rowVersion: 1,
    invoiceId: source.id,
    invoiceRowVersion: 2,
    requestId: randomUUID(),
    postingDate: "2004-03-01",
    amount: "50",
  };
  await expect(
    allocateFinanceCredit(ctx, {
      ...distribution,
      invoiceId: forbidden.id,
      invoiceRowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 404 });
  const first = await allocateFinanceCredit(ctx, distribution);
  expect(await allocateFinanceCredit(ctx, distribution)).toEqual(first);
  const second = await allocateFinanceCredit(ctx, {
    ...distribution,
    rowVersion: 2,
    invoiceId: target.id,
    invoiceRowVersion: 1,
    requestId: randomUUID(),
    amount: "200",
  });
  expect(second.id).not.toBe(first.id);
  expect((await financeOpenItemList(ctx, { side: "AR" })).rows).toContainEqual(
    expect.objectContaining({
      id: source.id,
      paid: "950",
      credited: "50",
      balance: "0",
    }),
  );
  await expect(
    settleFinanceItem(ctx, {
      id: source.id,
      rowVersion: 3,
      requestId: randomUUID(),
      postingDate: "2004-03-01",
      amount: "1",
      description: "초과 수납 검사",
    }),
  ).rejects.toMatchObject({ status: 422 });

  const month = "2004-04";
  const reviewed = await reviewFinancePeriod(ctx, {
    month,
    requestId: randomUUID(),
  });
  periodIds.push(reviewed.id);
  await closeFinancePeriod(other, {
    month,
    rowVersion: reviewed.rowVersion,
    requestId: randomUUID(),
  });
  const refund = {
    id: credit.id,
    rowVersion: 3,
    amount: "150",
    bankAccountId: bank.id,
    postingDate: "2004-04-02",
    requestId: randomUUID(),
    description: "가상 은행 환불",
  };
  await expect(refundFinanceCredit(ctx, refund)).rejects.toMatchObject({
    code: "PERIOD_CLOSED",
  });
  await expect(
    allocateFinanceCredit(ctx, {
      ...distribution,
      postingDate: refund.postingDate,
      rowVersion: 3,
      invoiceId: target.id,
      invoiceRowVersion: 2,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  const refundOpen = { ...refund, postingDate: "2004-05-02" };
  const refunds = [
    { actor: ctx, body: refundOpen },
    { actor: other, body: { ...refundOpen, requestId: randomUUID() } },
  ];
  const attempts = await Promise.allSettled(
    refunds.map(({ actor, body }) => refundFinanceCredit(actor, body)),
  );
  expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(
    1,
  );
  expect(attempts.find(({ status }) => status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const refundIndex = attempts.findIndex(
    ({ status }) => status === "fulfilled",
  );
  const accepted = attempts[refundIndex];
  if (accepted.status !== "fulfilled") throw Error("환불 전표 누락");
  const paid = accepted.value;
  journalIds.push(paid.id);
  expect(
    await refundFinanceCredit(
      refunds[refundIndex].actor,
      refunds[refundIndex].body,
    ),
  ).toEqual(paid);
  expect(await journal(paid.id)).toEqual([
    { accountId: ar.id, debit: "150", credit: "0" },
    { accountId: bank.id, debit: "0", credit: "150" },
  ]);
  const evidence = await readFinanceCredits(ctx);
  expect(evidence.credits).toContainEqual(
    expect.objectContaining({
      id: credit.id,
      allocated: "250",
      refunded: "150",
      balance: "0",
    }),
  );
  expect(evidence.invoices).toContainEqual(
    expect.objectContaining({
      id: target.id,
      paid: "0",
      credited: "200",
      balance: "300",
    }),
  );
  expect(evidence.reconciliationDifference).toBe("0");
  expect(
    await db
      .select()
      .from(stockMovements)
      .where(eq(stockMovements.itemId, itemId)),
  ).toHaveLength(2);
});
