import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  financeBankSave,
  financeBankMatch,
  financeBankFilter,
  financeBankDirections,
} from "../../packages/contracts/finance";
import { api, db, type Client } from "./harness";
import {
  expectCommand,
  expectInvalid,
  financeFixture,
  financeReports,
  reviewFinancePeriod,
  closeFinancePeriod,
  postFinanceJournal,
  saveFinanceJournal,
  saveFinanceAccount,
  reused,
} from "./fixtures/finance";
import { assertKeys, financeRequest, saved } from "./fixtures/finance-flow";
import { timeRequest } from "./time-fixtures";

const { users, journals: journalIds, accounts } = financeFixture("period");
const summary = z.strictObject({
  deposit: z.string(),
  withdrawal: z.string(),
  net: z.string(),
  count: z.int(),
});
const bankView = z.strictObject({
  rows: z.array(
    saved.extend({
      accountId: z.uuid(),
      transactionDate: z.iso.date(),
      reference: z.string(),
      direction: z.enum(financeBankDirections),
      amount: z.string(),
      ledgerId: z.uuid().nullable(),
      journalNumber: z.string().nullable(),
      postingDate: z.iso.date().nullable(),
      matchedAt: z.iso.datetime().nullable(),
      rowVersion: z.int(),
    }),
  ),
  hasNext: z.boolean(),
  bankUnmatched: summary,
  ledgerUnmatched: summary,
  ledgerBalance: z.string(),
  difference: z.string(),
});
const candidatesView = z.strictObject({
  rows: z.array(
    saved.extend({
      number: z.string(),
      postingDate: z.iso.date(),
      description: z.string(),
      ordinal: z.int(),
      debit: z.string(),
      credit: z.string(),
    }),
  ),
  hasNext: z.boolean(),
});
const financeBankWorkspace = async (c: Client, query: Record<string, string>) =>
  bankView.parse(
    await financeRequest(c, "/bank?" + new URLSearchParams(query)),
  );
const findFinanceBankCandidates = async (
  c: Client,
  query: Record<string, string>,
) =>
  candidatesView.parse(
    await financeRequest(c, "/bank/match?" + new URLSearchParams(query)),
  );
const saveFinanceBankTransaction = async (c: Client, input: unknown) =>
  saved.parse(await financeRequest(c, "/bank", input));
const matchFinanceBankTransaction = async (
  c: Client,
  input: unknown,
  race?: string,
) =>
  saved
    .extend({ rowVersion: z.int() })
    .parse(await financeRequest(c, "/bank/match", input, race));

it.each([
  "bank",
  "bank/match",
  "credits",
  "credits/allocate",
  "credits/refund",
  "purchase-invoices",
  "settlements",
])("%s 쓰기는 출처, 형식, 로그인 순서로 확인한다", async (suffix) => {
  const c =
    process.env.AX_RECORD_SIDE === "rust" ? api.via("rust") : api.anonymous();
  const path = "/api/finance/" + suffix;
  const plain = { "content-type": "text/plain" };
  await expect(
    timeRequest(
      c,
      path,
      {},
      { ...plain, origin: "https://other.example.invalid" },
    ),
  ).rejects.toMatchObject({
    status: 403,
    code: "FORBIDDEN",
    message: "허용되지 않은 요청 출처입니다",
  });
  await expect(timeRequest(c, path, {}, plain)).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "JSON 요청이 필요합니다",
  });
  await expect(timeRequest(c, path, {})).rejects.toMatchObject({
    status: 401,
    code: "UNAUTHENTICATED",
    message: "로그인이 필요합니다",
  });
});

