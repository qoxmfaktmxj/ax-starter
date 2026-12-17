import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { type PayrollView } from "../../packages/contracts/payroll";
import {
  payrollTaxProfileCommand,
  withholdingRate,
} from "../../packages/contracts/payroll-tax-profiles";
import { withholdingQuery } from "../../packages/contracts/payroll-withholding";
import { documentNumber } from "../../packages/core/document-number";
import { api, type Client, db, expectUpstream, RawBody } from "./harness";
import {
  seedKnownSalaryProfiles,
  deleteKnownSalaryProfiles,
  denied,
  invalid,
  missing,
  expectProfileCommand,
  payrollRequest,
  payrollUser,
  savedProfile,
  taxPath,
} from "./fixtures/payroll";

const org = randomUUID(),
  other = randomUUID(),
  manager = randomUUID(),
  outsider = randomUUID(),
  employee = randomUUID();
const people = [manager, outsider, employee];
const number = "APITAX75C";
const mealAccount = "5975000001";
let mealId: string | undefined;
const users = {} as Record<
  "manager" | "outsider" | "employee",
  Awaited<ReturnType<typeof payrollUser>>
>;
const conflict = { status: 409, code: "PAYROLL_TAX_PROFILE_CONFLICT" };
const reused = { status: 409, code: "IDEMPOTENCY_KEY_REUSED" };
const month = "2026-03";
const payDate = "2026-03-25";
const target = { employeeNo: number, month };
const manage = new URLSearchParams({ mode: "manage", ...target });
const profiles = new URLSearchParams({ employeeId: employee });
const schedule = {
  action: "schedule",
  employeeId: employee,
  effectiveFrom: "2026-03-01",
  familyCount: 4,
  eligibleChildren: 2,
  rate: 100,
  mealExempt: true,
  reason: "가상 원천징수 신고서",
};

const created: string[] = [];
let createdOrgs = false;
beforeAll(async () => {
  await db.query(
    "insert into organizations(id,code,name) values ($1,'APITAX75A','과세 프로필 검사 조직'),($2,'APITAX75B','외부 과세 조직')",
    [org, other],
  );
  createdOrgs = true;
  for (const [id, employeeNo, role, key] of [
    [manager, "APITAX75A", "HR_ADMIN", "manager"],
    [outsider, "APITAX75B", "HR_ADMIN", "outsider"],
    [employee, number, "ORG_MANAGER", "employee"],
  ] as const) {
    const orgId = id === outsider ? other : org;
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date,monthly_salary) values ($1,$2,$3,'과세 프로필 검사 사원','2021-01-01','3450000.00')",
      [id, orgId, employeeNo],
    );
    created.push(id);
    users[key] = await payrollUser("api-tax-" + key, role, "ORG", orgId, id);
  }
  await seedKnownSalaryProfiles(people);
  const account = await db.query(
    "insert into finance_accounts(code,name,type) values ($1,'검사 식대','EXPENSE') returning id",
    [mealAccount],
  );
  mealId = account.rows[0].id;
  await db.query(
    "insert into day_work_closures(org_id,employee_id,month,version,closed_by,days) values ($1,$2,$3,$4,$5,'[]')",
    [org, employee, month, "c".repeat(64), users.manager.actorId],
  );
});
afterAll(async () => {
  if (!createdOrgs) return;
  const runs = (
    await db.query("select id from payroll_runs where employee_id=any($1)", [
      created,
    ])
  ).rows.map((row) => row.id);
  await db.query(
    "delete from finance_ledger_entries where journal_id=any($1)",
    [runs],
  );
  await db.query("delete from finance_journals where id=any($1)", [runs]);
  await db.query("delete from payroll_runs where id=any($1)", [runs]);
  await db.query("delete from payroll_items where org_id=$1", [org]);
  await db.query("delete from payroll_tax_profiles where employee_id=any($1)", [
    created,
  ]);
  await db.query("delete from day_work_closures where employee_id=any($1)", [
    created,
  ]);
  await deleteKnownSalaryProfiles(created);
  await db.query("delete from command_results where actor_id=any($1)", [
    Object.values(users).map((user) => user.actorId),
  ]);
  await api.cleanup();
  await db.query("delete from employees where id=any($1)", [created]);
  await db.query("delete from organizations where id=any($1)", [[org, other]]);
  if (mealId)
    await db.query("delete from finance_accounts where id=$1", [mealId]);
});

