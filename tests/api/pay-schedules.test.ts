import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  payScheduleCommand,
  scheduleAdjustment,
  scheduleMonth,
} from "../../packages/contracts/pay-schedule";
import { withholdingQuery } from "../../packages/contracts/payroll-withholding";
import {
  socialInsuranceEstimateInput,
  type SocialInsuranceEstimateInput,
} from "../../packages/contracts/social-insurance";
import insuranceVectors from "../../crates/rules/tests/fixtures/social-insurance.json";
import { shiftDay } from "../../packages/core/day-work";
import { api, type Client, db, expectUpstream, RawBody } from "./harness";
import { denied, invalid, missing, payrollUser } from "./fixtures/payroll";

const schedules = "/api/payroll/schedules";
// 기대값은 Rust 규칙 시험과 같은 벡터에서 찾는다.
const estimateOf = (input: SocialInsuranceEstimateInput) => {
  const found = insuranceVectors.estimates.find((row) =>
    isDeepStrictEqual(row.input, input),
  );
  if (!found) throw new Error("벡터에 없는 입력: " + JSON.stringify(input));
  return found.output;
};
const withholding = "/api/payroll/withholding";
const insurance = "/api/payroll/insurance-estimate";
const hrId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const orgId = randomUUID();
let hr: Client, staff: Client, scoped: Awaited<ReturnType<typeof payrollUser>>;
let createdOrg = false;
const keys: string[] = [];
function key() {
  const id = randomUUID();
  keys.push(id);
  return id;
}
beforeAll(async () => {
  hr = await api.as("hr-admin");
  staff = await api.as("purchase-user");
  await db.query(
    "insert into organizations(id,code,name) values ($1,'APIPS76','지급 기준 검사 조직')",
    [orgId],
  );
  createdOrg = true;
  scoped = await payrollUser("api-ps76-org", "HR_ADMIN", "ORG", orgId);
});
afterAll(async () => {
  if (!createdOrg) return;
  await db.query("delete from pay_schedules where org_id=$1", [orgId]);
  await db.query("delete from work_calendar_days where org_id=$1", [orgId]);
  await db.query(
    "delete from command_results where actor_id=any($1) and operation in ('payroll.schedule.create','payroll.schedule.cancel') and idempotency_key=any($2)",
    [scoped ? [hrId, scoped.actorId] : [hrId], keys],
  );
  await api.cleanup();
  await db.query("delete from organizations where id=$1", [orgId]);
});

async function request(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const direct =
    process.env.AX_RECORD_SIDE === "rust" &&
    [schedules, withholding, insurance].includes(path.split("?")[0]);
  const res = await (direct ? api.via("rust", client) : client).request(
    body === undefined ? "GET" : "POST",
    path,
    body,
    headers,
  );
  expectUpstream(res, path);
  if (res.status !== 200) {
    const problem = z
      .strictObject({
        code: z.string(),
        message: z.string(),
        correlationId: z.uuid(),
      })
      .parse(res.body);
    throw Object.assign(new Error(problem.message), problem, {
      status: res.status,
    });
  }
  return res.body;
}

