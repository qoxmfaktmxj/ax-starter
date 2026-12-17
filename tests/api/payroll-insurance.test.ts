import { writeFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";
import { documentNumber } from "../../packages/core/document-number";
import { db, expectUpstream } from "./harness";
import { seedKnownSalaryProfiles } from "./fixtures/payroll";
import {
  payrollRunFixture,
  checkPayrollCommand,
  newRequest as request,
  readPayroll,
  readPayrollRegister,
  writePayroll,
  reused,
} from "./fixtures/payroll-runs";

const f = payrollRunFixture("APIINS77", 3);
const { orgId, otherOrg } = f;
const [admin, staff, outsider] = f.people;
const employeeNo = staff.employeeNo;
const month = "2025-03";
const manage = new URLSearchParams({ mode: "manage", employeeNo, month });
let hr: Awaited<ReturnType<typeof f.user>>,
  member: typeof hr,
  external: typeof hr;
beforeAll(async () => {
  for (const person of f.people)
    await f.add(
      person,
      "합성 보험 검사 사원",
      person === outsider ? otherOrg : orgId,
      "3200000",
      "2022-01-01",
    );
  await seedKnownSalaryProfiles(f.created);
  hr = await f.user("hr", "HR_ADMIN", "ORG", orgId, admin.id);
  member = await f.user(
    "member",
    "PURCHASE_REQUESTER",
    "SELF",
    orgId,
    staff.id,
  );
  external = await f.user("other", "HR_ADMIN", "ORG", otherOrg, outsider.id);
  await f.close(staff.id, month, hr.actorId, [], "c");
});
it("확인 보험 고지를 선택하고 이전 버전 확정을 거절하며 음수 순공제를 대사한다", async () => {
  const manager = hr.client,
    employee = member.client,
    foreign = external.client;
  const pension = {
    ...request(),
    action: "saveInsuranceNotice",
    employeeNo,
    month,
    kind: "pension",
    rowVersion: null,
    confirmed: true,
    basisAmount: "1500000",
    reference: "합성 연금 고지서",
    ordinaryAmount: "70000",
    adjustments: [
      {
        sourceMonth: "2025-01",
        amount: "-150000",
        reference: "합성 정산번호 P1",
      },
      {
        sourceMonth: "2025-02",
        amount: "-50000",
        reference: "합성 정산번호 P1-B",
      },
    ],
  };
  await expect(writePayroll(employee, pension)).rejects.toMatchObject({
    status: 403,
  });
  await expect(writePayroll(foreign, pension)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    writePayroll(manager, {
      ...pension,
      adjustments: [
        { sourceMonth: "2025-04", amount: "-200000", reference: "가상" },
      ],
    }),
  ).rejects.toMatchObject({ status: 422 });
  const first = await writePayroll(manager, pension);
  await db.query("update employees set org_id=$1 where id=$2", [
    otherOrg,
    staff.id,
  ]);
  try {
    await expect(
      writePayroll(foreign, { ...pension, ...request(), rowVersion: 1 }),
    ).rejects.toMatchObject({ status: 409, code: "PAYROLL_INSURANCE_ORG" });
  } finally {
    await db.query("update employees set org_id=$1 where id=$2", [
      orgId,
      staff.id,
    ]);
  }
  await expect(
    writePayroll(manager, {
      ...pension,
      reference: " " + pension.reference + " ",
      adjustments: pension.adjustments.map((a) => ({
        ...a,
        reference: " " + a.reference + " ",
      })),
    }),
  ).resolves.toEqual(first);
  await expect(
    writePayroll(manager, {
      ...pension,
      adjustments: [...pension.adjustments].reverse(),
    }),
  ).rejects.toMatchObject(reused);
  await expect(
    writePayroll(manager, { ...pension, basisAmount: undefined }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    writePayroll(manager, { ...pension, ...request() }),
  ).rejects.toMatchObject({ status: 409, code: "PAYROLL_INSURANCE_STALE" });
  await checkPayrollCommand(hr.actorId, pension, first);
  const health = await writePayroll(manager, {
    ...pension,
    ...request(),
    kind: "health",
    basisAmount: "850000",
    ordinaryAmount: "30000",
    adjustments: [],
    reference: "합성 건강보험 고지서",
  });
  await expect(writePayroll(manager, pension)).resolves.toEqual(first);
  await expect(readPayroll(manager, manage)).resolves.toMatchObject({
    insuranceNotices: expect.arrayContaining([
      expect.objectContaining({
        id: first.id,
        totalAmount: "-130000",
        basisAmount: "1500000",
        rowVersion: 1,
      }),
      expect.objectContaining({
        id: health.id,
        totalAmount: "30000",
        basisAmount: "850000",
        rowVersion: 1,
      }),
    ]),
  });
  for (const [code, name] of [
    ["PEN_NOTICE", "국민연금"],
    ["HLT_NOTICE", "건강보험"],
    ["MANUAL_TAX", "가상 수기 원천세"],
  ])
    await writePayroll(manager, {
      ...request(),
      action: "saveItem",
      employeeNo,
      code,
      name,
      kind: "statutoryDeduction",
      enabled: true,
      rowVersion: null,
    });
  const prepare = {
    ...request(),
    action: "calculate",
    employeeNo,
    month,
    rowVersion: null,
    payDate: "2025-04-05",
    statutoryVerification: "",
    amounts: [],
    insurance: [
      { noticeId: first.id, itemCode: "PEN_NOTICE" },
      { noticeId: health.id, itemCode: "HLT_NOTICE" },
    ],
  };
  await expect(
    writePayroll(manager, {
      ...prepare,
      amounts: [
        { code: "PEN_NOTICE", amount: "1000", reason: "같은 항목 중복" },
      ],
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    writePayroll(manager, {
      ...prepare,
      insurance: [
        ...prepare.insurance,
        { noticeId: first.id, itemCode: "MANUAL_TAX" },
      ],
    }),
  ).rejects.toMatchObject({ status: 422 });
  const run = await writePayroll(manager, prepare);
  await expect(
    writePayroll(manager, {
      ...prepare,
      insurance: [...prepare.insurance].reverse(),
    }),
  ).rejects.toMatchObject(reused);
  const second = await writePayroll(manager, {
    ...pension,
    ...request(),
    rowVersion: 1,
    adjustments: [
      {
        sourceMonth: "2025-01",
        amount: "-250000",
        reference: "합성 정산번호 P2",
      },
    ],
  });
  expect(second.id).not.toBe(first.id);
  const finalized = {
    ...request(),
    action: "finalize",
    employeeNo,
    month,
    rowVersion: 1,
    reviewed: true,
  };
  await expect(writePayroll(manager, finalized)).rejects.toMatchObject({
    status: 409,
  });
  const register = await readPayrollRegister(
    manager,
    new URLSearchParams({ orgId, month }),
  );
  expect(register.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ employeeNo, status: "stale" }),
    ]),
  );
  await expect(
    writePayroll(manager, { ...prepare, ...request(), rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  const recalc = {
    ...prepare,
    ...request(),
    rowVersion: 1,
    insurance: [
      { noticeId: second.id, itemCode: "PEN_NOTICE" },
      { noticeId: health.id, itemCode: "HLT_NOTICE" },
    ],
    amounts: [
      { code: "MANUAL_TAX", amount: "10000", reason: "가상 수기 세금" },
    ],
  };
  await expect(writePayroll(manager, recalc)).rejects.toMatchObject({
    status: 422,
  });
  await expect(
    writePayroll(manager, {
      ...recalc,
      statutoryVerification: "가상 원천세 검증",
    }),
  ).resolves.toEqual(run);
  await writePayroll(manager, { ...finalized, rowVersion: 2 });
  await expect(
    writePayroll(manager, { ...pension, ...request(), rowVersion: 2 }),
  ).rejects.toMatchObject({ status: 409, code: "PAYROLL_INSURANCE_FINALIZED" });
  expect(
    (
      await db.query(
        "select id from payroll_insurance_notices where employee_id=$1",
        [staff.id],
      )
    ).rows,
  ).toHaveLength(3);
  const [saved] = (
    await db.query("select snapshot from payroll_runs where id=$1", [run.id])
  ).rows;
  expect(saved.snapshot).toMatchObject({
    deductions: "-140000",
    net: "3340000",
    insuranceEvidence: expect.arrayContaining([
      expect.objectContaining({
        notice: expect.objectContaining({
          id: second.id,
          rowVersion: 2,
          ordinaryAmount: "70000",
          totalAmount: "-180000",
        }),
      }),
    ]),
  });
  const self = await readPayroll(
    employee,
    new URLSearchParams({ mode: "self", month }),
  );
  expect(self).toMatchObject({
    statement: {
      status: "finalized",
      net: "3340000",
      amounts: expect.arrayContaining([
        expect.objectContaining({
          code: "PEN_NOTICE",
          amount: "-180000",
          reason: "사회보험 고지 반영",
        }),
      ]),
    },
  });
  expect(JSON.stringify(self)).not.toMatch(
    /insuranceEvidence|insuranceNotices|합성 정산번호|basisAmount/,
  );

  const ledger = (
    await db.query(
      `select a.code,l.debit,l.credit from finance_ledger_entries l join finance_accounts a on a.id=l.account_id
    where l.journal_id=$1 order by l.ordinal`,
      [run.id],
    )
  ).rows;
  expect(ledger).toEqual([
    { code: "5100", debit: "3200000", credit: "0" },
    { code: "2200", debit: "0", credit: "3340000" },
    { code: "2300", debit: "140000", credit: "0" },
  ]);
  // 대사 버전에는 이번 실행의 전표 순번, 원장 ID와 확정 시각이 들어가므로 연계 요청을 별도로 기록한다.
  const path = "/api/payroll/payout?" + new URLSearchParams({ orgId, month });
  const payout = await manager.request("GET", path, undefined, {}, () => true);
  const directory =
    (process.env.AX_RECORD_ROOT ?? "output/api-record") +
    "/" +
    (process.env.AX_RECORD_SIDE ?? "next");
  writeFileSync(
    directory + "/payroll-insurance-payout.jsonl",
    JSON.stringify({
      method: "GET",
      path,
      upstream: payout.headers["x-ax-upstream"],
      status: payout.status,
      body: payout.body,
    }) + "\n",
  );
  expectUpstream(payout, path);
  expect(payout.status).toBe(200);
  const journal = await db.query(
    "select sequence from finance_journals where id=$1",
    [run.id],
  );
  expect(payout.body).toMatchObject({
    version: expect.stringMatching(/^[a-f0-9]{64}$/),
    mayDownload: true,
    totals: { unmatched: 0, deductions: "-140000", ledgerPayable: "3340000" },
    rows: [
      {
        employeeNo,
        journalNo: documentNumber("journal", journal.rows[0].sequence),
        net: "3340000",
        reconciliation: "matched",
      },
    ],
  });
});