const profile = savedProfile.extend({
  effectiveFrom: z.iso.date(),
  familyCount: z.number().int(),
  eligibleChildren: z.number().int(),
  rate: withholdingRate,
  mealExempt: z.boolean(),
  reason: z.string(),
  status: z.enum(["ACTIVE", "CANCELLED"]),
  canCancel: z.boolean(),
  createdAt: z.iso.datetime(),
  cancelledAt: z.iso.datetime().nullable(),
  cancellationReason: z.string().nullable(),
});
const view = z.strictObject({
  today: z.iso.date(),
  asOf: z.iso.date(),
  employeeId: z.uuid(),
  active: profile.nullable(),
  history: z.array(profile),
  canWrite: z.boolean(),
});
async function readPayrollTaxProfiles(client: Client, query: URLSearchParams) {
  return view.parse(await payrollRequest(client, taxPath + "?" + query));
}
async function writePayrollTaxProfile(client: Client, body: unknown) {
  return savedProfile.parse(await payrollRequest(client, taxPath, body));
}
async function writePayroll(client: Client, body: unknown) {
  return z
    .strictObject({ id: z.uuid() })
    .parse(await payrollRequest(client, "/api/payroll", body));
}
async function readPayroll(client: Client, query: URLSearchParams) {
  const raw = await payrollRequest(client, "/api/payroll?" + query);
  z.object({
    mode: z.enum(["manage", "self"]),
    statement: z.object({ rowVersion: z.number().int() }).nullable(),
  }).parse(raw);
  return raw as PayrollView;
}

it("세무 조회와 등록은 출처, 형식, 인증, 입력을 업무 권한보다 먼저 검사한다", async () => {
  const anon = api.anonymous();
  await expect(payrollRequest(anon, taxPath)).rejects.toMatchObject({
    status: 401,
  });
  await expect(
    payrollRequest(
      anon,
      taxPath,
      {},
      { origin: "https://invalid.example", "content-type": "text/plain" },
    ),
  ).rejects.toMatchObject(denied);
  await expect(
    payrollRequest(anon, taxPath, {}, { "content-type": "text/plain" }),
  ).rejects.toMatchObject({ ...invalid, message: "JSON 요청이 필요합니다" });
  await expect(writePayrollTaxProfile(anon, {})).rejects.toMatchObject({
    status: 401,
  });
  const member = users.employee.client;
  await expect(
    payrollRequest(member, taxPath + "?employeeId=invalid"),
  ).rejects.toMatchObject({
    ...invalid,
    message: "사원과 기준일을 확인하세요.",
  });
  await expect(
    writePayrollTaxProfile(member, new RawBody("{")),
  ).rejects.toMatchObject({
    ...invalid,
    message:
      "효력일, 본인을 포함한 공제대상가족 수, 그보다 적은 적격 자녀 수, 원천징수 비율과 사유를 확인하세요.",
  });
});

