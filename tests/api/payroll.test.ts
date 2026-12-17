import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { api, db, RawBody } from "./harness";
import {
  seedKnownSalaryProfiles,
  invalid,
  denied,
  payrollRequest,
} from "./fixtures/payroll";
import {
  payrollRunFixture,
  payrollClient,
  payPath,
  registerPath,
  checkPayrollCommand,
  readPayroll,
  writePayroll,
  readPayrollRegister,
  reused,
} from "./fixtures/payroll-runs";

const f = payrollRunFixture("APIPAY77", 3);
const [admin, staff, foreign] = f.people;
const employee = staff.id,
  number = staff.employeeNo;
let manager: Awaited<ReturnType<typeof f.user>>,
  own: typeof manager,
  outside: typeof manager;
const month = "2025-04";
const target = { employeeNo: number, month };
const manage = new URLSearchParams({ mode: "manage", ...target });
const self = new URLSearchParams({ mode: "self", ...target });

beforeAll(async () => {
  for (const person of f.people)
    await f.add(
      person,
      "급여 검사 사원",
      person === foreign ? f.otherOrg : f.orgId,
    );
  await seedKnownSalaryProfiles(f.created);
  manager = await f.user("admin", "HR_ADMIN", "ORG", f.orgId, admin.id);
  own = await f.user("staff", "ORG_MANAGER", "ORG", f.orgId, employee);
  outside = await f.user("other", "HR_ADMIN", "ORG", f.otherOrg, foreign.id);
});
it("요청 출처, JSON, 로그인, 계산 입력과 대장 필터 오류를 구분한다", async () => {
  const anon = payrollClient(api.anonymous());
  await expect(
    payrollRequest(
      anon,
      payPath,
      {},
      { origin: "https://invalid.example", "content-type": "text/plain" },
    ),
  ).rejects.toMatchObject(denied);
  await expect(
    payrollRequest(anon, payPath, {}, { "content-type": "text/plain" }),
  ).rejects.toMatchObject({ ...invalid, message: "JSON 요청이 필요합니다" });
  for (const path of [payPath, registerPath])
    await expect(payrollRequest(anon, path)).rejects.toMatchObject({
      status: 401,
    });
  await expect(payrollRequest(anon, payPath, {})).rejects.toMatchObject({
    status: 401,
  });
  await expect(
    writePayroll(own.client, new RawBody("{")),
  ).rejects.toMatchObject({
    ...invalid,
    message:
      "급여 입력 내용을 확인하세요. 계산에는 법정 공제 검증 근거, 확정에는 검토 확인이 필요합니다.",
  });
  await expect(
    readPayroll(manager.client, new URLSearchParams({ mode: "manage", month })),
  ).rejects.toMatchObject({ ...invalid, message: "사번을 입력하세요." });
  await expect(
    readPayrollRegister(
      own.client,
      new URLSearchParams({ month, page: "0", closedOnly: "yes" }),
    ),
  ).rejects.toMatchObject({
    ...invalid,
    message: "급여 귀속월과 조직을 확인하세요.",
  });
});