const view = z.strictObject({
  today: z.iso.date(),
  organizations: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
  orgId: z.uuid().nullable(),
  canWrite: z.boolean(),
  rules: z.array(
    z.strictObject({
      id: z.uuid(),
      label: z.string(),
      effectiveMonth: scheduleMonth,
      day: z.number().int().nullable(),
      monthOffset: z.number().int(),
      adjustment: scheduleAdjustment,
      cancelled: z.boolean(),
    }),
  ),
  suggestion: z
    .strictObject({
      ruleId: z.uuid(),
      label: z.string(),
      baseDate: z.iso.date(),
      payDate: z.iso.date(),
    })
    .nullable(),
});
async function read(month: string) {
  return view.parse(
    await request(hr, schedules + "?" + new URLSearchParams({ month, orgId })),
  );
}
async function change(
  client: Client,
  input: unknown,
  headers?: Record<string, string>,
) {
  return z
    .strictObject({ id: z.uuid() })
    .parse(await request(client, schedules, input, headers));
}
async function checkCommand(input: unknown, id: string) {
  const parsed = payScheduleCommand.parse(input);
  const { rows } = await db.query(
    `select c.payload_hash, c.result, a.changed_fields from command_results c
       join audit_events a on a.actor_id=c.actor_id and a.action=c.operation
       where c.actor_id=$1 and c.operation=$2 and c.idempotency_key=$3
         and a.outcome='SUCCESS' and a.subject_ids=jsonb_build_array($4::text)`,
    [hrId, "payroll.schedule." + parsed.action, parsed.requestId, id],
  );
  expect(rows).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(parsed))
        .digest("hex"),
      result: { id },
      changed_fields:
        parsed.action === "create"
          ? ["effectiveMonth", "day", "monthOffset", "adjustment", "label"]
          : ["cancelledAt"],
    },
  ]);
}
const conflict = { status: 409, code: "VERSION_CONFLICT" };
const reused = { status: 409, code: "IDEMPOTENCY_KEY_REUSED" };
const create = () => ({
  action: "create",
  requestId: key(),
  previousId: null,
  orgId,
  effectiveMonth: "2096-01",
  label: "검증 지급 기준",
  monthOffset: 1,
  day: 31,
  adjustment: "PREVIOUS",
});
it("출처와 로그인, 입력 검증과 급여 관리 권한의 순서를 경로별로 유지한다", async () => {
  const anon = api.anonymous();
  await expect(request(anon, schedules)).rejects.toMatchObject({ status: 401 });
  for (const path of [schedules, withholding, insurance]) {
    await expect(
      request(
        anon,
        path,
        {},
        { origin: "https://invalid.example", "content-type": "text/plain" },
      ),
    ).rejects.toMatchObject({
      ...denied,
      message: "허용되지 않은 요청 출처입니다",
    });
    await expect(
      request(anon, path, {}, { "content-type": "text/plain" }),
    ).rejects.toMatchObject({ ...invalid, message: "JSON 요청이 필요합니다" });
    await expect(request(anon, path, {})).rejects.toMatchObject({
      status: 401,
    });
  }
  await expect(
    request(staff, schedules + "?month=2096-13"),
  ).rejects.toMatchObject({
    ...invalid,
    message: "조직과 조회 귀속월을 확인하세요.",
  });
  await expect(request(staff, schedules)).rejects.toMatchObject(denied);
  await expect(change(staff, new RawBody("{"))).rejects.toMatchObject({
    ...invalid,
    message: "지급 기준의 조직, 적용 월과 지급일을 확인하세요.",
  });
  await expect(
    request(staff, withholding, new RawBody("{")),
  ).rejects.toMatchObject({
    ...invalid,
    message: "지급일, 과세 월급, 공제대상가족과 자녀 수를 확인하세요.",
  });
  await expect(
    request(staff, insurance, new RawBody("{")),
  ).rejects.toMatchObject(denied);
  const foreign = randomUUID();
  await expect(request(scoped.client, schedules)).resolves.toMatchObject({
    orgId,
    organizations: [{ id: orgId }],
    canWrite: true,
  });
  await expect(
    request(scoped.client, schedules + "?orgId=" + foreign),
  ).rejects.toMatchObject(denied);
  await expect(
    request(hr, schedules + "?orgId=" + foreign),
  ).rejects.toMatchObject(missing);
  const unknown = { ...create(), orgId: foreign };
  await expect(change(scoped.client, unknown)).rejects.toMatchObject(denied);
  await expect(change(hr, unknown)).rejects.toMatchObject(missing);
  await expect(
    change(hr, { ...create(), effectiveMonth: "2000-01" }),
  ).rejects.toMatchObject({
    ...invalid,
    message:
      "현재 귀속월 이후이면서 마지막 기준보다 늦은 적용 월을 선택하세요.",
  });
});