// 두 명령에는 optional, default, 배열이 없으며 사유의 앞뒤 공백을 제거한다.
it("과세 프로필의 급여 권한, 조직 범위, 요청 ID와 행 버전을 확인한다", async () => {
  const {
    manager: { client: managerCtx, actorId },
    outsider: { client: outsiderCtx },
    employee: { client: employeeCtx },
  } = users;
  const input = { ...schedule, requestId: randomUUID() };
  await expect(
    writePayrollTaxProfile(employeeCtx, input),
  ).rejects.toMatchObject(denied);
  await expect(
    writePayrollTaxProfile(outsiderCtx, input),
  ).rejects.toMatchObject(missing);
  await expect(
    writePayrollTaxProfile(managerCtx, { ...input, eligibleChildren: 4 }),
  ).rejects.toMatchObject(invalid);
  await expect(
    writePayrollTaxProfile(managerCtx, {
      ...input,
      effectiveFrom: "2020-12-31",
    }),
  ).rejects.toMatchObject({
    ...invalid,
    message: "입사일과 마지막 재직일 사이의 효력일을 입력하세요.",
  });
  const [created, again] = await Promise.all([
    writePayrollTaxProfile(managerCtx, input),
    writePayrollTaxProfile(managerCtx, input),
  ]);
  expect(again).toEqual(created);
  await expect(
    writePayrollTaxProfile(managerCtx, {
      ...input,
      reason: " " + input.reason + " ",
    }),
  ).resolves.toEqual(created);
  await expect(
    writePayrollTaxProfile(managerCtx, { ...input, rate: 120 }),
  ).rejects.toMatchObject(reused);
  await expect(
    writePayrollTaxProfile(managerCtx, { ...input, requestId: randomUUID() }),
  ).rejects.toMatchObject(conflict);
  await expectProfileCommand(
    actorId,
    "payroll.taxProfile",
    payrollTaxProfileCommand.parse(input),
    created,
  );
  await expect(
    readPayrollTaxProfiles(employeeCtx, profiles),
  ).rejects.toMatchObject(denied);
  await expect(
    readPayrollTaxProfiles(outsiderCtx, profiles),
  ).rejects.toMatchObject(missing);
  await expect(
    readPayrollTaxProfiles(managerCtx, profiles),
  ).resolves.toMatchObject({
    canWrite: true,
    active: { id: created.id, canCancel: true },
  });
  await expect(
    readPayrollTaxProfiles(
      managerCtx,
      new URLSearchParams({ employeeId: employee, asOf: "2026-02-28" }),
    ),
  ).resolves.toMatchObject({ active: null, history: [{ id: created.id }] });
  const later = await writePayrollTaxProfile(managerCtx, {
    ...schedule,
    requestId: randomUUID(),
    effectiveFrom: "2026-04-01",
    familyCount: 2,
    eligibleChildren: 0,
  });
  const cancel = {
    action: "cancel",
    requestId: randomUUID(),
    profileId: later.id,
    rowVersion: later.rowVersion,
    reason: "가상 신고서 철회",
  };
  await expect(
    writePayrollTaxProfile(managerCtx, {
      ...cancel,
      rowVersion: later.rowVersion + 1,
    }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "과세 프로필이 변경되었습니다. 다시 조회하세요.",
  });
  await expect(
    writePayrollTaxProfile(outsiderCtx, cancel),
  ).rejects.toMatchObject(missing);
  const cancelled = await writePayrollTaxProfile(managerCtx, cancel);
  expect(cancelled).toEqual({ id: later.id, rowVersion: later.rowVersion + 1 });
  await expect(
    writePayrollTaxProfile(managerCtx, {
      ...cancel,
      reason: " " + cancel.reason + " ",
    }),
  ).resolves.toEqual(cancelled);
  await expect(
    writePayrollTaxProfile(managerCtx, { ...cancel, reason: "다른 근거" }),
  ).rejects.toMatchObject(reused);
  await expect(
    writePayrollTaxProfile(managerCtx, {
      ...cancel,
      requestId: randomUUID(),
      rowVersion: cancelled.rowVersion,
    }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "이미 취소한 과세 프로필입니다.",
  });
  await expectProfileCommand(
    actorId,
    "payroll.taxProfile",
    payrollTaxProfileCommand.parse(cancel),
    cancelled,
  );
  const audits = await db.query(
    "select action,outcome from audit_events where actor_id=$1 and action like 'payroll.taxProfile.%'",
    [actorId],
  );
  expect(audits.rows).toEqual(
    expect.arrayContaining([
      { action: "payroll.taxProfile.schedule", outcome: "SUCCESS" },
      { action: "payroll.taxProfile.schedule", outcome: "FAILED" },
      { action: "payroll.taxProfile.cancel", outcome: "SUCCESS" },
      { action: "payroll.taxProfile.read", outcome: "SUCCESS" },
    ]),
  );
  const deniedAudit = await db.query(
    "select outcome from audit_events where actor_id=$1 and action='payroll.taxProfile.schedule' and outcome='DENIED'",
    [users.employee.actorId],
  );
  expect(deniedAudit.rows).toHaveLength(1);
});

