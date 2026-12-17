import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  benefitDecisionCommand,
  benefitPolicyCommand,
  benefitRequestCommand,
  benefitWithdrawCommand,
} from "../../packages/contracts/benefits";
import { businessDate } from "../../packages/core/time-zone";
import { api, db } from "./harness";
import { account } from "./regime-fixtures";
import { timeRequest } from "./time-fixtures";
import {
  decideBenefit,
  expectCommand,
  orderedRace,
  readBenefits,
  saveBenefitPolicy,
  signature,
  submitBenefit,
  withdrawBenefit,
} from "./benefit-fixtures";

const org = randomUUID(),
  otherOrg = randomUUID();
const manager = randomUUID(),
  employee = randomUUID(),
  outsider = randomUUID();
const ids = [manager, employee, outsider];
const employeeNo = "APIBEN1";
const usernames = [
  "api-ben-admin",
  "api-ben-staff",
  "api-ben-foreign",
  "api-ben-alias",
  "api-ben-pay",
];
const profileIds = ids.map((_, i) => "ab570000-0000-4000-8000-00000000000" + i);
const payrollClaims = [
  "ab570000-0000-4000-8000-000000000011",
  "ab570000-0000-4000-8000-000000000012",
];
type Account = Awaited<ReturnType<typeof account>>;
let reviewer: Account,
  applicant: Account,
  foreign: Account,
  linkedAccount: Account,
  payroll: Account;
let createdOrgs = false;
const createdStaff: string[] = [];
const actors: string[] = [];

beforeAll(async () => {
  const occupied = await db.query(
    `select 'org' from organizations where id=any($1) or code in ('APIBENA','APIBENB')
     union all select 'employee' from employees where id=any($2) or employee_no=any($3)
     union all select 'login' from "user" where username=any($4) or email=any($5)
     union all select 'subject' from app_users where issuer='local-password' and subject=any($4)
     union all select 'salary' from payroll_profiles where id=any($6)
     union all select 'claim' from benefit_requests where id=any($7)`,
    [
      [org, otherOrg],
      ids,
      ids.map((_, i) => "APIBEN" + i),
      usernames,
      usernames.map((name) => name + "@password.example.invalid"),
      profileIds,
      payrollClaims,
    ],
  );
  expect(occupied.rows, "복리후생 시험 키 중복").toEqual([]);
  await db.query(
    `insert into organizations(id,code,name) values ($1,'APIBENA','복리후생 검사 조직'),($2,'APIBENB','복리후생 타 조직')`,
    [org, otherOrg],
  );
  createdOrgs = true;
  for (const [i, id] of ids.entries()) {
    await db.query(
      `insert into employees(id,org_id,employee_no,name,hire_date,monthly_salary) values ($1,$2,$3,'복리후생 검사 사원','2020-01-01','2000000.00')`,
      [id, id === outsider ? otherOrg : org, "APIBEN" + i],
    );
    createdStaff.push(id);
    await db.query(
      `insert into payroll_profiles(id,employee_id,org_id,effective_from,monthly_salary,source,evidence_ref,reason)
      select $2,id,org_id,hire_date,monthly_salary,'BASELINE','합성 급여 근거','검사에 알려진 급여 기준' from employees where id=$1`,
      [id, profileIds[i]],
    );
  }
  reviewer = await account(usernames[0], "ORG_MANAGER", org, manager);
  applicant = await account(usernames[1], "PURCHASE_REQUESTER", org, employee);
  foreign = await account(
    usernames[2],
    "PURCHASE_REQUESTER",
    otherOrg,
    outsider,
  );
  linkedAccount = await account(
    usernames[3],
    "PURCHASE_REQUESTER",
    org,
    employee,
  );
  payroll = await account(usernames[4], "HR_ADMIN", org, manager);
  actors.push(
    ...[reviewer, applicant, foreign, linkedAccount, payroll].map(
      (a) => a.actorId,
    ),
  );
});

