import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  financeAccountSave,
  financeJournalSave,
  financeJournalPost,
  financeReportFilter,
  type FinanceOpenItems,
  type FinanceReceipts,
  type FinanceSettlement,
} from "../../packages/contracts/finance";
import { api, db, expectUpstream, type Client } from "./harness";
import {
  accountId,
  closeFinancePeriod,
  expectCommand,
  expectInvalid,
  financeFixture,
  financeReports,
  financeWorkspace,
  postFinanceJournal,
  request,
  reused,
  reviewFinancePeriod,
  saveFinanceAccount,
  saveFinanceJournal,
} from "./fixtures/finance";

const {
  users,
  org,
  person,
  accounts: accountIds,
  journals: journalIds,
} = financeFixture("fin");
const codePrefix = "997100";
const invoice = z.strictObject({ id: z.uuid(), number: z.string() });
const postPurchaseInvoice = async (c: Client, body: unknown) =>
  invoice
    .extend({ amount: z.string() })
    .parse(await request(c, "/purchase-invoices", body));
const settleFinanceItem = async (c: Client, body: unknown) =>
  invoice.parse(await request(c, "/settlements", body));
const billableFinanceReceipts = (c: Client, page: number) =>
  request(c, "/receipts?page=" + page) as Promise<FinanceReceipts>;
const financeOpenItemList = (c: Client, filter: Record<string, string>) =>
  request(
    c,
    "/open-items?" + new URLSearchParams(filter),
  ) as Promise<FinanceOpenItems>;
const financeSettlementHistory = (c: Client, id: string) =>
  request(c, "/settlements?id=" + id) as Promise<FinanceSettlement[]>;

// 원천 매출 전기는 Rust posting.rs에서 직접 검증하고 여기서는 그 결과로 수납부터 대사한다.
async function seedReceivable() {
  const debit = await accountId("1100"),
    credit = await accountId("4100");
  const lines = [
    { accountId: debit, debit: "450", credit: "0" },
    { accountId: credit, debit: "0", credit: "450" },
  ];
  const {
    rows: [{ id }],
  } = await db.query(
    `insert into finance_journals(posting_date,description,lines,posted_at)
     values('2095-04-01','검사 매출',$1,now()) returning id`,
    [JSON.stringify(lines)],
  );
  journalIds.push(id);
  await db.query(
    `insert into finance_ledger_entries(journal_id,ordinal,account_id,debit,credit)
    values ($1,1,$2,450,0),($1,2,$3,0,450)`,
    [id, debit, credit],
  );
  await db.query(
    `insert into finance_open_items(id,side,party_id,party_name,reference,account_id,amount)
     values ($1,'AR',$2,'검사 고객','검사 매출',$3,450)`,
    [id, randomUUID(), debit],
  );
  return { id };
}