// 두 명령에 optional, default, 배열은 없다. 생성의 previousId와 day는 null과 생략을 구분하며 label만 trim한다.
it("귀속월 지급일은 적용 버전, 월말, 대체 근무일과 연속 휴일을 반영하고 예약 취소 이력을 보존한다", async () => {
  const cmd = create();
  await expect(change(staff, cmd)).rejects.toMatchObject(denied);
  for (const bad of [
    { previousId: undefined },
    { day: undefined },
    { day: 32 },
    { day: "31" },
    { label: "  " },
    { monthOffset: 2 },
  ]) {
    await expect(change(hr, { ...cmd, ...bad })).rejects.toMatchObject(invalid);
  }
  expect((await read("2095-12")).suggestion).toBeNull();
  const first = await change(hr, cmd);
  await expect(
    change(hr, { ...cmd, label: " " + cmd.label + " " }),
  ).resolves.toEqual(first);
  await expect(change(hr, { ...cmd, day: null })).rejects.toMatchObject(reused);
  await checkCommand(cmd, first.id);
  expect((await read("2096-01")).suggestion).toEqual({
    ruleId: first.id,
    label: cmd.label,
    baseDate: "2096-02-29",
    payDate: "2096-02-29",
  });
  expect((await read("2096-02")).suggestion).toMatchObject({
    baseDate: "2096-03-31",
    payDate: "2096-03-30",
  });
  await db.query(
    "insert into work_calendar_days(org_id,date,kind,name,saved_by) values ($1,'2096-03-31','WORKDAY','대체 근무',$2)",
    [orgId, hrId],
  );
  expect((await read("2096-02")).suggestion?.payDate).toBe("2096-03-31");
  const secondInput = {
    ...cmd,
    requestId: key(),
    effectiveMonth: "2096-03",
    monthOffset: 0,
    day: null,
    adjustment: "NEXT",
    previousId: first.id,
  };
  const contenders = await Promise.allSettled(
    [secondInput, { ...secondInput, requestId: key() }].map((body) =>
      change(hr, body, { "x-ax-test-race": "schedule-create" }),
    ),
  );
  const wins = contenders.filter((item) => item.status === "fulfilled");
  expect(wins).toHaveLength(1);
  expect(contenders.find((item) => item.status === "rejected")).toMatchObject({
    reason: {
      ...conflict,
      message: "지급 기준이 변경되었습니다. 다시 조회하세요.",
    },
  });
  const second = wins[0].value;
  await db.query(
    `insert into work_calendar_days(org_id,date,kind,name,saved_by)
     select $1,d,'HOLIDAY','가상 휴무',$2 from unnest($3::date[]) d`,
    [
      orgId,
      hrId,
      Array.from({ length: 17 }, (_, i) => shiftDay("2096-04-30", i)),
    ],
  );
  expect((await read("2096-04")).suggestion).toMatchObject({
    ruleId: second.id,
    baseDate: "2096-04-30",
    payDate: "2096-05-17",
  });
  const cancel = { action: "cancel", requestId: key(), orgId, id: second.id };
  await expect(change(hr, { ...cancel, id: first.id })).rejects.toMatchObject({
    ...conflict,
    message: "마지막 미래 지급 기준만 취소할 수 있습니다.",
  });
  await expect(change(staff, cancel)).rejects.toMatchObject(denied);
  const [a, b] = await Promise.all([change(hr, cancel), change(hr, cancel)]);
  expect(a).toEqual(second);
  expect(b).toEqual(second);
  await expect(change(hr, { ...cancel, id: first.id })).rejects.toMatchObject(
    reused,
  );
  await checkCommand(cancel, second.id);
  const after = await read("2096-04");
  expect(after.suggestion?.ruleId).toBe(first.id);
  expect(after.rules).toMatchObject([
    { id: second.id, cancelled: true },
    { id: first.id, cancelled: false },
  ]);
  const effects = await db.query(
    "select created_by,cancelled_by from pay_schedules where org_id=$1 order by effective_month",
    [orgId],
  );
  expect(effects.rows).toEqual([
    { created_by: hrId, cancelled_by: null },
    { created_by: hrId, cancelled_by: hrId },
  ]);
  const events = await db.query(
    "select action,outcome from audit_events where actor_id=$1 and action='payroll.schedule.create' and outcome='DENIED'",
    [scoped.actorId],
  );
  expect(events.rows).toHaveLength(1);
});