afterAll(async () => {
  if (!createdOrgs) return;
  await db.query(
    "delete from finance_ledger_entries where journal_id in (select id from payroll_runs where employee_id=any($1))",
    [createdStaff],
  );
  await db.query(
    "delete from finance_journals where id in (select id from payroll_runs where employee_id=any($1))",
    [createdStaff],
  );
  await db.query("delete from command_results where actor_id=any($1)", [
    actors,
  ]);
  await db.query("delete from payroll_runs where employee_id=any($1)", [
    createdStaff,
  ]);
  await db.query("delete from day_work_closures where employee_id=any($1)", [
    createdStaff,
  ]);
  await db.query("delete from benefit_commands where actor_id=any($1)", [
    actors,
  ]);
  await db.query("delete from benefit_requests where employee_id=any($1)", [
    createdStaff,
  ]);
  await db.query("delete from benefit_policies where org_id=$1", [org]);
  await api.cleanup();
  await db.query("delete from payroll_profiles where employee_id=any($1)", [
    createdStaff,
  ]);
  await db.query("delete from employees where id=any($1)", [createdStaff]);
  await db.query("delete from organizations where id=any($1)", [
    [org, otherOrg],
  ]);
});

const alreadyUsed = {
  status: 409,
  code: "CONFLICT",
  message: "이미 사용한 요청 번호입니다.",
};
const policyFields = [
  "cycle",
  "orgId",
  "code",
  "name",
  "limitAmount",
  "startsOn",
  "endsOn",
  "active",
  "payrollKind",
];
const payrollResult = z.strictObject({ id: z.uuid() });
const writePayroll = async (actor: Account, body: unknown) =>
  payrollResult.parse(await timeRequest(actor.client, "/api/payroll", body));

