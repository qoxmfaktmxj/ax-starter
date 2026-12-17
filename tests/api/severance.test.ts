import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { PayrollSnapshot } from "../../packages/contracts/payroll";
import type { SeveranceDraftEvidence } from "../../packages/contracts/severance-workspace";
import { db } from "./harness";
import {
  changeSeverance,
  checkSource,
  expectSeverance,
  invalidSeverance,
  readSeverance,
  RetireFixture,
  seedRetirement,
  severanceReused,
  type User,
} from "./fixtures/retirement";

const f = new RetireFixture("APISVR");
const subject = randomUUID(),
  foreign = randomUUID(),
  manager = randomUUID(),
  active = randomUUID();
// 같은 퇴직일의 목록은 처리 건 ID 내림차순으로 정렬된다.
const [retirement, exclusionCase] = [randomUUID(), randomUUID()].sort();
const unfinished = randomUUID(),
  july = randomUUID(),
  august = randomUUID(),
  october = randomUUID(),
  externalPayroll = randomUUID(),
  openPayroll = randomUUID();
const last = "2025-10-15";
let mainHr: User, alt: User, staff: User, boss: User;

function payroll(gross: string, month: string): PayrollSnapshot {
  return {
    employeeNo: "TEST",
    employeeName: "합성 급여",
    gross,
    net: gross,
    deductions: "0",
    payDate: month + "-25",
    statutoryVerification: "합성 증빙",
    benefits: [],
    attendance: {
      version: "a".repeat(64),
      closedAt: "2025-12-01T12:00:00Z",
      plannedMinutes: 1,
      workedMinutes: 1,
    },
    amounts: [
      {
        code: "BASE",
        name: "급여 원천 비공개 항목",
        kind: "earning",
        amount: gross,
        reason: "계좌 검증 내부 값",
      },
    ],
  };
}

beforeAll(async () => {
  await f.setup();
  await f.employee(subject, "0", last);
  await f.employee(foreign, "1", null, f.other);
  await f.employee(manager, "2");
  await f.employee(active, "3");
  mainHr = await f.actor("hr", "HR_ADMIN", "ALL");
  alt = await f.actor("alt", "HR_ADMIN", "ALL");
  staff = await f.actor("self", "PURCHASE_REQUESTER", "SELF", subject);
  boss = await f.actor("manager", "ORG_MANAGER", "ORG", manager);
  await seedRetirement(mainHr.actorId, subject, last, true, [], retirement);
  await seedRetirement(mainHr.actorId, active, last, false, [], unfinished);
  for (const [id, month] of [
    [july, "2025-07"],
    [august, "2025-08"],
    [october, "2025-10"],
    [externalPayroll, "2025-09"],
    [openPayroll, "2025-09"],
  ]) {
    await db.query(
      "insert into payroll_runs(id,employee_id,org_id,month,snapshot,finalized_at) values($1,$2,$3,$4,$5,$6)",
      [
        id,
        id === externalPayroll ? foreign : subject,
        id === externalPayroll ? f.other : f.org,
        month,
        payroll("3000000", month),
        id === openPayroll ? null : "2025-12-01T12:00:00Z",
      ],
    );
  }
});
afterAll(() => f.cleanup());

const evidence: SeveranceDraftEvidence = {
  plan: "STATUTORY",
  continuityConfirmed: true,
  serviceEvidenceRef: "합성 근로계약 및 중간정산 확인",
  scheduledMinutes4Weeks: 9600,
  stableWorkingHours: true,
  wagePeriods: [
    {
      source: "PAYROLL",
      payrollRunId: july,
      from: "2025-07-16",
      to: "2025-07-31",
      amount: "1500000",
      evidenceRef: "합성 7월 귀속 안분 1",
    },
    {
      source: "PAYROLL",
      payrollRunId: august,
      from: "2025-08-01",
      to: "2025-08-31",
      amount: "3000000",
      evidenceRef: "합성 8월 확정급여 원천 2",
      unpaidWage: {
        amount: "140000",
        evidenceRef: "합성 8월 미지급 임금근거 3",
      },
    },
    {
      source: "DIRECT",
      from: "2025-09-01",
      to: "2025-09-30",
      amount: "3000000",
      evidenceRef: "합성 9월 미지급 확인",
    },
    {
      source: "PAYROLL",
      payrollRunId: october,
      from: "2025-10-01",
      to: last,
      amount: "1500000",
      evidenceRef: "합성 10월 귀속 안분 4",
    },
  ],
  excludedPeriods: [
    {
      from: "2025-09-10",
      to: "2025-09-12",
      amount: "300000",
      reason: "WORK_INJURY",
      evidenceRef: "합성 산재 기간 확인",
    },
  ],
  bonus: { amount: "1200000", evidenceRef: "합성 연간 상여 지급 원장" },
  annualLeaveAllowance: {
    amount: "120000",
    evidenceRef: "합성 연차수당 기존 확정 원장",
  },
  ordinaryDailyWage: { amount: "90000.25", evidenceRef: "합성 통상임금 확인" },
};