it("은행 대사 후보와 중복 연결, 귀속일별 장부 차이를 확인한다", async () => {
  const ctx = users.reviewer.client,
    peer = users.closer.client,
    limited = users.limited.client;
  const prefix = "997201";
  const accountIds: string[] = [];
  await assertKeys(
    "2076-02",
    ["01", "02", "03"].map((s) => prefix + s),
  );
  try {
    async function createAccount(suffix: string, isBank: boolean) {
      const account = await saveFinanceAccount(ctx, {
        requestId: randomUUID(),
        code: prefix + suffix,
        name: "은행 검사 " + suffix,
        type: "ASSET",
        active: true,
        isBank,
      });
      accountIds.push(account.id);
      accounts.push(account.id);
      return account;
    }
    const bank = await createAccount("01", true);
    const secondBank = await createAccount("02", true);
    const offset = await createAccount("03", false);
    const month = "2076-02";
    const period = {
      accountId: bank.id,
      from: month + "-02",
      to: month + "-06",
    };
    await expect(financeBankWorkspace(limited, period)).rejects.toMatchObject({
      status: 403,
    });
    await expect(saveFinanceBankTransaction(limited, {})).rejects.toMatchObject(
      {
        status: 403,
      },
    );
    await expect(
      matchFinanceBankTransaction(limited, {}),
    ).rejects.toMatchObject({
      status: 403,
    });

    const createJournal = async (
      description: string,
      accountId: string,
      postingDate: string,
      debit: string,
      credit: string,
    ) => {
      const draft = await saveFinanceJournal(ctx, {
        requestId: randomUUID(),
        postingDate,
        description,
        lines: [
          { accountId, debit, credit },
          { accountId: offset.id, debit: credit, credit: debit },
        ],
      });
      journalIds.push(draft.id);
      await postFinanceJournal(ctx, {
        id: draft.id,
        requestId: randomUUID(),
        rowVersion: draft.rowVersion,
      });
      const entry = await db.query(
        "select id from finance_ledger_entries where journal_id=$1 and account_id=$2",
        [draft.id, accountId],
      );
      expect(entry.rows).toHaveLength(1);
      return entry.rows[0].id as string;
    };
    const deposit = await createJournal(
      "검사 입금",
      bank.id,
      month + "-02",
      "500",
      "0",
    );
    const withdrawal = await createJournal(
      "검사 출금",
      bank.id,
      month + "-03",
      "0",
      "150",
    );
    const wrongBank = await createJournal(
      "검사 타 계정 입금",
      secondBank.id,
      month + "-02",
      "500",
      "0",
    );
    const oppositeDirection = await createJournal(
      "검사 방향 반대",
      bank.id,
      month + "-07",
      "0",
      "500",
    );
    const wrongAmount = await createJournal(
      "검사 금액 불일치",
      bank.id,
      month + "-08",
      "501",
      "0",
    );

    const depositInput = {
      accountId: bank.id,
      transactionDate: month + "-04",
      reference: "BANK-001",
      direction: "DEPOSIT",
      amount: "500",
      requestId: randomUUID(),
    };
    const item = await saveFinanceBankTransaction(ctx, depositInput);
    expect(
      await saveFinanceBankTransaction(ctx, {
        ...depositInput,
        reference: " BANK-001 ",
        unknown: true,
      }),
    ).toEqual(item);
    await expectCommand(
      users.reviewer.actor,
      "finance.bank.register",
      financeBankSave.parse(depositInput),
      item,
      ["accountId", "transactionDate", "reference", "direction", "amount"],
    );
    await expect(
      saveFinanceBankTransaction(ctx, { ...depositInput, amount: "501" }),
    ).rejects.toMatchObject(reused);
    const bad = { ...depositInput, amount: "0", reference: " " };
    await expectInvalid(
      saveFinanceBankTransaction(ctx, bad),
      financeBankSave,
      bad,
    );
    const badFilter = { ...period, page: "0" };
    await expectInvalid(
      financeBankWorkspace(ctx, badFilter),
      financeBankFilter,
      badFilter,
    );
    await expect(
      findFinanceBankCandidates(ctx, { id: randomUUID() }),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    await expect(
      saveFinanceBankTransaction(ctx, {
        ...depositInput,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_BANK_REFERENCE" });
    const duplicate = await saveFinanceBankTransaction(ctx, {
      ...depositInput,
      // 같은 금액이라도 거래일을 분리해 UUID 정렬 순서가 비교에 영향을 주지 않게 한다.
      transactionDate: month + "-05",
      reference: "BANK-002",
      requestId: randomUUID(),
    });
    const pay = await saveFinanceBankTransaction(ctx, {
      ...depositInput,
      transactionDate: month + "-06",
      reference: "BANK-003",
      direction: "WITHDRAWAL",
      amount: "150",
      requestId: randomUUID(),
    });
    await saveFinanceBankTransaction(ctx, {
      ...depositInput,
      transactionDate: month + "-01",
      reference: "BANK-004",
      amount: "25",
      requestId: randomUUID(),
    });
    await expect(
      saveFinanceBankTransaction(ctx, {
        ...depositInput,
        accountId: offset.id,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 422 });
    const candidates = await findFinanceBankCandidates(ctx, { id: item.id });
    expect(candidates.rows.map(({ id }) => id)).toEqual([deposit]);
    expect(
      await findFinanceBankCandidates(ctx, { id: item.id, page: "1" }),
    ).toEqual(candidates);
    const candidateInput = {
      id: item.id,
      rowVersion: 1,
      requestId: randomUUID(),
    };
    for (const ledgerId of [
      wrongBank,
      withdrawal,
      oppositeDirection,
      wrongAmount,
      randomUUID(),
    ])
      await expect(
        matchFinanceBankTransaction(ctx, { ...candidateInput, ledgerId }),
      ).rejects.toMatchObject({ status: 422 });
    await expect(
      matchFinanceBankTransaction(ctx, {
        ...candidateInput,
        ledgerId: deposit,
        rowVersion: 2,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const reviewed = await reviewFinancePeriod(ctx, {
      month,
      requestId: randomUUID(),
    });
    await closeFinancePeriod(peer, {
      month,
      requestId: randomUUID(),
      rowVersion: reviewed.rowVersion,
    });
    const before = await financeReports(ctx, period);
    const matchInputs = [
      { ...candidateInput, ledgerId: deposit },
      {
        ...candidateInput,
        id: duplicate.id,
        ledgerId: deposit,
        requestId: randomUUID(),
      },
    ];
    const badMatch = { ...matchInputs[0], ledgerId: null };
    await expectInvalid(
      matchFinanceBankTransaction(ctx, badMatch),
      financeBankMatch,
      badMatch,
    );
    // 한 원장 행을 두 거래가 경합한다. 첫 잠금 취득 순서를 맞춰 은행 조회 결과까지 비교한다.
    const blocker = await db.connect();
    async function race() {
      try {
        await blocker.query("begin");
        const {
          rows: [{ pid }],
        } = await blocker.query(
          "select pg_backend_pid() as pid from finance_ledger_entries where id=$1 for update",
          [deposit],
        );
        const waiting = (n: number) =>
          expect
            .poll(
              async () =>
                (
                  await db.query(
                    `with recursive blocked(pid) as (
           select $1::int union select a.pid from pg_stat_activity a join blocked b on b.pid=any(pg_blocking_pids(a.pid))
          ) select (count(*)-1)::int as n from blocked`,
                    [pid],
                  )
                ).rows[0].n,
              { timeout: 3500 },
            )
            .toBe(n);
        const first = matchFinanceBankTransaction(ctx, matchInputs[0], "match");
        await waiting(1);
        const results = Promise.allSettled([
          first,
          matchFinanceBankTransaction(peer, matchInputs[1], "match"),
        ]);
        await waiting(2);
        return results;
      } finally {
        await blocker.query("rollback");
        blocker.release();
      }
    }
    const results = await race();
    const matched = { id: item.id, rowVersion: 2 };
    expect(results[0]).toEqual({ status: "fulfilled", value: matched });
    expect(results[1]).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "ALREADY_MATCHED" },
    });
    expect(
      await matchFinanceBankTransaction(ctx, {
        ...matchInputs[0],
        ignored: true,
      }),
    ).toEqual(matched);
    await expectCommand(
      users.reviewer.actor,
      "finance.bank.match",
      financeBankMatch.parse(matchInputs[0]),
      matched,
      ["ledgerId", "matchedBy", "matchedAt"],
    );
    await expect(
      matchFinanceBankTransaction(ctx, {
        ...matchInputs[0],
        ledgerId: wrongAmount,
      }),
    ).rejects.toMatchObject(reused);
    expect(
      (await findFinanceBankCandidates(ctx, { id: item.id })).rows,
    ).toEqual([]);
    await matchFinanceBankTransaction(ctx, {
      id: pay.id,
      rowVersion: 1,
      ledgerId: withdrawal,
      requestId: randomUUID(),
    });

    const closed = await financeBankWorkspace(ctx, period);
    expect(closed.rows).toHaveLength(3);
    expect(closed.bankUnmatched).toEqual({
      count: 2,
      deposit: "525",
      withdrawal: "0",
      net: "525",
    });
    expect(closed.ledgerUnmatched).toEqual({
      count: 0,
      deposit: "0",
      withdrawal: "0",
      net: "0",
    });
    expect(closed).toMatchObject({ ledgerBalance: "350", difference: "525" });
    const cutoff = await financeBankWorkspace(ctx, {
      ...period,
      to: month + "-03",
    });
    expect(cutoff.bankUnmatched).toEqual({
      count: 1,
      deposit: "25",
      withdrawal: "0",
      net: "25",
    });
    expect(cutoff.ledgerUnmatched).toEqual({
      count: 2,
      deposit: "500",
      withdrawal: "150",
      net: "350",
    });
    expect(cutoff.difference).toBe("-325");
    expect(await financeReports(ctx, period)).toEqual(before);
    const events = await db.query(
      "select id from audit_events where actor_id=any($1) and action='finance.bank.match' and outcome='SUCCESS'",
      [[users.reviewer.actor, users.closer.actor]],
    );
    expect(events.rows).toHaveLength(2);
  } finally {
    await db.query(
      "delete from finance_bank_transactions where account_id=any($1)",
      [accountIds],
    );
  }
});