it("기존 1회 정책 생성 및 신청의 요청 번호는 주기 필드 없이 재전송된다", async () => {
  const create = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "OLD-ONCE",
    name: "기존 1회 정책",
    limitAmount: 100000,
    startsOn: "2000-01-01",
    endsOn: "2099-12-31",
    active: true,
    payrollKind: null,
  };
  const {
    rows: [stored],
  } = await db.query(
    `insert into benefit_policies(code,org_id,name,limit_amount,starts_on,ends_on,active)
    values ($1,$2,$3,$4,$5,$6,true) returning id,budget_cycle as cycle`,
    [
      create.code,
      org,
      create.name,
      create.limitAmount,
      create.startsOn,
      create.endsOn,
    ],
  );
  await db.query(
    "insert into benefit_commands(request_id,actor_id,action,signature,result_id) values ($1,$2,'benefits.policy.save',$3,$4)",
    [create.requestId, reviewer.actorId, signature("", create), stored.id],
  );
  expect(await saveBenefitPolicy(reviewer, create)).toEqual({ id: stored.id });
  expect(stored.cycle).toBe("ONCE");
  const request = {
    requestId: randomUUID(),
    policyId: stored.id,
    policyVersion: 1,
    amount: 20000,
    description: "기존 신청",
  };
  const {
    rows: [requested],
  } = await db.query(
    `insert into benefit_requests(employee_id,org_id,policy_id,policy_version,benefit_name,limit_amount,amount,description)
      values ($1,$2,$3,1,$4,$5,$6,$7) returning id,budget_period as "budgetPeriod"`,
    [
      employee,
      org,
      stored.id,
      create.name,
      create.limitAmount,
      request.amount,
      request.description,
    ],
  );
  await db.query(
    "insert into benefit_commands(request_id,actor_id,action,signature,result_id) values ($1,$2,'benefits.request.submit',$3,$4)",
    [
      request.requestId,
      applicant.actorId,
      signature(stored.id, request),
      requested.id,
    ],
  );
  expect(await submitBenefit(applicant, request)).toEqual({ id: requested.id });
  expect(requested.budgetPeriod).toBeNull();
  await expect(
    submitBenefit(applicant, { ...request, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  await withdrawBenefit(applicant, requested.id, {
    requestId: randomUUID(),
    rowVersion: 1,
  });
});

it("월별 지원의 별도 승인 두 건을 같은 귀속월 급여에 각각 한 번 확정한다", async () => {
  const month = (await readBenefits(applicant)).today.slice(0, 7);
  const { id: policyId } = await saveBenefitPolicy(reviewer, {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "PAY-BOTH",
    name: "가상 반복 지원",
    limitAmount: 100000,
    cycle: "MONTHLY",
    startsOn: "2020-01-01",
    endsOn: "2099-12-31",
    active: true,
    payrollKind: "earning",
  });
  const applications: { id: string; amount: string }[] = [];
  for (const approvedAmount of [20000, 30000]) {
    const claim = await submitBenefit(applicant, {
      requestId: randomUUID(),
      policyId,
      policyVersion: 1,
      amount: approvedAmount,
      description: "가상 신청",
    });
    const approve = {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "APPROVED",
      approvedAmount,
      payrollMonth: month,
    };
    expect(await decideBenefit(reviewer, claim.id, approve)).toEqual({
      id: claim.id,
    });
    expect(await decideBenefit(reviewer, claim.id, approve)).toEqual({
      id: claim.id,
    });
    await expectCommand(
      reviewer,
      "benefits.request.decide",
      claim.id,
      benefitDecisionCommand.parse(approve),
      claim.id,
      ["status", "approvedAmount", "payrollMonth"],
    );
    // 급여 명세 행은 승인 ID순이다. 원래 ID의 재전송과 감사 확인을 마친 뒤 급여용 키로 고정한다.
    const stableId = payrollClaims[applications.length];
    expect(
      (
        await db.query(
          "update benefit_requests set id=$1 where id=$2 and employee_id=$3 and policy_id=$4 and status='APPROVED'",
          [stableId, claim.id, employee, policyId],
        )
      ).rowCount,
    ).toBe(1);
    applications.push({ id: stableId, amount: String(approvedAmount) });
  }
  await db.query(
    "insert into day_work_closures(org_id,employee_id,month,version,closed_by,days) values ($1,$2,$3,$4,$5,$6)",
    [
      org,
      employee,
      month,
      "b".repeat(64),
      payroll.actorId,
      JSON.stringify([
        {
          date: month + "-01",
          plan: null,
          scheduled: true,
          planned: 480,
          workedMs: 480 * 60000,
          first: null,
          last: null,
          status: "complete",
          events: [],
        },
      ]),
    ],
  );
  const command = {
    action: "calculate",
    requestId: randomUUID(),
    employeeNo,
    month,
    rowVersion: null,
    payDate: month + "-25",
    statutoryVerification: "가상 확인 근거",
    amounts: [],
  };
  await writePayroll(payroll, command);
  const finalize = {
    action: "finalize",
    reviewed: true,
    requestId: randomUUID(),
    employeeNo,
    month,
    rowVersion: 1,
  };
  const final = await writePayroll(payroll, finalize);
  expect(await writePayroll(payroll, finalize)).toEqual(final);
  const {
    rows: [run],
  } = await db.query(
    'select snapshot, finalized_at as "finalizedAt" from payroll_runs where employee_id=$1 and month=$2',
    [employee, month],
  );
  expect(run.finalizedAt).not.toBeNull();
  expect(run.snapshot.benefits).toHaveLength(2);
  expect(run.snapshot.benefits).toEqual(
    expect.arrayContaining(
      applications.map((row) => expect.objectContaining(row)),
    ),
  );
  expect(run.snapshot).toMatchObject({
    gross: "2050000",
    deductions: "0",
    net: "2050000",
  });
  const view = z
    .object({
      mode: z.literal("manage"),
      benefits: z.array(
        z.object({ id: z.uuid(), amount: z.string() }).passthrough(),
      ),
    })
    .parse(
      await timeRequest(
        payroll.client,
        "/api/payroll?" +
          new URLSearchParams({ mode: "manage", employeeNo, month }),
      ),
    );
  expect(view.benefits).toEqual(run.snapshot.benefits);
});

it.each(["MONTHLY", "ANNUAL"] as const)(
  "%s 복리후생은 대기 금액과 실제 승인액을 합산하고 이전 기간을 분리한다",
  async (cycle) => {
    const create = {
      id: null,
      rowVersion: null,
      requestId: randomUUID(),
      orgId: org,
      code: "BUDGET-" + cycle,
      name: "가상 반복 지원",
      cycle,
      limitAmount: 100000,
      startsOn: "2000-01-01",
      endsOn: "2099-12-31",
      active: true,
    };
    const { id: policyId } = await saveBenefitPolicy(reviewer, create);
    const req = (amount: number) => ({
      policyId,
      policyVersion: 1,
      requestId: randomUUID(),
      amount,
      description: "가상 지원 영수증",
    });
    const balance = async () =>
      (await readBenefits(applicant)).policies.find((p) => p.id === policyId)!;
    const first = req(60000);
    const a = await submitBenefit(applicant, first);
    expect(
      await submitBenefit(applicant, {
        ...first,
        description: " 가상 지원 영수증 ",
      }),
    ).toEqual(a);
    await expectCommand(
      applicant,
      "benefits.request.submit",
      policyId,
      benefitRequestCommand.parse(first),
      a.id,
      ["status", "policyId", "amount", "description"],
    );
    await expect(
      submitBenefit(applicant, { ...first, amount: 1 }),
    ).rejects.toMatchObject(alreadyUsed);
    await expect(submitBenefit(linkedAccount, first)).rejects.toMatchObject(
      alreadyUsed,
    );
    expect(await balance()).toMatchObject({
      pendingAmount: 60000,
      approvedTotal: 0,
      availableAmount: 40000,
    });
    await expect(
      saveBenefitPolicy(reviewer, {
        ...create,
        id: policyId,
        rowVersion: 1,
        limitAmount: 50000,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409 });
    await decideBenefit(reviewer, a.id, {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "APPROVED",
      approvedAmount: 40000,
    });
    expect(await balance()).toMatchObject({
      pendingAmount: 0,
      approvedTotal: 40000,
      availableAmount: 60000,
    });
    await expect(
      saveBenefitPolicy(reviewer, {
        ...create,
        id: policyId,
        rowVersion: 1,
        limitAmount: 39000,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409 });
    const concurrent = await Promise.allSettled([
      submitBenefit(linkedAccount, req(60000), cycle),
      submitBenefit(applicant, req(60000), cycle),
    ]);
    expect(concurrent.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(concurrent.find((r) => r.status === "rejected")).toMatchObject({
      reason: { status: 409 },
    });
    const pending = concurrent.find((r) => r.status === "fulfilled")!;
    expect(await balance()).toMatchObject({ availableAmount: 0 });
    await withdrawBenefit(applicant, pending.value.id, {
      requestId: randomUUID(),
      rowVersion: 1,
    });
    expect(await balance()).toMatchObject({ availableAmount: 60000 });
    const today = (await readBenefits(applicant)).today;
    const period = today.slice(0, cycle === "MONTHLY" ? 7 : 4);
    expect(
      (await readBenefits(applicant)).history.find((r) => r.id === a.id)
        ?.budgetPeriod,
    ).toBe(period);
    const starts = cycle === "MONTHLY" ? period + "-01" : period + "-01-01";
    const prior = new Date(
      new Date(starts + "T00:00:00+09:00").getTime() -
        (cycle === "MONTHLY" ? 1 : 2),
    );
    await db.query(
      "update benefit_requests set budget_period=$1,submitted_at=$2 where id=$3 and employee_id=$4",
      [
        businessDate(prior).slice(0, cycle === "MONTHLY" ? 7 : 4),
        prior,
        a.id,
        employee,
      ],
    );
    expect(await balance()).toMatchObject({
      approvedTotal: 0,
      availableAmount: 100000,
    });
    await expect(
      saveBenefitPolicy(reviewer, {
        ...create,
        id: policyId,
        rowVersion: 1,
        requestId: randomUUID(),
        cycle: "ONCE",
      }),
    ).rejects.toMatchObject({ status: 422 });
  },
);

it("급여 반영 유형은 신청 시점으로 고정하고 확정된 월의 신규 반영을 막는다", async () => {
  const create = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "PAY-TEST",
    name: "합성 급여 반영",
    limitAmount: 50_000,
    startsOn: "2020-01-01",
    endsOn: "2100-12-31",
    active: true,
    payrollKind: "earning",
  };
  const { id: policyId } = await saveBenefitPolicy(reviewer, create);
  const { id } = await submitBenefit(applicant, {
    requestId: randomUUID(),
    policyId,
    policyVersion: 1,
    amount: 45_000,
    description: "합성 신청 사유",
  });
  await saveBenefitPolicy(reviewer, {
    ...create,
    id: policyId,
    rowVersion: 1,
    requestId: randomUUID(),
    payrollKind: "companyDeduction",
  });
  await db.query(
    "insert into payroll_runs(employee_id,org_id,month,finalized_at,snapshot) values ($1,$2,'2099-12',now(),$3)",
    [
      employee,
      org,
      {
        employeeNo: "SYNTH",
        employeeName: "복리후생 검사 사원",
        payDate: "2099-12-25",
        statutoryVerification: "합성 검사",
        benefits: [],
        amounts: [],
        attendance: {
          version: "1",
          closedAt: "2099-12-25T00:00:00Z",
          plannedMinutes: 0,
          workedMinutes: 0,
        },
        gross: "0",
        deductions: "0",
        net: "0",
      },
    ],
  );
  const approval = {
    requestId: randomUUID(),
    rowVersion: 1,
    decision: "APPROVED",
    approvedAmount: 40_000,
  };
  await expect(decideBenefit(reviewer, id, approval)).rejects.toMatchObject({
    status: 422,
  });
  await expect(
    decideBenefit(reviewer, id, { ...approval, payrollMonth: "2099-12" }),
  ).rejects.toMatchObject({ status: 409 });
  await decideBenefit(reviewer, id, { ...approval, payrollMonth: "2100-01" });
  await expect(
    withdrawBenefit(applicant, id, { requestId: randomUUID(), rowVersion: 2 }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await readBenefits(applicant)).history.find((row) => row.id === id),
  ).toMatchObject({
    status: "APPROVED",
    payrollKind: "earning",
    payrollMonth: "2100-01",
    approvedAmount: 40000,
  });
});

it("신청 당시 기준을 보존하며 조직 범위, 동시 중복, 승인과 감사의 원자성을 검사한다", async () => {
  const policy = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "WELL",
    name: "건강 지원",
    limitAmount: 100_000,
    startsOn: "2020-01-01",
    endsOn: "2099-12-31",
    active: true,
  };
  await expect(
    saveBenefitPolicy(reviewer, { ...policy, orgId: otherOrg }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(saveBenefitPolicy(applicant, policy)).rejects.toMatchObject({
    status: 403,
  });
  const { id: policyId } = await saveBenefitPolicy(reviewer, policy);
  expect(
    await saveBenefitPolicy(reviewer, {
      ...policy,
      name: " 건강 지원 ",
      code: " WELL ",
      payrollKind: null,
    }),
  ).toEqual({ id: policyId });
  await expect(
    saveBenefitPolicy(reviewer, { ...policy, cycle: "ONCE" }),
  ).rejects.toMatchObject(alreadyUsed);
  await expectCommand(
    reviewer,
    "benefits.policy.save",
    "",
    benefitPolicyCommand.parse(policy),
    policyId,
    policyFields,
  );
  await expect(
    saveBenefitPolicy(reviewer, { ...policy, limitAmount: 120_000 }),
  ).rejects.toMatchObject(alreadyUsed);
  expect((await readBenefits(foreign)).policies).toEqual([]);
  expect((await readBenefits(applicant)).policies).toContainEqual(
    expect.objectContaining({ id: policyId, rowVersion: 1 }),
  );
  const application = {
    requestId: randomUUID(),
    policyId,
    policyVersion: 1,
    amount: 90_000,
    description: "합성 신청 사유",
  };
  await expect(submitBenefit(foreign, application)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    submitBenefit(applicant, { ...application, amount: 100_001 }),
  ).rejects.toMatchObject({ status: 422 });
  const results = await Promise.allSettled([
    submitBenefit(applicant, application, "once"),
    submitBenefit(
      applicant,
      { ...application, requestId: randomUUID() },
      "once",
    ),
  ]);
  const winners = results.filter((result) => result.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const { id } = winners[0].value;
  const stored = (await readBenefits(applicant)).history[0];
  expect(stored).toMatchObject({
    id,
    limitAmount: 100_000,
    amount: 90_000,
    rowVersion: 1,
  });
  expect((await readBenefits(foreign)).history).toEqual([]);
  expect((await readBenefits(reviewer)).inbox).toEqual([stored]);
  const update = {
    ...policy,
    requestId: randomUUID(),
    id: policyId,
    rowVersion: 1,
    limitAmount: 50_000,
  };
  await saveBenefitPolicy(reviewer, update);
  await expect(
    saveBenefitPolicy(reviewer, { ...update, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const approval = {
    requestId: randomUUID(),
    rowVersion: 1,
    decision: "APPROVED",
    approvedAmount: 80_000,
  };
  await expect(decideBenefit(applicant, id, approval)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    decideBenefit(reviewer, id, { ...approval, approvedAmount: 90_001 }),
  ).rejects.toMatchObject({ status: 422 });
  const processed = await orderedRace(
    employee,
    () => decideBenefit(reviewer, id, approval, "decision"),
    () =>
      decideBenefit(
        reviewer,
        id,
        {
          requestId: randomUUID(),
          rowVersion: 1,
          decision: "REJECTED",
          reason: "합성 사유",
        },
        "decision",
      ),
  );
  expect(processed[0]).toEqual({ status: "fulfilled", value: { id } });
  expect(processed[1]).toMatchObject({
    status: "rejected",
    reason: { status: 409, code: "CONFLICT" },
  });
  const result = (await readBenefits(applicant)).history[0];
  expect(result).toMatchObject({
    id,
    limitAmount: 100_000,
    rowVersion: 2,
    status: "APPROVED",
    approvedAmount: 80_000,
  });
  expect(
    await decideBenefit(reviewer, id, { ...approval, payrollMonth: null }),
  ).toEqual({ id });
  await expectCommand(
    reviewer,
    "benefits.request.decide",
    id,
    benefitDecisionCommand.parse(approval),
    id,
    ["status", "approvedAmount"],
  );
  await expect(
    decideBenefit(reviewer, id, { ...approval, approvedAmount: 70000 }),
  ).rejects.toMatchObject(alreadyUsed);
  expect((await readBenefits(reviewer)).inbox).toEqual([]);
  const { rows: audit } = await db.query(
    "select action from audit_events where actor_id=any($1) and subject_ids->>0=any($2) and outcome='SUCCESS'",
    [
      [reviewer.actorId, applicant.actorId],
      [id, policyId],
    ],
  );
  expect(audit.map((event) => event.action).sort()).toEqual([
    "benefits.policy.save",
    "benefits.policy.save",
    "benefits.request.decide",
    "benefits.request.submit",
  ]);
});

it("본인 접수 건만 회수하고 과거 신청과 급여 기준을 보존한 채 재신청한다", async () => {
  const policy = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "WITHDRAW",
    name: "회수 검사 지원",
    limitAmount: 100_000,
    startsOn: "2020-01-01",
    endsOn: "2099-12-31",
    active: true,
    payrollKind: "earning",
  };
  const { id: policyId } = await saveBenefitPolicy(reviewer, policy);
  const initial = {
    requestId: randomUUID(),
    policyId,
    policyVersion: 1,
    amount: 90_000,
    description: "처음 신청 사유",
  };
  const { id } = await submitBenefit(applicant, initial);
  const original = (await readBenefits(applicant)).history.find(
    (row) => row.id === id,
  );
  const withdrawal = { requestId: randomUUID(), rowVersion: 1 };
  await expect(withdrawBenefit(reviewer, id, withdrawal)).rejects.toMatchObject(
    { status: 404 },
  );
  await expect(withdrawBenefit(foreign, id, withdrawal)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    withdrawBenefit(applicant, id, { ...withdrawal, rowVersion: 2 }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await readBenefits(applicant)).policies.some((row) => row.id === policyId),
  ).toBe(false);
  const results = await Promise.all([
    withdrawBenefit(applicant, id, withdrawal),
    withdrawBenefit(applicant, id, withdrawal),
  ]);
  expect(results).toEqual([{ id }, { id }]);
  await expect(
    withdrawBenefit(applicant, id, { ...withdrawal, rowVersion: 2 }),
  ).rejects.toMatchObject(alreadyUsed);
  await expect(
    withdrawBenefit(applicant, id, {
      ...withdrawal,
      requestId: initial.requestId,
    }),
  ).rejects.toMatchObject(alreadyUsed);
  await expect(
    withdrawBenefit(applicant, id, { requestId: randomUUID(), rowVersion: 2 }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    decideBenefit(reviewer, id, {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "APPROVED",
      approvedAmount: 80_000,
      payrollMonth: "2099-10",
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await readBenefits(reviewer)).inbox.some((row) => row.id === id),
  ).toBe(false);
  const after = await readBenefits(applicant);
  expect(after.policies).toContainEqual(
    expect.objectContaining({ id: policyId }),
  );
  expect(after.history.find((row) => row.id === id)).toEqual({
    ...original,
    status: "WITHDRAWN",
    rowVersion: 2,
    withdrawnAt: expect.any(String),
  });
  const later = await submitBenefit(applicant, {
    ...initial,
    requestId: randomUUID(),
    description: "다시 신청",
  });
  expect(later.id).not.toBe(id);
  await expect(
    withdrawBenefit(applicant, later.id, withdrawal),
  ).rejects.toMatchObject(alreadyUsed);
  const competing = await orderedRace(
    employee,
    () =>
      withdrawBenefit(
        applicant,
        later.id,
        { requestId: randomUUID(), rowVersion: 1 },
        "withdraw",
      ),
    () =>
      decideBenefit(
        reviewer,
        later.id,
        {
          requestId: randomUUID(),
          rowVersion: 1,
          decision: "APPROVED",
          approvedAmount: 80_000,
          payrollMonth: "2099-10",
        },
        "withdraw",
      ),
  );
  expect(competing[0]).toEqual({
    status: "fulfilled",
    value: { id: later.id },
  });
  expect(competing[1]).toMatchObject({
    status: "rejected",
    reason: { status: 409, code: "CONFLICT" },
  });
  await expectCommand(
    applicant,
    "benefits.request.withdraw",
    id,
    benefitWithdrawCommand.parse(withdrawal),
    id,
    ["status", "decidedAt", "decidedBy"],
  );
});

it("전사 관리자는 사원 소속만 바뀌어도 본인 신청을 결재하거나 새로 신청할 수 없다", async () => {
  const { id: policyId } = await saveBenefitPolicy(reviewer, {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "API-SELF",
    name: "가상 전사 관리자 지원",
    cycle: "MONTHLY",
    limitAmount: 100000,
    startsOn: "2000-01-01",
    endsOn: "2099-12-31",
    active: true,
  });
  const claim = () => ({
    requestId: randomUUID(),
    policyId,
    policyVersion: 1,
    amount: 1000,
    description: "전사 관리자 본인 신청",
  });
  const approve = await submitBenefit(payroll, claim());
  const reject = await submitBenefit(payroll, claim());
  const ids = [approve.id, reject.id];
  try {
    // 계정의 조직과 사원 연결은 유지하고 사원 소속만 변경한다.
    const moved = await db.query(
      "update employees set org_id=$1 where id=$2 and org_id=$3",
      [otherOrg, manager, org],
    );
    expect(moved.rowCount).toBe(1);
    const view = await readBenefits(payroll);
    expect(view).toMatchObject({
      canManageGlobal: true,
      canManage: true,
      canApply: false,
      policies: [],
      history: [],
    });
    expect.soft(view.inbox.filter((row) => ids.includes(row.id))).toEqual([]);
    const forbidden = { status: 403, code: "FORBIDDEN" };
    await expect(submitBenefit(payroll, claim())).rejects.toMatchObject(
      forbidden,
    );
    for (const [id, decision] of [
      [approve.id, { decision: "APPROVED", approvedAmount: 1000 }],
      [reject.id, { decision: "REJECTED", reason: "본인 반려 검사" }],
    ] as const) {
      const result = await decideBenefit(payroll, id, {
        ...decision,
        requestId: randomUUID(),
        rowVersion: 1,
      }).catch((error: unknown) => error);
      expect.soft(result).toMatchObject(forbidden);
    }
    const { rows } = await db.query(
      `select status,row_version,decided_by,decided_at from benefit_requests where employee_id=$1 and policy_id=$2`,
      [manager, policyId],
    );
    expect.soft(rows).toEqual(
      ids.map(() => ({
        status: "PENDING",
        row_version: 1,
        decided_by: null,
        decided_at: null,
      })),
    );
    expect
      .soft(
        (
          await db.query(
            "select request_id from benefit_commands where action='benefits.request.decide' and result_id=any($1)",
            [ids],
          )
        ).rows,
      )
      .toEqual([]);
    expect(
      (
        await db.query(
          "select id from audit_events where action='benefits.request.decide' and outcome='SUCCESS' and subject_ids->>0=any($1)",
          [ids],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await db.query("update employees set org_id=$1 where id=$2 and org_id=$3", [
      org,
      manager,
      otherOrg,
    ]);
  }
});

// 네 명령 모두 배열/중첩 배열이 없다. 신청과 회수는 optional/default가 없고 회수는 변환도 없다.
it("엄격한 입력 계약, 반려 사유, 자기 결재 제한과 페이지 경계를 검사한다", async () => {
  const create = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "API-PAGE",
    name: "가상 반려 검증",
    cycle: "MONTHLY",
    limitAmount: 100000,
    startsOn: "2000-01-01",
    endsOn: "2099-12-31",
    active: true,
  };
  const validation = (message: string) => ({
    status: 422,
    code: "VALIDATION",
    message,
  });
  await expect(
    saveBenefitPolicy(reviewer, { ...create, cycle: null }),
  ).rejects.toMatchObject(validation("지원항목, 한도, 유효기간을 확인하세요."));
  const { id: policyId } = await saveBenefitPolicy(reviewer, create);
  const claim = {
    requestId: randomUUID(),
    policyId,
    policyVersion: 1,
    amount: 1000,
    description: "반려 검사",
  };
  await expect(
    submitBenefit(applicant, { ...claim, amount: "1000" }),
  ).rejects.toMatchObject(
    validation("지원항목, 신청 금액, 신청 사유를 확인하세요."),
  );
  await expect(
    submitBenefit(applicant, { ...claim, policyVersion: 2 }),
  ).rejects.toMatchObject({
    status: 409,
    code: "CONFLICT",
    message: "선택한 기준이 변경되었습니다. 목록을 다시 조회하세요.",
  });
  const { id } = await submitBenefit(applicant, claim);
  const reject = {
    requestId: randomUUID(),
    decision: "REJECTED",
    rowVersion: 1,
    reason: "  합성 반려 근거  ",
  };
  const withdraw = { requestId: randomUUID(), rowVersion: 1 };
  const missing = {
    status: 404,
    code: "NOT_FOUND",
    message: "신청서를 찾을 수 없습니다.",
  };
  await expect(decideBenefit(reviewer, "bad-id", reject)).rejects.toMatchObject(
    missing,
  );
  await expect(
    withdrawBenefit(applicant, "bad-id", withdraw),
  ).rejects.toMatchObject(missing);
  await expect(
    decideBenefit(reviewer, id, { ...reject, reason: " " }),
  ).rejects.toMatchObject(validation("승인 금액 또는 반려 사유를 확인하세요."));
  await expect(
    withdrawBenefit(applicant, id, { ...withdraw, rowVersion: null }),
  ).rejects.toMatchObject(validation("회수할 신청 정보를 확인하세요."));
  expect(await decideBenefit(reviewer, id, reject)).toEqual({ id });
  expect(
    await decideBenefit(reviewer, id, { ...reject, reason: "합성 반려 근거" }),
  ).toEqual({ id });
  await expectCommand(
    reviewer,
    "benefits.request.decide",
    id,
    benefitDecisionCommand.parse(reject),
    id,
    ["status", "reason"],
  );
  expect((await readBenefits(applicant)).history[0]).toMatchObject({
    id,
    status: "REJECTED",
    reason: "합성 반려 근거",
    approvedAmount: null,
    rowVersion: 2,
  });
  const own = await submitBenefit(reviewer, {
    ...claim,
    requestId: randomUUID(),
  });
  await expect(
    decideBenefit(reviewer, own.id, { ...reject, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  expect((await readBenefits(reviewer)).inbox).toEqual([]);
  const period = (await readBenefits(applicant)).today.slice(0, 7);
  await db.query(
    `insert into benefit_requests(employee_id,org_id,policy_id,policy_version,benefit_name,limit_amount,budget_period,amount,description,submitted_at)
     select $1,$2,$3,1,$4,100000,$5,1000,'대기 '||i,now()+i*interval '1 second' from generate_series(1,21) as i`,
    [employee, org, policyId, create.name, period],
  );
  const first = await readBenefits(reviewer, "?inboxPage=0&inboxPage=2");
  expect(first.inboxPageCount).toBe(2);
  expect(first.inbox).toHaveLength(20);
  expect(first.inbox[0].description).toBe("대기 21");
  const last = await readBenefits(reviewer, "?inboxPage=100000");
  expect(last.inbox.map((item) => item.description)).toEqual(["대기 1"]);
  const history = await readBenefits(applicant, "?historyPage=bad");
  expect(history.history).toHaveLength(20);
  expect(history.policies.find((p) => p.id === policyId)).toMatchObject({
    pendingAmount: 21000,
    approvedTotal: 0,
    availableAmount: 79000,
  });
  expect(
    (await readBenefits(applicant, "?historyPage=999")).history[0].description,
  ).toBe("대기 1");
});