const payDate = "2026-03-01";
const inputs = {
  taxableMonthly: "3500000",
  familyCount: 4,
  eligibleChildren: 2,
  rate: 100,
  regularResidentMain: true,
};
const quote = z.strictObject({
  payDate: z.iso.date(),
  rate: z.number().int(),
  basisTax: z.string(),
  childCredit: z.string(),
  adjustedTax: z.string(),
  incomeTax: z.string(),
  effectiveFrom: z.iso.date(),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceUrl: z.url(),
});
it("지급일 기준 세액표와 자녀 공제, 원천징수 비율, 표 상한과 지원 기간을 검증한다", async () => {
  await expect(
    request(staff, withholding, { payDate, inputs }),
  ).rejects.toMatchObject(denied);
  await expect(
    request(hr, withholding, { payDate: "2024-02-29", inputs }),
  ).rejects.toMatchObject({
    status: 422,
    code: "WITHHOLDING_PERIOD",
    message: "2024년 3월 1일 이후 지급분만 조회할 수 있습니다.",
  });
  for (const bad of [
    { familyCount: 2 },
    { regularResidentMain: false },
    { taxableMonthly: "1.99" },
    { rate: 90 },
    { extra: true },
  ]) {
    await expect(
      request(hr, withholding, { payDate, inputs: { ...inputs, ...bad } }),
    ).rejects.toMatchObject(invalid);
  }
  async function calculate(day: string, options: object = {}) {
    const body = withholdingQuery.parse({
      payDate: day,
      inputs: { ...inputs, ...options },
    });
    return quote.parse(await request(hr, withholding, body));
  }
  await expect(calculate("2026-02-28")).resolves.toMatchObject({
    basisTax: "49340",
    childCredit: "29160",
    incomeTax: "20180",
    effectiveFrom: "2024-03-01",
    sourceSha256:
      "ccb2607de97e64c4828396dec53fb90acf8dd9ed9cf6770d598aa9b83219ca53",
  });
  await expect(calculate(payDate)).resolves.toMatchObject({
    basisTax: "49340",
    childCredit: "45830",
    incomeTax: "3510",
    effectiveFrom: payDate,
    sourceSha256:
      "7b5acca8405fc40ddcc8524db65f067eb5eff267b5a8c2d1b2fde2c129490346",
  });
  await expect(calculate(payDate, { rate: 80 })).resolves.toMatchObject({
    adjustedTax: "2800",
    incomeTax: "2800",
  });
  await expect(calculate(payDate, { rate: 120 })).resolves.toMatchObject({
    adjustedTax: "4210",
    incomeTax: "4210",
  });
  for (const [taxableMonthly, familyCount, incomeTax] of [
    ["1059999", 1, "0"],
    ["1060000", 1, "1040"],
    ["10000000", 1, "1507400"],
    ["10000000", 12, "930840"],
    ["10010000", 1, "1535830"],
    ["88000000", 1, "32992000"],
  ] as const) {
    await expect(
      calculate(payDate, { taxableMonthly, familyCount, eligibleChildren: 0 }),
    ).resolves.toMatchObject({ incomeTax });
  }
});

it("사회보험은 각 보험의 기준액, 제외 여부, 요율과 상하한 적용 월을 반영한다", async () => {
  const base = {
    month: "2026-10",
    pensionMonthlyIncome: "3001999",
    healthMonthlyRemuneration: "5000000",
    employmentMonthlyRemuneration: "1235100",
  };
  await expect(request(staff, insurance, base)).rejects.toMatchObject(denied);
  for (const invalidInput of [
    { month: "2026-13" },
    { pensionMonthlyIncome: undefined },
    { healthMonthlyRemuneration: "2.5" },
    { employmentMonthlyRemuneration: "00" },
  ]) {
    await expect(
      request(hr, insurance, { ...base, ...invalidInput }),
    ).rejects.toMatchObject({
      ...invalid,
      message: "사회보험 귀속월과 보험별 산정 기준액을 확인하세요.",
    });
  }
  for (const month of ["2024-12", "2027-01"]) {
    await expect(
      request(hr, insurance, { ...base, month }),
    ).rejects.toMatchObject({
      status: 422,
      code: "INSURANCE_ESTIMATE_PERIOD",
      message: "사회보험 예상액은 2025년과 2026년 귀속월을 지원합니다.",
    });
  }
  for (const month of [
    "2025-01",
    "2025-06",
    "2025-07",
    "2026-01",
    "2026-06",
    "2026-07",
    "2026-10",
    "2026-11",
    "2026-12",
  ]) {
    const input = socialInsuranceEstimateInput.parse({
      ...base,
      month,
      pensionMonthlyIncome: month.endsWith("-06")
        ? "170123"
        : month.endsWith("-07")
          ? "1000000000"
          : base.pensionMonthlyIncome,
    });
    const result = await request(hr, insurance, input);
    expect(result).toEqual(estimateOf(input));
    if (month === "2026-10")
      expect(result).toMatchObject({ longTermCare: "23620" });
    if (month === "2026-11")
      expect(result).toMatchObject({
        longTermCare: "23610",
        nationalPension: "142540",
        employmentInsurance: "11110",
      });
  }
  const excluded = {
    month: "2026-12",
    pensionMonthlyIncome: null,
    healthMonthlyRemuneration: null,
    employmentMonthlyRemuneration: null,
  };
  await expect(
    request(hr, insurance, { ...excluded, extra: true }),
  ).resolves.toEqual(estimateOf(excluded));
});