it("매입 청구와 매출 수납, 잔액, 중복 청구와 마감 이후 전기를 검사한다", async () => {
  const ctx = users.reviewer.client,
    adminId = users.reviewer.actor;
  const expense = await saveFinanceAccount(ctx, {
    requestId: randomUUID(),
    code: codePrefix + "25",
    name: "검사 운반비",
    type: "EXPENSE",
    active: true,
  });
  accountIds.push(expense.id);
  const approvalId = randomUUID(),
    draftId = randomUUID(),
    poId = randomUUID(),
    supplierId = randomUUID(),
    itemId = randomUUID(),
    lineId = randomUUID(),
    receiptId = randomUUID(),
    secondReceipt = randomUUID();
  const orderNo = 71000001;
  expect(
    (
      await db.query("select id from purchase_orders where number=$1", [
        orderNo,
      ])
    ).rows,
  ).toEqual([]);
  const tx = await db.connect();
  try {
    await tx.query("begin");
    await tx.query(
      "insert into purchase_items(id,code,name,unit) values($1,$2,'검사 자재','개')",
      [itemId, "F-" + itemId],
    );
    await tx.query(
      "insert into purchase_suppliers(id,code,name) values($1,$2,'검사 공급사')",
      [supplierId, "F-" + supplierId],
    );
    await tx.query(
      "insert into purchase_drafts(id,owner_id,lines) values($1,$2,'[]')",
      [draftId, adminId],
    );
    await tx.query(
      `insert into approval_requests(id,title,kind,owner_id,employee_id,org_id,applicant,organization,status)
      values($1,'매입 검사','purchase',$2,$3,$4,'검사 신청자','검사 조직','APPROVED')`,
      [approvalId, adminId, person, org],
    );
    await tx.query(
      "insert into purchase_submissions(approval_id,draft_id) values($1,$2)",
      [approvalId, draftId],
    );
    await tx.query(
      `insert into purchase_lines(approval_id,source_line_id,ordinal,item_id,code,name,unit,quantity)
      values($1,$2,1,$3,$4,'검사 자재','개',4)`,
      [approvalId, lineId, itemId, "F-" + itemId],
    );
    await tx.query(
      `insert into purchase_orders(id,number,approval_id,supplier_id,supplier,created_by,confirmed_at)
      values($1,$2,$3,$4,'검사 공급사',$5,'2095-04-01T00:00:00Z')`,
      [poId, orderNo, approvalId, supplierId, adminId],
    );
    await tx.query(
      "insert into purchase_order_lines(order_id,approval_id,source_line_id,quantity) values($1,$2,$3,4)",
      [poId, approvalId, lineId],
    );
    await tx.query(
      `insert into purchase_receipts(id,order_id,source_line_id,quantity,received_by,location,received_at)
      values ($1,$3,$4,3,$5,'검사 창고','2095-04-01T00:00:00Z'),($2,$3,$4,1,$5,'검사 창고','2095-04-01T00:00:01Z')`,
      [receiptId, secondReceipt, poId, lineId, adminId],
    );
    await tx.query("commit");
  } catch (error) {
    await tx.query("rollback");
    throw error;
  } finally {
    tx.release();
  }
  try {
    expect((await billableFinanceReceipts(ctx, 1)).rows).toContainEqual(
      expect.objectContaining({ id: receiptId, quantity: 3 }),
    );
    const purchase = {
      requestId: randomUUID(),
      postingDate: "2095-04-01",
      receiptId,
      accountId: expense.id,
      reference: "검사 매입",
      unitPrice: "70",
    };
    const payable = await postPurchaseInvoice(ctx, purchase);
    journalIds.push(payable.id);
    expect(await postPurchaseInvoice(ctx, purchase)).toEqual(payable);
    expect(payable.amount).toBe("210");
    await expect(
      postPurchaseInvoice(ctx, { ...purchase, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (await billableFinanceReceipts(ctx, 1)).rows.some(
        ({ id }) => id === receiptId,
      ),
    ).toBe(false);

    const receivable = await seedReceivable();

    const settlement = {
      requestId: randomUUID(),
      id: receivable.id,
      rowVersion: 1,
      postingDate: "2095-04-02",
      description: "검사 매출 수납",
      amount: "250",
    };
    await expect(
      settleFinanceItem(ctx, {
        ...settlement,
        amount: "451",
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 422 });
    const received = await settleFinanceItem(ctx, settlement);
    journalIds.push(received.id);
    expect(await settleFinanceItem(ctx, settlement)).toEqual(received);
    await expect(
      settleFinanceItem(ctx, { ...settlement, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });

    const paid = await settleFinanceItem(ctx, {
      requestId: randomUUID(),
      id: payable.id,
      rowVersion: 1,
      postingDate: "2095-04-02",
      description: "검사 매입 지급",
      amount: "210",
    });
    journalIds.push(paid.id);
    const branches = (await financeOpenItemList(ctx, {})).rows;
    expect(branches).toContainEqual(
      expect.objectContaining({
        id: receivable.id,
        side: "AR",
        paid: "250",
        balance: "200",
      }),
    );
    expect(branches).toContainEqual(
      expect.objectContaining({
        id: payable.id,
        side: "AP",
        paid: "210",
        balance: "0",
      }),
    );
    expect(
      (
        await financeOpenItemList(ctx, { side: "AP", openOnly: "true" })
      ).rows.some(({ id }) => id === payable.id),
    ).toBe(false);
    expect(await financeSettlementHistory(ctx, receivable.id)).toEqual([
      expect.objectContaining({ id: received.id, amount: "250" }),
    ]);
    const reports = await financeReports(ctx, {
      from: "2095-04-01",
      to: "2095-04-02",
    });
    expect(reports.ledger).toContainEqual(
      expect.objectContaining({
        number: received.number,
        accountCode: "1100",
        credit: "250",
      }),
    );
    expect(reports.ledger).toContainEqual(
      expect.objectContaining({
        number: paid.number,
        accountCode: "2100",
        debit: "210",
      }),
    );
    expect(reports.totals.debit).toBe(reports.totals.credit);
    const reviewed = await reviewFinancePeriod(ctx, {
      month: "2095-04",
      requestId: randomUUID(),
    });
    await closeFinancePeriod(users.closer.client, {
      month: "2095-04",
      rowVersion: reviewed.rowVersion,
      requestId: randomUUID(),
    });
    await expect(
      postPurchaseInvoice(ctx, {
        ...purchase,
        receiptId: secondReceipt,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    await expect(
      settleFinanceItem(ctx, {
        ...settlement,
        amount: "1",
        rowVersion: 2,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    const afterClose = await financeOpenItemList(ctx, {});
    expect(afterClose.rows).toContainEqual(
      expect.objectContaining({
        id: receivable.id,
        rowVersion: 2,
        paid: "250",
        balance: "200",
      }),
    );
    expect((await billableFinanceReceipts(ctx, 1)).rows).toContainEqual(
      expect.objectContaining({ id: secondReceipt }),
    );
  } finally {
    await db.query(
      "delete from finance_settlements where item_id in (select id from finance_open_items where receipt_id=any($1))",
      [[receiptId, secondReceipt]],
    );
    await db.query("delete from finance_open_items where receipt_id=any($1)", [
      [receiptId, secondReceipt],
    ]);
    await db.query("delete from purchase_receipts where order_id=$1", [poId]);
    await db.query("delete from purchase_order_lines where order_id=$1", [
      poId,
    ]);
    await db.query("delete from purchase_orders where id=$1", [poId]);
    await db.query("delete from purchase_lines where approval_id=$1", [
      approvalId,
    ]);
    await db.query("delete from purchase_submissions where approval_id=$1", [
      approvalId,
    ]);
    await db.query("delete from approval_requests where id=$1", [approvalId]);
    await db.query("delete from purchase_drafts where id=$1", [draftId]);
    await db.query("delete from purchase_items where id=$1", [itemId]);
    await db.query("delete from purchase_suppliers where id=$1", [supplierId]);
  }
});

it.each(["accounts", "journals", "post", "periods", "periods/close"])(
  "%s 쓰기는 출처, JSON 형식, 로그인 순으로 확인한다",
  async (suffix) => {
    const path = "/api/finance/" + suffix;
    const client =
      process.env.AX_RECORD_SIDE === "rust" ? api.via("rust") : api.anonymous();
    const problem = z.strictObject({
      code: z.string(),
      message: z.string(),
      correlationId: z.uuid(),
    });
    async function check(
      headers: Record<string, string>,
      status: number,
      code: string,
      message: string,
    ) {
      const response = await client.request("POST", path, {}, headers);
      expectUpstream(response, path);
      expect(response.status).toBe(status);
      expect(problem.parse(response.body)).toMatchObject({ code, message });
    }
    const text = { "content-type": "text/plain" };
    await check(
      { ...text, origin: "https://other.example.invalid" },
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    await check(text, 422, "VALIDATION", "JSON 요청이 필요합니다");
    await check({}, 401, "UNAUTHENTICATED", "로그인이 필요합니다");
  },
);

it("현재 계정 권한과 전체 장부 범위를 요청마다 다시 확인한다", async () => {
  for (const { client } of [users.limited, users.outside]) {
    await expect(financeWorkspace(client, "1")).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
    await expect(saveFinanceAccount(client, {})).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
    await expect(saveFinanceJournal(client, {})).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
    await expect(postFinanceJournal(client, {})).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
    await expect(financeReports(client, {})).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
  }
});

it("조회 기본 페이지와 잘못된 중첩 분개, 누락 버전의 오류를 TS 계약과 대조한다", async () => {
  const ctx = users.reviewer.client;
  await expectInvalid(
    financeWorkspace(ctx, "0"),
    z.coerce.number().int().min(1).max(10000).default(1),
    "0",
  );
  const filter = { from: "2094-04-02", to: "2094-04-01", page: "0" };
  await expectInvalid(financeReports(ctx, filter), financeReportFilter, filter);
  // UTF-16에서 U+10000의 첫 코드 단위가 U+E000보다 작다. 역순일 때만 기간 오류도 발생한다.
  for (const dates of [
    { from: "\u{10000}", to: "\uE000" },
    { from: "\uE000", to: "\u{10000}" },
  ]) {
    await expectInvalid(financeReports(ctx, dates), financeReportFilter, dates);
  }
  const base = { from: "2094-04-01", to: "2094-04-30" };
  expect(await financeReports(ctx, base)).toEqual(
    await financeReports(ctx, { ...base, page: "1" }),
  );
  const invalidAccount = {
    requestId: randomUUID(),
    code: "XX",
    name: "  ",
    active: true,
    type: "ASSET",
    isBank: null,
  };
  await expectInvalid(
    saveFinanceAccount(ctx, invalidAccount),
    financeAccountSave,
    invalidAccount,
  );
  const invalidJournal = {
    requestId: randomUUID(),
    postingDate: "0000-01-01",
    description: " ",
    id: null,
    rowVersion: null,
    lines: [
      { accountId: "bad", debit: "000", credit: 0 },
      { accountId: randomUUID(), debit: "0", credit: "10000000000000000" },
    ],
  };
  await expectInvalid(
    saveFinanceJournal(ctx, invalidJournal),
    financeJournalSave,
    invalidJournal,
  );
  const badPost = {
    id: randomUUID(),
    requestId: randomUUID(),
    rowVersion: null,
  };
  await expectInvalid(
    postFinanceJournal(ctx, badPost),
    financeJournalPost,
    badPost,
  );
  await expect(
    postFinanceJournal(ctx, { ...badPost, rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
});

// 전표 전기에는 optional, default, transform과 배열이 없다. 새 계정과 초안의 revision은 생략한다.
it("균형 전표를 한 번 전기하고 구버전 수정 거부와 시산표, 원장을 대사한다", async () => {
  const ctx = users.reviewer.client,
    adminId = users.reviewer.actor;
  const bankInput = {
    requestId: randomUUID(),
    code: codePrefix + "11",
    name: "검사 보통예금",
    type: "ASSET",
    active: true,
  };
  const bank = await saveFinanceAccount(ctx, bankInput);
  accountIds.push(bank.id);
  expect(
    await saveFinanceAccount(ctx, {
      ...bankInput,
      name: " 검사 보통예금 ",
      code: " " + bankInput.code + " ",
      unknown: true,
    }),
  ).toEqual(bank);
  await expectCommand(
    adminId,
    "finance.account.save",
    financeAccountSave.parse(bankInput),
    bank,
    ["code", "name", "type", "active", "isBank"],
  );
  await expect(
    saveFinanceAccount(ctx, { ...bankInput, isBank: false }),
  ).rejects.toMatchObject(reused);
  const nullVersion = { ...bankInput, id: null, rowVersion: null };
  await expectInvalid(
    saveFinanceAccount(ctx, nullVersion),
    financeAccountSave,
    nullVersion,
  );
  await expect(
    saveFinanceAccount(ctx, { ...bankInput, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409, code: "DUPLICATE_ACCOUNT_CODE" });
  const capital = await saveFinanceAccount(ctx, {
    requestId: randomUUID(),
    code: codePrefix + "12",
    name: "검사 자본금",
    type: "EQUITY",
    active: true,
  });
  accountIds.push(capital.id);
  const update = {
    ...bankInput,
    id: bank.id,
    rowVersion: 1,
    isBank: true,
    requestId: randomUUID(),
  };
  const changed = await saveFinanceAccount(ctx, update);
  expect(changed).toMatchObject({ isBank: true, rowVersion: 2 });
  expect(await saveFinanceAccount(ctx, update)).toEqual(changed);
  await expect(
    saveFinanceAccount(ctx, { ...update, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
  await expect(
    saveFinanceAccount(ctx, {
      ...update,
      requestId: randomUUID(),
      rowVersion: 2,
      isBank: false,
    }),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });

  const lines = (value: string, credit = value) => [
    { accountId: bank.id, debit: value, credit: "0" },
    { accountId: capital.id, debit: "0", credit },
  ];
  const reportFilter = { from: "2094-04-01", to: "2094-04-30" };
  const first = await saveFinanceJournal(ctx, {
    requestId: randomUUID(),
    postingDate: "2094-03-31",
    description: "검사 기초 자본",
    lines: lines("293"),
  });
  journalIds.push(first.id);
  await postFinanceJournal(ctx, {
    id: first.id,
    rowVersion: first.rowVersion,
    requestId: randomUUID(),
  });

  const fields = { postingDate: "2094-04-01", description: "검사 추가 납입" };
  const draft = await saveFinanceJournal(ctx, {
    ...fields,
    requestId: randomUUID(),
    lines: lines("200", "199"),
  });
  journalIds.push(draft.id);
  await expect(
    postFinanceJournal(ctx, {
      id: draft.id,
      rowVersion: draft.rowVersion,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 422 });
  expect(
    (await financeReports(ctx, reportFilter)).ledger.filter((row) =>
      accountIds.includes(row.accountId),
    ),
  ).toEqual([]);

  const revision = {
    ...fields,
    id: draft.id,
    rowVersion: draft.rowVersion,
    requestId: randomUUID(),
    lines: lines("9007199254740993"),
  };
  const revised = await saveFinanceJournal(ctx, revision);
  expect(
    await saveFinanceJournal(ctx, {
      ...revision,
      description: " 검사 추가 납입 ",
      lines: revision.lines.map((line) => ({ ...line, ignored: true })),
    }),
  ).toEqual(revised);
  await expectCommand(
    adminId,
    "finance.journal.save",
    financeJournalSave.parse(revision),
    revised,
    ["postingDate", "description", "lines"],
    2,
  );
  await expect(
    saveFinanceJournal(ctx, {
      ...revision,
      lines: [...revision.lines].reverse(),
    }),
  ).rejects.toMatchObject(reused);
  await expect(
    saveFinanceJournal(ctx, { ...revision, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
  const posting = {
    id: revised.id,
    rowVersion: revised.rowVersion,
    requestId: randomUUID(),
  };
  const [posted, repeated] = await Promise.all([
    postFinanceJournal(ctx, posting),
    postFinanceJournal(ctx, posting),
  ]);
  expect(posted).toMatchObject({ status: "POSTED" });
  expect(repeated).toEqual(posted);
  await expectCommand(
    adminId,
    "finance.journal.post",
    financeJournalPost.parse(posting),
    posted,
    ["status", "ledger"],
  );
  await expect(
    postFinanceJournal(ctx, { ...posting, rowVersion: posted.rowVersion }),
  ).rejects.toMatchObject(reused);
  const workspace = await financeWorkspace(ctx, "1");
  expect(workspace.journals).toContainEqual(posted);
  expect(workspace.accounts).toContainEqual({
    ...changed,
    inventoryControlled: false,
  });
  await expect(
    postFinanceJournal(ctx, {
      ...posting,
      rowVersion: posted.rowVersion,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409, code: "ALREADY_POSTED" });

  const reports = await financeReports(ctx, {
    ...reportFilter,
    accountId: bank.id,
  });
  expect(reports.ledger).toEqual([
    expect.objectContaining({
      number: posted.number,
      accountId: bank.id,
      debit: "9007199254740993",
      credit: "0",
    }),
  ]);
  expect(reports.trial).toContainEqual(
    expect.objectContaining({
      id: bank.id,
      openingDebit: "293",
      debit: "9007199254740993",
      closingDebit: "9007199254741286",
    }),
  );
  expect(reports.trial).toContainEqual(
    expect.objectContaining({
      id: capital.id,
      openingCredit: "293",
      credit: "9007199254740993",
      closingCredit: "9007199254741286",
    }),
  );
  expect(reports.totals.openingDebit).toBe(reports.totals.openingCredit);
  expect(reports.totals.debit).toBe(reports.totals.credit);
  expect(reports.totals.closingDebit).toBe(reports.totals.closingCredit);
  expect(reports.statements.difference).toBe("0");
  expect(reports.statements.groups.ASSET.accounts).toContainEqual(
    expect.objectContaining({ code: bank.code, balance: "9007199254741286" }),
  );
  const events = await db.query(
    "select subject_ids from audit_events where actor_id=$1 and action='finance.journal.post' and outcome='SUCCESS'",
    [adminId],
  );
  expect(events.rows).toHaveLength(2);
  const { rows } = await db.query(
    "select ordinal,account_id,debit::text,credit::text from finance_ledger_entries where journal_id=$1 order by ordinal",
    [posted.id],
  );
  expect(rows).toEqual(
    revision.lines.map(({ accountId, debit, credit }, i) => ({
      ordinal: i + 1,
      account_id: accountId,
      debit,
      credit,
    })),
  );
});
