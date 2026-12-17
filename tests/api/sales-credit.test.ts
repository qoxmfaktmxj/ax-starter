import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  financeAllocateCredit,
  financeIssueCredit,
  financeRefundCredit,
  financeSettle,
} from "../../packages/contracts/finance";
import { api, db, type Client } from "./harness";
import {
  accountId,
  expectCommand,
  expectInvalid,
  financeFixture,
  reviewFinancePeriod,
  closeFinancePeriod,
  reused,
} from "./fixtures/finance";
import {
  assertKeys,
  financeRequest,
  issued,
  saved,
  journalResult,
  ledgerRows,
  FinanceFlow,
} from "./fixtures/finance-flow";

const { org, users, journals: journalIds } = financeFixture("period");
const settleFinanceItem = async (c: Client, body: unknown) =>
  journalResult.parse(await financeRequest(c, "/settlements", body));
const itemView = journalResult.extend({
  side: z.enum(["AR", "AP"]),
  reference: z.string(),
  partyName: z.string(),
  postingDate: z.iso.date(),
  amount: z.string(),
  paid: z.string(),
  credited: z.string(),
  balance: z.string(),
  rowVersion: z.int(),
});
const openItems = z.strictObject({
  rows: z.array(itemView),
  hasNext: z.boolean(),
});
const origin = {
  invoiceId: z.uuid(),
  returnNumber: z.string(),
  invoiceNumber: z.string(),
  customer: z.string(),
};
const creditView = z.strictObject({
  sources: z.array(
    saved.extend({
      ...origin,
      itemCode: z.string(),
      itemName: z.string(),
      remainingQuantity: z.string(),
      unitPrice: z.string(),
      earliestDate: z.iso.date(),
    }),
  ),
  credits: z.array(
    issued.extend({
      ...origin,
      returnLineId: z.uuid(),
      customerId: z.uuid(),
      postingDate: z.iso.date(),
      quantity: z.string(),
      allocated: z.string(),
      refunded: z.string(),
      balance: z.string(),
      rowVersion: z.int(),
    }),
  ),
  invoices: z.array(itemView.extend({ customerId: z.uuid() })),
  banks: z.array(saved.extend({ code: z.string(), name: z.string() })),
  receivableTotal: z.string(),
  creditTotal: z.string(),
  netReceivable: z.string(),
  ledgerReceivable: z.string(),
  reconciliationDifference: z.string(),
});
const financeOpenItemList = async (c: Client, filter: Record<string, string>) =>
  openItems.parse(
    await financeRequest(c, "/open-items?" + new URLSearchParams(filter)),
  );
const readFinanceCredits = async (c: Client) =>
  creditView.parse(await financeRequest(c, "/credits"));
const issueFinanceCredit = async (c: Client, body: unknown, race?: string) =>
  issued.parse(await financeRequest(c, "/credits", body, race));
const allocateFinanceCredit = async (c: Client, body: unknown) =>
  saved.parse(await financeRequest(c, "/credits/allocate", body));
const refundFinanceCredit = async (c: Client, body: unknown, race?: string) =>
  journalResult.parse(await financeRequest(c, "/credits/refund", body, race));