// 급여 명령에는 default가 없다. 항목의 생략과 null, 금액 배열 순서, 문자열 trim을 구분한다.
it("마감된 근태를 연결하고 확정한 명세서만 본인에게 표시한다", async () => {
  const { client: payrollAdmin, actorId } = manager,
    employeeCtx = own.client,
    outsiderCtx = outside.client;
  const draft = {
    ...target,
    action: "calculate",
    requestId: randomUUID(),
    rowVersion: null,
    payDate: "2025-04-25",
    statutoryVerification: "가상 원천징수 검증표 2025-04 v1",
    amounts: [
      { code: "ALLOW", amount: "150000", reason: "가상 식대 지급" },
      { code: "TAX", amount: "50000", reason: "가상 원천징수 자료 확인" },
    ],
  };
  await expect(readPayroll(outsiderCtx, manage)).rejects.toMatchObject({
    status: 404,
  });
  await expect(readPayroll(employeeCtx, manage)).rejects.toMatchObject({
    status: 403,
  });
  await expect(writePayroll(payrollAdmin, draft)).rejects.toMatchObject({
    status: 409,
  });
  for (const [code, name, kind] of [
    ["ALLOW", "식대", "earning"],
    ["TAX", "근로소득세", "statutoryDeduction"],
  ]) {
    const item = {
      action: "saveItem",
      requestId: randomUUID(),
      employeeNo: number,
      code,
      name,
      kind,
      enabled: true,
      rowVersion: null,
    };
    const inserted = await writePayroll(payrollAdmin, item);
    await expect(
      writePayroll(payrollAdmin, {
        ...item,
        code: " " + code + " ",
        name: " " + name + " ",
      }),
    ).resolves.toEqual(inserted);
    await expect(
      writePayroll(payrollAdmin, {
        ...item,
        accountCode: null,
        nonTaxable: null,
      }),
    ).rejects.toMatchObject(reused);
    await checkPayrollCommand(actorId, item, inserted);
  }
  await f.close(employee, month, actorId, [
    {
      date: "2025-04-15",
      plan: null,
      scheduled: true,
      planned: 480,
      workedMs: 420 * 60_000,
      first: null,
      last: null,
      status: "complete",
      events: [],
    },
  ]);
  await expect(
    writePayroll(payrollAdmin, {
      ...draft,
      amounts: [draft.amounts[0], draft.amounts[0]],
    }),
  ).rejects.toMatchObject({ status: 422, code: "PAYROLL_ITEM" });
  await expect(
    writePayroll(payrollAdmin, {
      ...draft,
      amounts: [{ ...draft.amounts[1], amount: "9999999" }],
    }),
  ).rejects.toMatchObject({ status: 422, code: "PAYROLL_DEDUCTION" });
  const result = await writePayroll(payrollAdmin, draft);
  await expect(writePayroll(payrollAdmin, draft)).resolves.toEqual(result);
  await expect(
    writePayroll(payrollAdmin, { ...draft, payDate: "2025-04-26" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  await expect(readPayroll(employeeCtx, self)).resolves.toMatchObject({
    statement: null,
  });
  await expect(readPayroll(payrollAdmin, manage)).resolves.toMatchObject({
    statement: {
      status: "calculated",
      gross: "3350000",
      deductions: "50000",
      net: "3300000",
      attendance: { plannedMinutes: 480, workedMinutes: 420 },
    },
  });

  await expect(
    writePayroll(payrollAdmin, { ...draft, insurance: null }),
  ).rejects.toMatchObject(invalid);
  await expect(
    writePayroll(payrollAdmin, { ...draft, insurance: [] }),
  ).rejects.toMatchObject(reused);
  await expect(
    writePayroll(payrollAdmin, {
      ...draft,
      amounts: [...draft.amounts].reverse(),
    }),
  ).rejects.toMatchObject(reused);
  await expect(
    writePayroll(payrollAdmin, {
      ...draft,
      amounts: draft.amounts.map((row) => ({
        ...row,
        reason: " " + row.reason + " ",
      })),
    }),
  ).resolves.toEqual(result);
  await checkPayrollCommand(actorId, draft, result);
  // 과거 스냅샷에 법정 검증 근거가 없으면 관리 조회도 null로 표시한다.
  await db.query(
    "update payroll_runs set snapshot=snapshot-'statutoryVerification' where id=$1",
    [result.id],
  );
  try {
    await expect(readPayroll(payrollAdmin, manage)).resolves.toMatchObject({
      statutoryVerification: null,
    });
  } finally {
    await db.query(
      "update payroll_runs set snapshot=jsonb_set(snapshot,'{statutoryVerification}',to_jsonb($2::text)) where id=$1",
      [result.id, draft.statutoryVerification],
    );
  }
  await db.query(
    "update day_work_closures set version=$1 where employee_id=$2 and month=$3",
    ["b".repeat(64), employee, month],
  );
  await expect(
    writePayroll(payrollAdmin, {
      ...target,
      action: "finalize",
      reviewed: true,
      requestId: randomUUID(),
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await writePayroll(payrollAdmin, {
    ...draft,
    requestId: randomUUID(),
    rowVersion: 1,
  });

  await db.query(
    `with policy as (
      insert into benefit_policies(org_id,code,name,payroll_kind,limit_amount,starts_on,ends_on)
      values ($1,'LUNCH','복리후생 지원','earning',50000,'2025-01-01','2025-12-31') returning *)
    insert into benefit_requests(policy_id,policy_version,benefit_name,employee_id,org_id,limit_amount,amount,description,
      status,approved_amount,decided_at,decided_by,payroll_month,payroll_kind)
    select id,row_version,name,$2,org_id,50000,25000,'가상 복리후생','APPROVED',25000,'2025-04-22T10:00:00Z',$3,$4,'earning'
      from policy`,
    [f.orgId, employee, actorId, month],
  );
  const finalize = {
    ...target,
    action: "finalize",
    reviewed: true,
    requestId: randomUUID(),
    rowVersion: 2,
  };
  await expect(writePayroll(payrollAdmin, finalize)).rejects.toMatchObject({
    status: 409,
  });
  await writePayroll(payrollAdmin, {
    ...draft,
    requestId: randomUUID(),
    rowVersion: 2,
  });
  await writePayroll(payrollAdmin, { ...finalize, rowVersion: 3 });
  await expect(
    writePayroll(payrollAdmin, { ...finalize, rowVersion: 3 }),
  ).resolves.toEqual(result);

  await expect(
    writePayroll(payrollAdmin, { ...finalize, rowVersion: 4 }),
  ).rejects.toMatchObject(reused);
  await checkPayrollCommand(actorId, { ...finalize, rowVersion: 3 }, result);
  const [journal] = (
    await db.query(
      'select posting_date::text as "postingDate",lines from finance_journals where id=$1',
      [result.id],
    )
  ).rows;
  expect(journal).toMatchObject({ postingDate: "2025-04-30" });
  expect(journal.lines).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ debit: "3375000", credit: "0" }),
      expect.objectContaining({ debit: "0", credit: "3325000" }),
      expect.objectContaining({ debit: "0", credit: "50000" }),
    ]),
  );
  await expect(
    writePayroll(payrollAdmin, {
      ...draft,
      requestId: randomUUID(),
      rowVersion: 4,
    }),
  ).rejects.toMatchObject({ status: 409 });

  await db.query(
    "update employees set monthly_salary=3900000,name='변경된 이름',status='RETIRED',retired_on='2025-04-27' where id=$1",
    [employee],
  );
  const afterRetirement = new URLSearchParams({
    mode: "manage",
    employeeNo: number,
    month: "2025-05",
  });
  await expect(
    readPayroll(payrollAdmin, afterRetirement),
  ).resolves.toMatchObject({ afterRetirementMonth: true });
  await expect(
    writePayroll(payrollAdmin, {
      ...draft,
      requestId: randomUUID(),
      month: "2025-05",
      payDate: "2025-05-25",
    }),
  ).rejects.toMatchObject({
    status: 409,
    message: "퇴직월 이후의 급여는 처리할 수 없습니다.",
  });
  await expect(readPayroll(employeeCtx, self)).resolves.toMatchObject({
    statement: {
      employeeName: "급여 검사 사원",
      status: "finalized",
      net: "3325000",
      rowVersion: 4,
    },
  });
  await expect(readPayroll(outsiderCtx, self)).resolves.toMatchObject({
    statement: null,
  });
});
