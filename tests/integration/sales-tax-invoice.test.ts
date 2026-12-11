import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
} from "../../packages/server/db/schema";
import { issueFinanceCredit } from "../../packages/server/finance/credits";
import {
  closeFinancePeriod,
  reviewFinancePeriod,
} from "../../packages/server/finance/periods";
import { postFinanceSource } from "../../packages/server/finance/service";
import {
  financeCustomerCredits,
  financeJournals,
  financeLedgerEntries,
  financeOpenItems,
  financePeriods,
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
import { salesTaxInvoices } from "../../packages/server/sales/tax-invoice-tables";
import {
  applySalesTaxInvoiceCommand,
  salesTaxInvoiceWorkspace,
} from "../../packages/server/sales/tax-invoices";

const orgId = "11111111-1111-4111-8111-111111111111";
const outside = "22222222-2222-4222-8222-222222222222";
const financeManager = "b39fe2e5-d523-4a11-95e0-d748e089de01";
const financeCloser = "b39fe2e5-d523-4a11-95e0-d748e089de04";
const seller = randomUUID(),
  foreign = randomUUID(),
  visitor = randomUUID();
const actors = [seller, foreign, visitor];
const itemId = randomUUID(),
  warehouseId = randomUUID();
const tag = randomUUID().slice(0, 8).toUpperCase();
const salesIds: string[] = [],
  journalIds: string[] = [],
  entries: string[] = [],
  returnIds: string[] = [],
  returnLineIds: string[] = [],
  creditIds: string[] = [],
  periodIds: string[] = [];
let customerId = "";
const buyer = {
  registrationNo: "1234567890",
  name: "가상 매입 법인",
  representative: "가상 대표",
  address: "가상시 가상로 1",
};

beforeAll(async () => {
  await db.insert(appUsers).values(
    actors.map((id) => ({
      id,
      issuer: "sales-tax-invoice-test",
      subject: id,
      orgId: id === foreign ? outside : orgId,
      roleCode: id === visitor ? "PURCHASER" : "SALES_MANAGER",
      dataScope: "ORG",
    })),
  );
  await db
    .insert(manufacturingItems)
    .values({ id: itemId, orgId, code: tag, name: "가상 과세품", unit: "EA" });
  await db
    .insert(manufacturingWarehouses)
    .values({ id: warehouseId, orgId, code: tag, name: "가상 과세 창고" });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    if (salesIds.length) {
      await tx
        .delete(salesTaxInvoices)
        .where(
          and(
            inArray(salesTaxInvoices.invoiceId, salesIds),
            isNotNull(salesTaxInvoices.originalId),
          ),
        );
      await tx
        .delete(salesTaxInvoices)
        .where(inArray(salesTaxInvoices.invoiceId, salesIds));
    }
    if (periodIds.length)
      await tx
        .delete(financePeriods)
        .where(inArray(financePeriods.id, periodIds));
    if (creditIds.length)
      await tx
        .delete(financeCustomerCredits)
        .where(inArray(financeCustomerCredits.id, creditIds));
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
    if (salesIds.length)
      await tx
        .delete(financeOpenItems)
        .where(inArray(financeOpenItems.id, salesIds));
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
    if (customerId)
      await tx.delete(salesCustomers).where(eq(salesCustomers.id, customerId));
    await tx
      .delete(manufacturingItems)
      .where(eq(manufacturingItems.id, itemId));
    await tx
      .delete(manufacturingWarehouses)
      .where(eq(manufacturingWarehouses.id, warehouseId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
  });
});

it("청구 세금계산서와 환입, 계약 해제, 착오 정정 수정분을 청구와 크레딧에 대사한다", async () => {
  const ctx = await resolveActorContext(seller);
  const outsider = await resolveActorContext(foreign);
  const denied = await resolveActorContext(visitor);
  const finance = await resolveActorContext(financeManager);
  const closer = await resolveActorContext(financeCloser);
  const [customer] = await db
    .insert(salesCustomers)
    .values({ orgId, code: tag, name: "가상 과세 고객", createdBy: seller })
    .returning();
  customerId = customer.id;
  const lines = [
    {
      itemId,
      code: tag,
      name: "가상 과세품",
      unit: "EA",
      quantity: "2",
      unitPrice: "105",
    },
  ];
  const row = {
    orgId,
    customerId,
    customerName: customer.name,
    title: "가상 과세 거래 " + tag,
    lines,
    total: "210",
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
    postFinanceSource(tx, ctx, {
      kind: "SALES_INVOICE",
      id: bill.id,
      postingDate: "2009-02-01",
      description: "가상 과세 청구 " + tag,
      partyId: customerId,
      partyName: customer.name,
      reference: "SI-TAX-" + tag,
      amount: "210",
    }),
  );
  journalIds.push(bill.id);

  const create = {
    action: "create",
    requestId: randomUUID(),
    orgId,
    invoiceId: bill.id,
    issueDate: "2009-02-01",
    buyer,
  };
  await expect(salesTaxInvoiceWorkspace(denied, {})).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    applySalesTaxInvoiceCommand(denied, create),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    salesTaxInvoiceWorkspace(outsider, { orgId }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    applySalesTaxInvoiceCommand(outsider, create),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    applySalesTaxInvoiceCommand(ctx, { ...create, invoiceId: delivery.id }),
  ).rejects.toMatchObject({ status: 404 });

  const original = await applySalesTaxInvoiceCommand(ctx, create);
  expect(await applySalesTaxInvoiceCommand(ctx, create)).toEqual(original);
  await expect(
    applySalesTaxInvoiceCommand(ctx, { ...create, issueDate: "2009-02-02" }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  await expect(
    applySalesTaxInvoiceCommand(ctx, { ...create, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });

  const read = async (query: object = {}) =>
    salesTaxInvoiceWorkspace(ctx, { orgId, ...query });
  const invoiceRow = async (query: object = {}) =>
    (await read(query)).invoices.find((value) => value.invoiceId === bill.id);
  const taxRow = async (id: string) =>
    (await read()).taxInvoices.find((value) => value.id === id);
  expect(await taxRow(original.id)).toMatchObject({
    status: "DRAFT",
    supplyAmount: "210",
    vatAmount: "21",
    totalAmount: "231",
    issueDate: "2009-02-01",
    buyer,
    approvalNo: "",
    rowVersion: 1,
  });
  expect(await invoiceRow()).toMatchObject({
    status: "MISSING",
    draftCount: 1,
    expectedSupply: "210",
    expectedVat: "21",
  });

  const amendReturn = {
    action: "amend",
    requestId: randomUUID(),
    orgId,
    originalId: original.id,
    reason: "CONTRACT_CANCEL",
    issueDate: "2009-02-03",
  };
  await expect(
    applySalesTaxInvoiceCommand(ctx, amendReturn),
  ).rejects.toMatchObject({ status: 409 });

  const issue = {
    action: "issue",
    requestId: randomUUID(),
    orgId,
    id: original.id,
    rowVersion: 2,
  };
  await expect(applySalesTaxInvoiceCommand(ctx, issue)).rejects.toMatchObject({
    status: 409,
    code: "VERSION_CONFLICT",
  });
  await applySalesTaxInvoiceCommand(ctx, {
    ...issue,
    requestId: randomUUID(),
    rowVersion: 1,
  });
  expect(await invoiceRow()).toMatchObject({
    status: "MATCHED",
    issuedSupply: "210",
    issuedVat: "21",
    draftCount: 0,
  });

  const [issueEntry] = await db
    .insert(stockEntries)
    .values({ orgId, kind: "SALES_ISSUE", salesDeliveryId: delivery.id })
    .returning();
  const [physical] = await db
    .insert(stockEntries)
    .values({ orgId, kind: "SALES_RETURN" })
    .returning();
  entries.push(issueEntry.id, physical.id);
  const [movement] = await db
    .insert(stockMovements)
    .values({ entryId: issueEntry.id, itemId, warehouseId, quantity: "-2" })
    .returning();
  await db
    .insert(stockMovements)
    .values({ entryId: physical.id, itemId, warehouseId, quantity: "1" });
  const [returned] = await db
    .insert(salesReturns)
    .values({
      orgId,
      warehouseId,
      deliveryId: delivery.id,
      stockEntryId: physical.id,
      reason: "가상 환입",
      createdBy: seller,
      createdAt: new Date("2009-02-03T00:00:00Z"),
    })
    .returning();
  returnIds.push(returned.id);
  const [returnLine] = await db
    .insert(salesReturnLines)
    .values({
      returnId: returned.id,
      itemId,
      originalMovementId: movement.id,
      invoiceId: bill.id,
      quantity: "1",
    })
    .returning();
  returnLineIds.push(returnLine.id);
  const credit = await issueFinanceCredit(finance, {
    returnLineId: returnLine.id,
    quantity: "1",
    requestId: randomUUID(),
    postingDate: "2009-02-03",
    description: "가상 환입 크레딧",
  });
  creditIds.push(credit.id);
  journalIds.push(credit.id);
  expect(credit.amount).toBe("105");

  expect(await invoiceRow({ mismatch: "1" })).toMatchObject({
    status: "MISMATCH",
    creditedSupply: "105",
    expectedSupply: "105",
    expectedVat: "11",
    supplyDifference: "105",
    vatDifference: "10",
  });
  expect((await read()).credits).toContainEqual({
    id: credit.id,
    invoiceId: bill.id,
    amount: "105",
    postingDate: "2009-02-03",
    linkedTaxInvoiceId: null,
  });

  const returnAmendment = {
    ...amendReturn,
    requestId: randomUUID(),
    reason: "RETURN",
    creditId: credit.id,
  };
  const minus = await applySalesTaxInvoiceCommand(ctx, returnAmendment);
  expect(await taxRow(minus.id)).toMatchObject({
    originalId: original.id,
    originalIssueDate: "2009-02-01",
    reason: "RETURN",
    creditId: credit.id,
    status: "DRAFT",
    supplyAmount: "-105",
    vatAmount: "-10",
    totalAmount: "-115",
    buyer,
  });
  await expect(
    applySalesTaxInvoiceCommand(ctx, {
      ...returnAmendment,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(await invoiceRow()).toMatchObject({
    status: "MISMATCH",
    draftCount: 1,
  });
  await applySalesTaxInvoiceCommand(ctx, {
    action: "issue",
    requestId: randomUUID(),
    orgId,
    id: minus.id,
    rowVersion: 1,
  });
  expect(await invoiceRow()).toMatchObject({
    status: "MATCHED",
    issuedSupply: "105",
    issuedVat: "11",
    supplyDifference: "0",
    vatDifference: "0",
  });
  expect(
    (await read({ mismatch: "1" })).invoices.some(
      (value) => value.invoiceId === bill.id,
    ),
  ).toBe(false);

  await expect(
    applySalesTaxInvoiceCommand(ctx, {
      action: "cancel",
      requestId: randomUUID(),
      orgId,
      id: original.id,
      rowVersion: 2,
    }),
  ).rejects.toMatchObject({ status: 409 });
  for (const supplyAmount of ["106", "-106"])
    await expect(
      applySalesTaxInvoiceCommand(ctx, {
        ...amendReturn,
        requestId: randomUUID(),
        reason: "PRICE_CHANGE",
        supplyAmount,
      }),
    ).rejects.toMatchObject({ status: 422 });

  await applySalesTaxInvoiceCommand(ctx, {
    action: "transmit",
    requestId: randomUUID(),
    orgId,
    id: minus.id,
    rowVersion: 2,
    approvalNo: "20090203-10000000-00000001",
  });
  expect(await taxRow(minus.id)).toMatchObject({
    status: "TRANSMITTED",
    approvalNo: "20090203-10000000-00000001",
    rowVersion: 3,
  });
  await expect(
    applySalesTaxInvoiceCommand(ctx, {
      action: "cancel",
      requestId: randomUUID(),
      orgId,
      id: minus.id,
      rowVersion: 3,
    }),
  ).rejects.toMatchObject({ status: 409 });

  const month = "2009-03";
  const reviewed = await reviewFinancePeriod(finance, {
    month,
    requestId: randomUUID(),
  });
  periodIds.push(reviewed.id);
  await closeFinancePeriod(closer, {
    month,
    rowVersion: reviewed.rowVersion,
    requestId: randomUUID(),
  });
  await expect(
    applySalesTaxInvoiceCommand(ctx, {
      ...amendReturn,
      requestId: randomUUID(),
      issueDate: "2009-03-05",
    }),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  const cancelContract = await applySalesTaxInvoiceCommand(ctx, {
    ...amendReturn,
    requestId: randomUUID(),
    issueDate: "2009-04-01",
  });
  expect(await taxRow(cancelContract.id)).toMatchObject({
    reason: "CONTRACT_CANCEL",
    supplyAmount: "-105",
    vatAmount: "-11",
    totalAmount: "-116",
  });
  await applySalesTaxInvoiceCommand(ctx, {
    action: "cancel",
    requestId: randomUUID(),
    orgId,
    id: cancelContract.id,
    rowVersion: 1,
  });
  expect(await taxRow(cancelContract.id)).toMatchObject({
    status: "CANCELLED",
    rowVersion: 2,
  });

  const corrected = { ...buyer, registrationNo: "1234567891" };
  const correction = await applySalesTaxInvoiceCommand(ctx, {
    action: "amend",
    requestId: randomUUID(),
    orgId,
    originalId: original.id,
    reason: "ERROR_CORRECTION",
    buyer: corrected,
  });
  const pair = (await read()).taxInvoices.filter(
    (value) => value.reason === "ERROR_CORRECTION",
  );
  expect(pair.map((value) => value.id)).toContain(correction.id);
  expect(
    pair
      .map(({ supplyAmount, vatAmount, issueDate, buyer: party }) => ({
        supplyAmount,
        vatAmount,
        issueDate,
        registrationNo: party.registrationNo,
      }))
      .sort((a, b) => Number(a.supplyAmount) - Number(b.supplyAmount)),
  ).toEqual([
    {
      supplyAmount: "-105",
      vatAmount: "-11",
      issueDate: "2009-02-01",
      registrationNo: "1234567890",
    },
    {
      supplyAmount: "105",
      vatAmount: "11",
      issueDate: "2009-02-01",
      registrationNo: "1234567891",
    },
  ]);

  const audits = await db
    .select({ action: auditEvents.action, outcome: auditEvents.outcome })
    .from(auditEvents)
    .where(eq(auditEvents.actorId, seller));
  expect(audits).toEqual(
    expect.arrayContaining([
      { action: "sales.taxInvoice.create", outcome: "SUCCESS" },
      { action: "sales.taxInvoice.amend", outcome: "SUCCESS" },
      { action: "sales.taxInvoice.issue", outcome: "FAILED" },
      { action: "sales.taxInvoice.transmit", outcome: "SUCCESS" },
      { action: "sales.taxInvoice.cancel", outcome: "SUCCESS" },
    ]),
  );
});