// 접수, 발행, 배부, 환불은 배열, optional, default 없이 동작한다. 배부를 제외한 설명은 앞뒤 공백을 제거한다.
it("물리 반품의 매출채권 크레딧을 배부하고 은행 환불까지 원장과 대사한다", async () => {
  const ctx = users.reviewer.client,
    other = users.closer.client;
  const actor = (c: Client) =>
    c === ctx ? users.reviewer.actor : users.closer.actor;
  const returnNumber = 72000001;
  await assertKeys("2004-04", [], undefined, returnNumber);
  const username = "api-credit-seller";
  const occupied = await db.query(
    `select 'login' from "user" where username=$1 or email=$2
      union all select 'actor' from app_users where issuer='local-password' and subject=$1`,
    [username, username + "@password.example.invalid"],
  );
  expect(occupied.rows).toEqual([]);
  const salesActor = await api.createUser({
    username,
    orgId: org,
    role: "SALES_MANAGER",
    dataScope: "ORG",
  });
  const seller = (
    await db.query(
      "select id from app_users where issuer='local-password' and subject=$1",
      [username],
    )
  ).rows[0].id;
  const flow = new FinanceFlow(org, seller, journalIds);
  const bank = await accountId("1010"),
    ar = await accountId("1100"),
    income = await accountId("4100");
  try {
    await expect(readFinanceCredits(salesActor)).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
    await expect(
      financeOpenItemList(users.limited.client, {}),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await flow.stock();
    const firstCustomer = await flow.customer("A"),
      secondCustomer = await flow.customer("B");
    const source = await flow.invoice(
      salesActor,
      firstCustomer,
      "1000",
      "INV-ORIGINAL",
    );
    const target = await flow.invoice(
      salesActor,
      firstCustomer,
      "500",
      "INV-SECOND",
    );
    const forbidden = await flow.invoice(
      salesActor,
      secondCustomer,
      "300",
      "INV-FOREIGN",
    );
    const receiptInput = {
      id: source.id,
      rowVersion: 1,
      requestId: randomUUID(),
      postingDate: "2004-02-02",
      amount: "950",
      description: "가상 실제 수납",
    };
    const receipt = await settleFinanceItem(ctx, receiptInput);
    journalIds.push(receipt.id);
    expect(
      await settleFinanceItem(ctx, {
        ...receiptInput,
        description: " 가상 실제 수납 ",
      }),
    ).toEqual(receipt);
    await expectCommand(
      users.reviewer.actor,
      "finance.settle",
      financeSettle.parse(receiptInput),
      receipt,
      ["settlement", "paid", "ledger"],
    );
    await expect(
      settleFinanceItem(ctx, { ...receiptInput, amount: "951" }),
    ).rejects.toMatchObject(reused);
    await expect(
      settleFinanceItem(users.limited.client, receiptInput),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    const badSettle = { ...receiptInput, amount: 950 };
    await expectInvalid(
      settleFinanceItem(ctx, badSettle),
      financeSettle,
      badSettle,
    );
    const history = await financeRequest(ctx, "/settlements?id=" + source.id);
    expect(history).toEqual([
      {
        ...receipt,
        amount: "950",
        postingDate: receiptInput.postingDate,
        description: receiptInput.description,
      },
    ]);
    await expectInvalid(
      financeRequest(ctx, "/settlements?id=bad"),
      z.uuid(),
      "bad",
    );
    const { billed, nonBilled } = await flow.returned(
      source,
      10,
      4,
      returnNumber,
    );
    const input = {
      returnLineId: billed,
      quantity: "4",
      requestId: randomUUID(),
      postingDate: "2004-02-03",
      description: "가상 매출 환입",
    };
    const badIssue = { ...input, quantity: "0" };
    await expectInvalid(
      issueFinanceCredit(ctx, badIssue),
      financeIssueCredit,
      badIssue,
    );
    await expect(issueFinanceCredit(salesActor, input)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      issueFinanceCredit(ctx, { ...input, returnLineId: nonBilled }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      issueFinanceCredit(ctx, { ...input, quantity: "5" }),
    ).rejects.toMatchObject({ status: 422 });
    expect((await readFinanceCredits(ctx)).sources).toContainEqual(
      expect.objectContaining({
        id: billed,
        remainingQuantity: "4",
        unitPrice: "100",
      }),
    );

    const submissions = [
      { actor: ctx, body: input },
      { actor: other, body: { ...input, requestId: randomUUID() } },
    ];
    const issued = await Promise.allSettled(
      submissions.map(({ actor, body }) =>
        issueFinanceCredit(actor, body, "credit-issue"),
      ),
    );
    expect(issued.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    const winnerIndex = issued.findIndex(
      ({ status }) => status === "fulfilled",
    );
    const winner = issued[winnerIndex];
    if (winner.status !== "fulfilled") throw Error("크레딧 미발행");
    const credit = winner.value;
    expect(issued.find((r) => r.status === "rejected")).toMatchObject({
      reason: { status: 422, code: "VALIDATION" },
    });
    journalIds.push(credit.id);
    expect(
      await issueFinanceCredit(submissions[winnerIndex].actor, {
        ...submissions[winnerIndex].body,
        description: " 가상 매출 환입 ",
      }),
    ).toEqual(credit);
    expect(credit.amount).toBe("400");
    const issuedBy = submissions[winnerIndex];
    await expectCommand(
      actor(issuedBy.actor),
      "finance.credit.issue",
      financeIssueCredit.parse(issuedBy.body),
      credit,
      ["returnLineId", "invoiceId", "quantity", "ledger"],
    );
    await expect(
      issueFinanceCredit(issuedBy.actor, { ...issuedBy.body, quantity: "3" }),
    ).rejects.toMatchObject(reused);
    expect(await ledgerRows(credit.id)).toEqual([
      { accountId: income, debit: "400", credit: "0" },
      { accountId: ar, debit: "0", credit: "400" },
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
    const badAllocation = { ...distribution, amount: "0" };
    await expectInvalid(
      allocateFinanceCredit(ctx, badAllocation),
      financeAllocateCredit,
      badAllocation,
    );
    await expect(
      allocateFinanceCredit(salesActor, distribution),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    const first = await allocateFinanceCredit(ctx, distribution);
    expect(await allocateFinanceCredit(ctx, distribution)).toEqual(first);
    await expectCommand(
      users.reviewer.actor,
      "finance.credit.allocate",
      financeAllocateCredit.parse(distribution),
      first,
      ["creditId", "invoiceId", "credited"],
    );
    await expect(
      allocateFinanceCredit(ctx, { ...distribution, amount: "49" }),
    ).rejects.toMatchObject(reused);
    const second = await allocateFinanceCredit(ctx, {
      ...distribution,
      rowVersion: 2,
      invoiceId: target.id,
      invoiceRowVersion: 1,
      requestId: randomUUID(),
      amount: "200",
    });
    expect(second.id).not.toBe(first.id);
    expect(
      (await financeOpenItemList(ctx, { side: "AR" })).rows,
    ).toContainEqual(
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

    await closeFinancePeriod(other, {
      month,
      rowVersion: reviewed.rowVersion,
      requestId: randomUUID(),
    });
    const refund = {
      id: credit.id,
      rowVersion: 3,
      amount: "150",
      bankAccountId: bank,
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
    const badRefund = { ...refundOpen, description: " " };
    await expectInvalid(
      refundFinanceCredit(ctx, badRefund),
      financeRefundCredit,
      badRefund,
    );
    await expect(
      refundFinanceCredit(salesActor, refundOpen),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    const refunds = [
      { actor: ctx, body: refundOpen },
      { actor: other, body: { ...refundOpen, requestId: randomUUID() } },
    ];
    const attempts = await Promise.allSettled(
      refunds.map(({ actor, body }) =>
        refundFinanceCredit(actor, body, "credit-refund"),
      ),
    );
    expect(
      attempts.filter(({ status }) => status === "fulfilled"),
    ).toHaveLength(1);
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
    const refundedBy = refunds[refundIndex];
    await expectCommand(
      actor(refundedBy.actor),
      "finance.credit.refund",
      financeRefundCredit.parse(refundedBy.body),
      paid,
      ["creditId", "refunded", "ledger"],
    );
    await expect(
      refundFinanceCredit(refundedBy.actor, {
        ...refundedBy.body,
        amount: "149",
      }),
    ).rejects.toMatchObject(reused);
    expect(await ledgerRows(paid.id)).toEqual([
      { accountId: ar, debit: "150", credit: "0" },
      { accountId: bank, debit: "0", credit: "150" },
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
      (
        await db.query("select id from stock_movements where item_id=$1", [
          flow.item,
        ])
      ).rows,
    ).toHaveLength(2);
  } finally {
    await flow.clear();
    await db.query(
      "delete from command_results where actor_id=$1 and operation='sales.invoice'",
      [seller],
    );
  }
});