it("지급일 과세 프로필로 소득세와 지방소득세를 계산하고 항목별 계정으로 전기한다", async () => {
  const managerCtx = users.manager.client;
  const employeeCtx = users.employee.client;
  const item = (code: string, name: string, kind: string, extra = {}) => ({
    action: "saveItem",
    requestId: randomUUID(),
    employeeNo: number,
    code,
    name,
    kind,
    enabled: true,
    rowVersion: null,
    ...extra,
  });
  await expect(
    writePayroll(
      managerCtx,
      item("TAX", "근로소득세", "statutoryDeduction", { accountCode: "2200" }),
    ),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    writePayroll(
      managerCtx,
      item("TAX", "근로소득세", "statutoryDeduction", { nonTaxable: "MEAL" }),
    ),
  ).rejects.toMatchObject({ status: 422 });
  await writePayroll(
    managerCtx,
    item("TAX", "근로소득세", "statutoryDeduction"),
  );
  await writePayroll(
    managerCtx,
    item("LOCAL_TAX", "지방소득세", "statutoryDeduction"),
  );
  await writePayroll(
    managerCtx,
    item("MEAL", "식대", "earning", {
      accountCode: mealAccount,
      nonTaxable: "MEAL",
    }),
  );
  await expect(readPayroll(managerCtx, manage)).resolves.toMatchObject({
    taxProfile: {
      effectiveFrom: "2026-03-01",
      familyCount: 4,
      eligibleChildren: 2,
      rate: 100,
      mealExempt: true,
    },
    items: expect.arrayContaining([
      expect.objectContaining({
        code: "MEAL",
        accountCode: mealAccount,
        nonTaxable: "MEAL",
      }),
    ]),
  });

  const calculate = {
    ...target,
    action: "calculate",
    requestId: randomUUID(),
    rowVersion: null,
    payDate,
    statutoryVerification: "",
    withholding: {
      source: "profile",
      itemCode: "TAX",
      localTaxItemCode: "LOCAL_TAX",
    },
    amounts: [{ code: "MEAL", amount: "250000", reason: "가상 식대" }],
  };
  await expect(
    writePayroll(managerCtx, {
      ...calculate,
      requestId: randomUUID(),
      withholding: { ...calculate.withholding, localTaxItemCode: "TAX" },
    }),
  ).rejects.toMatchObject({ status: 422 });
  const result = await writePayroll(managerCtx, calculate);
  await expect(writePayroll(managerCtx, calculate)).resolves.toEqual(result);
  // 지급 3,700,000원 중 비과세 식대 한도 200,000원을 빼면 과세 월급 3,500,000원이다.
  // 2026-03-01 세액표, 가족 4명, 자녀 2명, 100%: 소득세 3,510원, 지방소득세 350원.
  const calculated = await readPayroll(managerCtx, manage);
  expect(calculated).toMatchObject({
    withholdingEvidence: {
      source: "profile",
      itemCode: "TAX",
      incomeTax: "3510",
      taxableMonthly: "3500000",
      nonTaxableAmount: "200000",
      effectiveFrom: "2026-03-01",
      rate: 100,
    },
    localIncomeTaxEvidence: {
      itemCode: "LOCAL_TAX",
      incomeTaxItemCode: "TAX",
      incomeTax: "3510",
      amount: "350",
    },
    statement: {
      status: "calculated",
      gross: "3700000",
      deductions: "3860",
      net: "3696140",
      rowVersion: 1,
    },
  });
  if (calculated.mode !== "manage") throw Error("관리 화면이어야 합니다.");
  expect(calculated.statement?.amounts).toEqual([
    expect.objectContaining({ code: "BASE", accountCode: "5100" }),
    expect.objectContaining({ code: "MEAL", accountCode: mealAccount }),
    expect.objectContaining({
      code: "TAX",
      amount: "3510",
      accountCode: "2300",
    }),
    expect.objectContaining({
      code: "LOCAL_TAX",
      amount: "350",
      accountCode: "2310",
    }),
  ]);

  const manual = {
    ...calculate,
    requestId: randomUUID(),
    rowVersion: 1,
    withholding: {
      inputs: {
        taxableMonthly: "3500000",
        familyCount: 3,
        eligibleChildren: 1,
        rate: 100,
        regularResidentMain: true,
      },
      itemCode: "TAX",
      localTaxItemCode: "LOCAL_TAX",
      expectedTax: "",
      sourceSha256:
        "7b5acca8405fc40ddcc8524db65f067eb5eff267b5a8c2d1b2fde2c129490346",
    },
  };
  const quote = z
    .object({
      incomeTax: z.string(),
      sourceSha256: z.literal(manual.withholding.sourceSha256),
    })
    .parse(
      await payrollRequest(
        managerCtx,
        "/api/payroll/withholding",
        withholdingQuery.parse({ payDate, inputs: manual.withholding.inputs }),
      ),
    );
  manual.withholding.expectedTax = quote.incomeTax;
  await expect(writePayroll(managerCtx, manual)).rejects.toMatchObject({
    status: 422,
  });
  await writePayroll(managerCtx, {
    ...manual,
    withholding: { ...manual.withholding, overrideReason: "가상 수정 신고" },
  });
  await expect(readPayroll(managerCtx, manage)).resolves.toMatchObject({
    withholdingEvidence: {
      source: "manual",
      overrideReason: "가상 수정 신고",
      taxProfileId: expect.any(String),
    },
    statement: { rowVersion: 2 },
  });
  await writePayroll(managerCtx, {
    ...calculate,
    requestId: randomUUID(),
    rowVersion: 2,
  });

  const changed = await writePayrollTaxProfile(managerCtx, {
    ...schedule,
    requestId: randomUUID(),
    effectiveFrom: "2026-03-10",
    familyCount: 1,
    eligibleChildren: 0,
  });
  const finalize = {
    ...target,
    action: "finalize",
    reviewed: true,
    requestId: randomUUID(),
    rowVersion: 3,
  };
  await expect(writePayroll(managerCtx, finalize)).rejects.toMatchObject({
    status: 409,
    message: "과세 프로필이 변경되었습니다. 다시 계산하세요.",
  });
  await writePayrollTaxProfile(managerCtx, {
    action: "cancel",
    requestId: randomUUID(),
    profileId: changed.id,
    rowVersion: changed.rowVersion,
    reason: "가상 입력 오류",
  });
  const finalized = await writePayroll(managerCtx, {
    ...finalize,
    requestId: randomUUID(),
  });
  expect(finalized).toEqual({ id: result.id });

  const ledger = (
    await db.query(
      `select a.code,e.debit,e.credit from finance_ledger_entries e
     join finance_accounts a on a.id=e.account_id where e.journal_id=$1 order by e.ordinal`,
      [result.id],
    )
  ).rows;
  expect(ledger).toEqual([
    { code: "5100", debit: "3450000", credit: "0" },
    { code: mealAccount, debit: "250000", credit: "0" },
    { code: "2200", debit: "0", credit: "3696140" },
    { code: "2300", debit: "0", credit: "3510" },
    { code: "2310", debit: "0", credit: "350" },
  ]);
  // 연계 지급 대사의 전표번호와 버전에는 실행마다 바뀌는 순번, ID와 시각이 들어간다.
  // 조회 원문을 별도로 남기고 DB 전표와 지급 합계를 대조한다.
  const path =
    "/api/payroll/payout?" + new URLSearchParams({ orgId: org, month });
  const payout = await managerCtx.request(
    "GET",
    path,
    undefined,
    {},
    () => true,
  );
  const recordDir =
    (process.env.AX_RECORD_ROOT ?? "output/api-record") +
    "/" +
    (process.env.AX_RECORD_SIDE ?? "next");
  writeFileSync(
    recordDir + "/payroll-tax-profiles-payout.jsonl",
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
    [result.id],
  );
  expect(payout.body).toMatchObject({
    version: expect.stringMatching(/^[a-f0-9]{64}$/),
    totals: {
      count: 1,
      unmatched: 0,
      ledgerPayable: "3696140",
      net: "3696140",
    },
    rows: [
      {
        employeeNo: number,
        reconciliation: "matched",
        journalNo: documentNumber("journal", journal.rows[0].sequence),
      },
    ],
  });
  const snapshot = async () =>
    (
      await db.query("select snapshot from payroll_runs where id=$1", [
        result.id,
      ])
    ).rows;
  const before = await snapshot();
  expect(before).toHaveLength(1);
  const overview = await readPayrollTaxProfiles(managerCtx, profiles);
  const used = overview.history.find(
    (row) => row.effectiveFrom === "2026-03-01" && row.status === "ACTIVE",
  )!;
  expect(used.canCancel).toBe(false);
  // 지급일 기준으로 선택한 프로필은 최근 이력 50건에서 밀려도 확정 급여의 근거다.
  await db.query(
    `insert into payroll_tax_profiles
       (employee_id,org_id,effective_from,family_count,eligible_children,
        withholding_rate,meal_exempt,reason,created_by)
     select $1,$2,date '2027-01-01' + n,1,0,100,false,'이후 가상 과세 기준',$3
     from generate_series(1,50) as days(n)`,
    [employee, org, users.manager.actorId],
  );
  const historical = await readPayrollTaxProfiles(
    managerCtx,
    new URLSearchParams({ employeeId: employee, asOf: payDate }),
  );
  expect(historical.history).toHaveLength(50);
  expect(historical.history.some((row) => row.id === used.id)).toBe(false);
  expect(historical.history[0]).toMatchObject({ canCancel: true });
  expect(historical).toMatchObject({
    canWrite: true,
    active: { id: used.id, rowVersion: used.rowVersion, canCancel: false },
  });
  await expect(
    writePayrollTaxProfile(managerCtx, {
      action: "cancel",
      requestId: randomUUID(),
      profileId: used.id,
      rowVersion: used.rowVersion,
      reason: "확정 후 취소 시도",
    }),
  ).rejects.toMatchObject({
    ...conflict,
    message:
      "확정 급여에 사용한 과세 프로필은 취소할 수 없습니다. 새 효력일로 등록하세요.",
  });
  await writePayrollTaxProfile(managerCtx, {
    ...schedule,
    requestId: randomUUID(),
    effectiveFrom: "2026-03-02",
    familyCount: 1,
    eligibleChildren: 0,
    mealExempt: false,
  });
  await writePayroll(
    managerCtx,
    item("MEAL", "식대", "earning", {
      rowVersion: 1,
      accountCode: null,
      nonTaxable: null,
    }),
  );
  expect(await snapshot()).toEqual(before);
  await expect(readPayroll(managerCtx, manage)).resolves.toMatchObject({
    withholdingEvidence: { incomeTax: "3510", taxableMonthly: "3500000" },
    statement: { status: "finalized", net: "3696140" },
  });

  const self = await readPayroll(
    employeeCtx,
    new URLSearchParams({ mode: "self", month }),
  );
  expect(self).toMatchObject({
    mode: "self",
    taxProfile: {
      effectiveFrom: "2026-03-02",
      familyCount: 1,
      eligibleChildren: 0,
      rate: 100,
      mealExempt: false,
    },
    statement: {
      status: "finalized",
      amounts: expect.arrayContaining([
        expect.objectContaining({ code: "LOCAL_TAX", amount: "350" }),
      ]),
    },
  });
  expect(JSON.stringify(self)).not.toContain("가상 원천징수 신고서");
  expect(self).not.toHaveProperty("withholdingEvidence");
});