it("확정된 원천만 읽고, 대사한 초안을 한 번만 확정하며 개인 급여 원본은 노출하지 않는다", async () => {
  const hr = mainHr.client,
    secondHr = alt.client,
    orgManager = boss.client,
    employee = staff.client;
  await expect(readSeverance(hr, "not-a-case")).rejects.toMatchObject({
    status: 404,
    code: "NOT_FOUND",
  });
  await expect(changeSeverance(hr, {})).rejects.toMatchObject(invalidSeverance);
  await expect(readSeverance(orgManager, retirement)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readSeverance(employee, retirement)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readSeverance(hr, unfinished)).rejects.toMatchObject({
    status: 404,
  });
  const view = await readSeverance(hr, retirement);
  expect(view.cases.map((row) => row.id)).toContain(retirement);
  expect(view.cases.map((row) => row.id)).not.toContain(unfinished);
  expect(view.detail?.window).toMatchObject({
    periodStart: "2025-07-16",
    periodEnd: last,
  });
  expect(view.detail?.payroll.map((row) => row.id)).toEqual([
    july,
    august,
    october,
  ]);
  expect(JSON.stringify(view)).not.toContain("계좌 검증 내부 값");

  const start = {
    action: "calculate",
    requestId: randomUUID(),
    caseId: retirement,
    rowVersion: null,
    evidence,
  };
  await expect(changeSeverance(orgManager, start)).rejects.toMatchObject({
    status: 403,
  });
  await expect(changeSeverance(employee, start)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    changeSeverance(hr, {
      ...start,
      evidence: { ...evidence, serviceExclusions: null },
    }),
  ).rejects.toMatchObject(invalidSeverance);
  const rows = evidence.wagePeriods;
  for (const payrollRunId of [externalPayroll, openPayroll]) {
    await expect(
      changeSeverance(hr, {
        ...start,
        evidence: {
          ...evidence,
          wagePeriods: [
            ...rows.slice(0, 2),
            { ...rows[2], source: "PAYROLL", payrollRunId },
            rows[3],
          ],
        },
      }),
    ).rejects.toMatchObject({ status: 422 });
  }
  await expect(
    changeSeverance(hr, {
      ...start,
      evidence: {
        ...evidence,
        wagePeriods: [{ ...rows[0], amount: "3000001" }, ...rows.slice(1)],
      },
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    changeSeverance(hr, {
      ...start,
      evidence: {
        ...evidence,
        wagePeriods: [
          rows[0],
          { ...rows[0], evidenceRef: "같은 급여 원천 두 번째 사용" },
          ...rows.slice(1),
        ],
      },
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    changeSeverance(hr, {
      ...start,
      evidence: {
        ...evidence,
        bonus: { amount: "600000", evidenceRef: rows[2].evidenceRef },
      },
    }),
  ).rejects.toMatchObject({ status: 422 });
  const incomplete = await changeSeverance(hr, {
    ...start,
    evidence: { ...evidence, wagePeriods: rows.slice(1) },
  });
  expect(
    (await readSeverance(hr, retirement)).detail?.draft?.result.status,
  ).toBe("REVIEW_REQUIRED");
  await expect(
    changeSeverance(hr, {
      action: "finalize",
      requestId: randomUUID(),
      caseId: retirement,
      rowVersion: incomplete.rowVersion,
      reviewed: true,
    }),
  ).rejects.toMatchObject({ status: 422 });
  const calculation = {
    ...start,
    requestId: randomUUID(),
    rowVersion: incomplete.rowVersion,
  };
  const draft = await changeSeverance(hr, calculation);
  expect(await changeSeverance(hr, calculation)).toEqual(draft);
  await expectSeverance(mainHr.actorId, calculation, draft, 2);
  await checkSource(retirement);
  await expect(
    changeSeverance(hr, {
      ...calculation,
      evidence: { ...evidence, wagePeriods: [...rows].reverse() },
    }),
  ).rejects.toMatchObject(severanceReused);
  const ready = (await readSeverance(hr, retirement)).detail!.draft!;
  expect(ready.result).toMatchObject({
    status: "CALCULATED",
    periodStart: "2025-07-16",
    periodEnd: last,
    excludedDays: 3,
    ordinaryPeriodWages: "9140000",
    excludedWages: "300000",
    bonusIncluded: "300000.00",
    annualLeaveAllowanceIncluded: "30000.00",
    grossWon: "17910929",
  });
  expect(ready.evidence).toEqual(evidence);
  const finalize = {
    action: "finalize",
    requestId: randomUUID(),
    caseId: retirement,
    rowVersion: draft.rowVersion,
    reviewed: true,
  };
  await expect(changeSeverance(orgManager, finalize)).rejects.toMatchObject({
    status: 403,
  });
  // 버전이 그대로여도 원천 총지급액이 사라지면 재산정은 입력 오류, 확정은 원천 변경이다.
  const missingGross = await db.query(
    "update payroll_runs set snapshot=snapshot-'gross' where id=$1 and employee_id=$2 and snapshot->>'gross'='3000000'",
    [august, subject],
  );
  expect(missingGross.rowCount).toBe(1);
  try {
    await expect(
      changeSeverance(hr, {
        ...calculation,
        requestId: randomUUID(),
        rowVersion: draft.rowVersion,
      }),
    ).rejects.toMatchObject({
      status: 422,
      code: "VALIDATION",
      message: "해당 사원의 확정 급여와 같은 귀속 월을 선택하세요.",
    });
    await expect(changeSeverance(hr, finalize)).rejects.toMatchObject({
      status: 409,
      code: "SEVERANCE_CONFLICT",
      message: "퇴직금 원천이 변경되었습니다. 다시 산정하세요.",
    });
  } finally {
    await db.query(
      "update payroll_runs set snapshot=snapshot || jsonb_build_object('gross','3000000') where id=$1 and employee_id=$2",
      [august, subject],
    );
  }
  expect((await readSeverance(hr, retirement)).detail!.draft).toEqual(ready);
  await db.query(
    "update payroll_runs set row_version=2 where id=$1 and employee_id=$2",
    [august, subject],
  );
  await expect(changeSeverance(hr, finalize)).rejects.toMatchObject({
    status: 409,
  });
  await expect(
    changeSeverance(hr, { ...start, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const updated = await changeSeverance(hr, {
    ...start,
    requestId: randomUUID(),
    rowVersion: draft.rowVersion,
  });
  const main = { ...finalize, rowVersion: updated.rowVersion };
  const other = { ...main, requestId: randomUUID() };
  const outcomes = await Promise.allSettled([
    changeSeverance(hr, main, "finalize"),
    changeSeverance(secondHr, other, "finalize"),
  ]);
  const wins = outcomes.filter((result) => result.status === "fulfilled");
  expect(wins).toHaveLength(1);
  expect(outcomes.find((result) => result.status === "rejected")).toMatchObject(
    { reason: { status: 409 } },
  );
  expect(
    await (outcomes[0].status === "fulfilled"
      ? changeSeverance(hr, main)
      : changeSeverance(secondHr, other)),
  ).toEqual(wins[0].value);
  const winner = outcomes[0].status === "fulfilled" ? mainHr : alt;
  const winning = outcomes[0].status === "fulfilled" ? main : other;
  await expectSeverance(winner.actorId, winning, wins[0].value);
  await expect(
    changeSeverance(winner.client, {
      ...winning,
      rowVersion: winning.rowVersion + 1,
    }),
  ).rejects.toMatchObject(severanceReused);
  await checkSource(retirement);
  const final = (await readSeverance(hr, retirement)).detail!;
  expect(final.draft?.evidence).not.toHaveProperty("serviceExclusions");
  expect(final.draft).toMatchObject({
    rowVersion: updated.rowVersion + 1,
    finalizedAt: expect.any(String),
    result: ready.result,
  });
  await db.query(
    "update employees set hire_date='2021-01-01' where id=$1 and org_id=$2",
    [subject, f.org],
  );
  await db.query(
    "update payroll_runs set snapshot=$2 where id=$1 and employee_id=$3",
    [august, payroll("999", "2025-08"), subject],
  );
  expect((await readSeverance(hr, retirement)).detail).toEqual(final);
  const {
    rows: [storedFinal],
  } = await db.query(
    "select id,snapshot from severance_cases where case_id=$1",
    [retirement],
  );
  const legacyResult = {
    ...storedFinal.snapshot.result,
    ruleVersion: "KR-STATUTORY-SEVERANCE-2026-12-v1",
  };
  delete legacyResult.totalServiceDays;
  delete legacyResult.serviceExcludedDays;
  await db.query("update severance_cases set snapshot=$2 where id=$1", [
    storedFinal.id,
    { ...storedFinal.snapshot, result: legacyResult },
  ]);
  const legacy = (await readSeverance(hr, retirement)).detail!.draft!;
  expect(legacy).toEqual({ ...final.draft, result: legacyResult });
  expect(legacy.result).not.toHaveProperty("serviceExcludedDays");
  await expect(
    changeSeverance(hr, {
      ...start,
      requestId: randomUUID(),
      rowVersion: final.draft!.rowVersion,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (
      await db.query(
        "select actor_id from audit_events where actor_id=any($1) and action='severance.finalize' and outcome='SUCCESS'",
        [[mainHr.actorId, alt.actorId]],
      )
    ).rows,
  ).toEqual([{ actor_id: winner.actorId }]);
});
it("근로기간 제외 근거를 평균임금 제외와 별도로 검토, 재산정하고 확정본에 보존한다", async () => {
  const hr = mainHr.client;
  await db.query(
    "update employees set status='RETIRED',retired_on=$2 where id=$1 and org_id=$3",
    [foreign, last, f.other],
  );
  const caseId = await seedRetirement(
    mainHr.actorId,
    foreign,
    last,
    true,
    [],
    exclusionCase,
  );
  const ordinary: SeveranceDraftEvidence = {
    ...evidence,
    wagePeriods: evidence.wagePeriods.map(
      ({ from, to, amount, evidenceRef }) => ({
        source: "DIRECT",
        from,
        to,
        amount,
        evidenceRef,
      }),
    ),
  };
  const calculate = {
    action: "calculate",
    caseId,
    requestId: randomUUID(),
    rowVersion: null,
    evidence: ordinary,
  };
  const baseline = await changeSeverance(hr, calculate);
  const original = (await readSeverance(hr, caseId)).detail!.draft!.result;
  expect(original.status).toBe("CALCULATED");
  const serviceExclusions = [
    {
      from: "2021-03-01",
      to: "2021-03-10",
      evidenceRef: "합성 개인휴직 승인 및 취업규칙 원천",
      reason: "AGREED_PERSONAL_LEAVE",
      basis: "WORK_RULES",
      protectedPeriodExcluded: false,
    },
  ] satisfies NonNullable<SeveranceDraftEvidence["serviceExclusions"]>;
  const revised = await changeSeverance(hr, {
    ...calculate,
    requestId: randomUUID(),
    rowVersion: baseline.rowVersion,
    evidence: { ...ordinary, serviceExclusions },
  });
  const current = (await readSeverance(hr, caseId)).detail!.draft!;
  expect(current.evidence.serviceExclusions).toEqual(serviceExclusions);
  expect(current.result).toMatchObject({
    status: "CALCULATED",
    serviceDays: original.serviceDays! - 10,
    serviceExcludedDays: 10,
    excludedDays: original.excludedDays,
    excludedWages: original.excludedWages,
    averageDailyWage: original.averageDailyWage,
  });
  const close = {
    action: "finalize",
    caseId,
    requestId: randomUUID(),
    rowVersion: revised.rowVersion,
    reviewed: true,
  };
  await checkSource(caseId);
  const {
    rows: [row],
  } = await db.query(
    "select id,snapshot from severance_cases where case_id=$1",
    [caseId],
  );
  const confirmedReference = [
    { ...serviceExclusions[0], evidenceRef: "합성 근거 번호 교체" },
  ];
  await db.query("update severance_cases set snapshot=$2 where id=$1", [
    row.id,
    {
      ...row.snapshot,
      evidence: { ...ordinary, serviceExclusions: confirmedReference },
    },
  ]);
  await expect(changeSeverance(hr, close)).rejects.toMatchObject({
    status: 409,
  });

  const recalculated = await changeSeverance(hr, {
    ...calculate,
    requestId: randomUUID(),
    rowVersion: revised.rowVersion,
    evidence: { ...ordinary, serviceExclusions: confirmedReference },
  });
  await changeSeverance(hr, { ...close, rowVersion: recalculated.rowVersion });
  await checkSource(caseId);
  const finalized = (await readSeverance(hr, caseId)).detail!.draft!;
  expect(finalized).toMatchObject({
    finalizedAt: expect.any(String),
    result: current.result,
    evidence: { serviceExclusions: confirmedReference },
  });
});

it("오래된 확정 퇴직건을 검색하고 다른 페이지에서도 선택한 상세를 유지한다", async () => {
  const hr = mainHr.client,
    managerContext = boss.client;
  const prefix = "PG-APISVR";
  const sorted = Array.from({ length: 105 }, () => randomUUID()).sort();
  const all = Array.from({ length: 105 }, (_, index) => ({
    id: randomUUID(),
    caseId: sorted[index],
    employeeNo: prefix + "-" + index,
    employeeName: index === 0 ? "합성 목록 %_ 찾기" : "합성 목록 검사",
    retiredOn: index === 0 ? "2024-10-15" : last,
  }));
  const entries = JSON.stringify(all);
  await db.query(
    `insert into employees(id,employee_no,name,org_id,hire_date,status,retired_on)
    select id,"employeeNo","employeeName",$2,'2020-01-01','RETIRED',"retiredOn" from jsonb_to_recordset($1::jsonb)
    as t(id uuid,"employeeNo" text,"employeeName" text,"retiredOn" date)`,
    [entries, f.org],
  );
  await db.query(
    `insert into retirement_cases(id,employee_id,employee_no,employee_name,org_name,retirement_date,reason,status,items,created_by,confirmed_by,confirmed_at)
    select "caseId",id,"employeeNo","employeeName",'합성 퇴직 조직',"retiredOn",'합성 페이지 검증','CONFIRMED','[]',$2,$2,'2025-12-01T00:00:00Z'
    from jsonb_to_recordset($1::jsonb) as t(id uuid,"caseId" uuid,"employeeNo" text,"employeeName" text,"retiredOn" date)`,
    [entries, mainHr.actorId],
  );
  const old = all[0];
  const first = await readSeverance(hr, old.caseId, {
    q: prefix.toLowerCase(),
    page: "1",
  });
  expect(first).toMatchObject({
    total: 105,
    page: 1,
    pageSize: 25,
    hasNext: true,
    detail: {
      caseId: old.caseId,
      employeeNo: old.employeeNo,
      employeeName: old.employeeName,
    },
  });
  expect(first.cases).toHaveLength(25);
  expect(first.cases.some((row) => row.id === old.caseId)).toBe(false);
  const second = await readSeverance(hr, old.caseId, { q: prefix, page: "2" });
  expect(second.detail).toEqual(first.detail);
  expect(
    second.cases.every(
      (row) => !first.cases.some((item) => item.id === row.id),
    ),
  ).toBe(true);
  const ending = await readSeverance(hr, old.caseId, {
    q: prefix,
    page: "999",
  });
  expect(ending).toMatchObject({ total: 105, page: 5, hasNext: false });
  expect(ending.cases).toHaveLength(5);
  expect(ending.cases.at(-1)?.id).toBe(old.caseId);
  const byName = await readSeverance(hr, null, { q: "  %_ 찾기 " });
  expect(byName).toMatchObject({ total: 1, cases: [{ id: old.caseId }] });
  const excluded = await readSeverance(hr, old.caseId, { q: prefix + "없음" });
  expect(excluded).toMatchObject({
    total: 0,
    cases: [],
    detail: { caseId: old.caseId, employeeNo: old.employeeNo },
  });
  await expect(
    readSeverance(hr, null, { q: "가".repeat(81) }),
  ).rejects.toMatchObject({ status: 422 });
  for (const page of ["0", "-1", "1e2", "2.1", "9007199254740999"])
    await expect(readSeverance(hr, null, { page })).rejects.toMatchObject({
      status: 422,
    });
  await expect(
    readSeverance(managerContext, old.caseId, { q: prefix }),
  ).rejects.toMatchObject({ status: 403 });
  const switched = await db.query(
    "update app_users set data_scope='ORG' where id=$1 and org_id=$2 returning role_code",
    [alt.actorId, f.org],
  );
  expect(switched.rows).toEqual([{ role_code: "HR_ADMIN" }]);
  const limitedHr = alt.client;
  await expect(
    readSeverance(limitedHr, old.caseId, { q: prefix }),
  ).rejects.toMatchObject({ status: 403 });
});
