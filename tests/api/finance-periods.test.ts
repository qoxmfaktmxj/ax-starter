import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  financeMonth,
  financeReviewPeriod,
  financeClosePeriod,
} from "../../packages/contracts/finance";
import { db } from "./harness";
import {
  accountId,
  closeFinancePeriod,
  expectCommand,
  expectInvalid,
  financeFixture,
  financeReports,
  postFinanceJournal,
  readFinancePeriod,
  reused,
  reviewFinancePeriod,
  saveFinanceJournal,
} from "./fixtures/finance";

const { users, journals } = financeFixture("period");
const closed = {
  status: 409,
  code: "PERIOD_CLOSED",
  message: "마감된 회계기간에는 전표를 저장하거나 전기할 수 없습니다.",
};

async function ledgerFields(postingDate: string) {
  return {
    postingDate,
    description: "회계기간 검사",
    lines: [
      { accountId: await accountId("1010"), debit: "293", credit: "0" },
      { accountId: await accountId("4100"), debit: "0", credit: "293" },
    ],
  };
}

// review/close는 optional, default, transform, 배열이 없다. 미정의 키는 해시에서 제외한다.
it("검토와 마감 권한을 분리하고 미전기 전표, 재전송과 마감 월의 잔액을 검증한다", async () => {
  const reviewer = users.reviewer.client,
    closer = users.closer.client;
  const month = "2089-04";
  for (const { client } of [users.outside, users.limited]) {
    await expect(readFinancePeriod(client, month)).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
    await expect(
      reviewFinancePeriod(client, { month, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(
      closeFinancePeriod(client, {
        month,
        rowVersion: 1,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  }
  const badReview = { month: "0000-04", requestId: "bad" };
  const badClose = { month, requestId: randomUUID(), rowVersion: null };
  await expectInvalid(
    readFinancePeriod(closer, "2089-13"),
    financeMonth,
    "2089-13",
  );
  await expectInvalid(
    reviewFinancePeriod(reviewer, badReview),
    financeReviewPeriod,
    badReview,
  );
  await expectInvalid(
    closeFinancePeriod(closer, badClose),
    financeClosePeriod,
    badClose,
  );
  expect(await readFinancePeriod(reviewer, month)).toMatchObject({
    status: "OPEN",
    rowVersion: null,
    canClose: false,
  });
  await expect(
    closeFinancePeriod(closer, {
      month,
      requestId: randomUUID(),
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409, code: "REVIEW_REQUIRED" });
  const fields = await ledgerFields(month + "-30");
  const draft = await saveFinanceJournal(reviewer, {
    requestId: randomUUID(),
    ...fields,
  });
  journals.push(draft.id);
  const reviewInput = { month, requestId: randomUUID() };
  await expect(
    reviewFinancePeriod(reviewer, reviewInput),
  ).rejects.toMatchObject({ status: 409, code: "DRAFTS_REMAIN" });
  const postingInput = {
    id: draft.id,
    rowVersion: draft.rowVersion,
    requestId: randomUUID(),
  };
  const posted = await postFinanceJournal(reviewer, postingInput);
  const reviewed = await reviewFinancePeriod(reviewer, reviewInput);
  expect(
    await reviewFinancePeriod(reviewer, { ...reviewInput, ignored: null }),
  ).toEqual(reviewed);
  await expect(
    reviewFinancePeriod(reviewer, { ...reviewInput, month: "2089-05" }),
  ).rejects.toMatchObject(reused);
  await expectCommand(
    users.reviewer.actor,
    "finance.period.review",
    financeReviewPeriod.parse(reviewInput),
    reviewed,
    ["month", "evidence", "reviewedBy", "reviewedAt"],
  );
  const approval = {
    month,
    requestId: randomUUID(),
    rowVersion: reviewed.rowVersion,
  };
  await expect(closeFinancePeriod(reviewer, approval)).rejects.toMatchObject({
    status: 403,
    code: "SEPARATION_REQUIRED",
  });
  await expect(
    closeFinancePeriod(closer, {
      ...approval,
      rowVersion: reviewed.rowVersion + 1,
    }),
  ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
  expect((await readFinancePeriod(closer, month)).canClose).toBe(true);
  const final = await closeFinancePeriod(closer, approval);
  expect(
    await closeFinancePeriod(closer, { ...approval, ignored: true }),
  ).toEqual(final);
  await expect(
    closeFinancePeriod(closer, {
      ...approval,
      rowVersion: approval.rowVersion + 1,
    }),
  ).rejects.toMatchObject(reused);
  await expectCommand(
    users.closer.actor,
    "finance.period.close",
    financeClosePeriod.parse(approval),
    final,
    ["closedBy", "closedAt"],
  );
  expect(await postFinanceJournal(reviewer, postingInput)).toEqual(posted);
  await expect(
    reviewFinancePeriod(reviewer, { month, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409, code: "PERIOD_CLOSED" });
  await expect(
    saveFinanceJournal(reviewer, { requestId: randomUUID(), ...fields }),
  ).rejects.toMatchObject(closed);
  const next = await saveFinanceJournal(reviewer, {
    requestId: randomUUID(),
    ...fields,
    postingDate: "2089-05-01",
  });
  journals.push(next.id);
  await expect(
    saveFinanceJournal(reviewer, {
      requestId: randomUUID(),
      id: next.id,
      rowVersion: next.rowVersion,
      ...fields,
    }),
  ).rejects.toMatchObject(closed);
  const state = await readFinancePeriod(closer, month);
  expect(state).toMatchObject({
    status: "CLOSED",
    reviewedBy: users.reviewer.username,
    closedBy: users.closer.username,
    canClose: false,
    draftCount: 0,
  });
  expect(state.current).toEqual(state.reviewed);
  const report = await financeReports(closer, {
    from: month + "-01",
    to: month + "-30",
  });
  expect(state.current).toMatchObject({
    journalCount: 1,
    ledgerCount: 2,
    debit: report.totals.debit,
    credit: report.totals.credit,
  });
  expect(state.current.accounts).toEqual(
    report.trial
      .filter((row) => row.debit !== "0" || row.credit !== "0")
      .map(({ code, debit, credit }) => ({ code, debit, credit })),
  );
  expect(report.statements.difference).toBe("0");
  const events = await db.query(
    "select outcome from audit_events where actor_id=$1 and action='finance.period.close' and outcome='SUCCESS'",
    [users.closer.actor],
  );
  expect(events.rows).toHaveLength(1);
});

it("전기와 마감을 월 잠금으로 직렬화하고 원장이 바뀌면 재검토를 요구한다", async () => {
  const reviewer = users.reviewer.client,
    closer = users.closer.client;
  const month = "2089-06";
  const reviewed = await reviewFinancePeriod(reviewer, {
    month,
    requestId: randomUUID(),
  });
  const draft = await saveFinanceJournal(reviewer, {
    requestId: randomUUID(),
    ...(await ledgerFields(month + "-30")),
  });
  journals.push(draft.id);
  const blocker = await db.connect();
  async function run() {
    try {
      await blocker.query("begin");
      const {
        rows: [{ pid }],
      } = await blocker.query(
        "select pg_backend_pid() as pid,pg_advisory_xact_lock(hashtextextended($1,0))",
        ["finance.period:" + month],
      );
      const waitFor = (n: number) =>
        expect
          .poll(
            async () =>
              (
                await db.query(
                  "select count(*)::int as n from pg_stat_activity where $1::int=any(pg_blocking_pids(pid))",
                  [pid],
                )
              ).rows[0].n,
            { timeout: 3500 },
          )
          .toBe(n);
      const posting = postFinanceJournal(
        reviewer,
        { requestId: randomUUID(), id: draft.id, rowVersion: draft.rowVersion },
        "finance-close",
      );
      await waitFor(1);
      const closing = closeFinancePeriod(
        closer,
        { month, rowVersion: reviewed.rowVersion, requestId: randomUUID() },
        "finance-close",
      );
      const both = Promise.allSettled([posting, closing]);
      await waitFor(2);
      return both;
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
  }
  const [posted, stale] = await run();
  expect(posted).toMatchObject({
    status: "fulfilled",
    value: { id: draft.id, status: "POSTED" },
  });
  expect(stale).toMatchObject({
    status: "rejected",
    reason: { status: 409, code: "REVIEW_STALE" },
  });
  expect((await readFinancePeriod(closer, month)).canClose).toBe(false);
  const again = await reviewFinancePeriod(reviewer, {
    month,
    requestId: randomUUID(),
  });
  await closeFinancePeriod(closer, {
    month,
    rowVersion: again.rowVersion,
    requestId: randomUUID(),
  });
  expect((await readFinancePeriod(closer, month)).status).toBe("CLOSED");
});

it("전기된 전표에 원장 행이 없으면 마감 검토를 거부한다", async () => {
  const month = "2089-07";
  const {
    rows: [{ id }],
  } =
    await db.query(`insert into finance_journals(posting_date,description,lines,posted_at)
    values ('2089-07-01','불균형 전표','[]',now()) returning id`);
  journals.push(id);
  await expect(
    reviewFinancePeriod(users.reviewer.client, {
      month,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409, code: "PERIOD_UNBALANCED" });
});
