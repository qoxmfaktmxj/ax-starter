import { createHash, randomUUID } from "node:crypto";
import { expect } from "vitest";
import { z } from "zod";
import {
  retirementCommand,
  retirementStatuses,
} from "../../../packages/contracts/retirement";
import {
  severanceCommand,
  severanceDraftEvidence,
  type SeveranceWorkspace,
  type SeveranceStoredDraft,
} from "../../../packages/contracts/severance-workspace";
import { calculateSeverance } from "../../../packages/core/severance";
import { api, db, type Client } from "../harness";
import { payrollRequest, payrollUser, savedProfile } from "./payroll";

export const retirementPath = "/api/retirement",
  severancePath = "/api/severance";
export const retirementReused = {
  status: 409,
  code: "RETIREMENT_CONFLICT",
  message: "요청 ID가 다른 내용에 사용되었습니다.",
};
export const severanceReused = {
  status: 409,
  code: "IDEMPOTENCY_KEY_REUSED",
  message: "같은 요청 ID의 내용이 다릅니다.",
};
export const invalidSeverance = {
  status: 422,
  code: "VALIDATION",
  message: "퇴직금 대상, 산정 기준과 증빙 입력을 확인하세요.",
};
const id = z.uuid();
const saved = z.strictObject({ id });
const checklist = saved.extend({
  code: z.string(),
  title: z.string(),
  required: z.boolean(),
});
const person = { employeeNo: z.string(), orgName: z.string() };
const row = saved.extend({
  ...person,
  employeeName: z.string(),
  date: z.iso.date(),
  rowVersion: z.int(),
  status: z.enum(retirementStatuses),
  confirmedAt: z.iso.datetime().nullable(),
});
const overview = z.strictObject({
  today: z.iso.date(),
  items: z.array(checklist),
  employees: z.array(saved.extend({ ...person, name: z.string() })),
  cases: z.array(row),
  selected: row
    .extend({
      reason: z.string(),
      items: z.array(
        checklist.extend({
          checkedAt: z.iso.datetime().nullable(),
          checkedBy: id.nullable(),
        }),
      ),
    })
    .nullable(),
  hasNextPage: z.boolean(),
});
const retired = {
  ...person,
  employeeName: z.string(),
  retiredOn: z.iso.date(),
};
const workspace = z.strictObject({
  page: z.int(),
  pageSize: z.int(),
  total: z.int(),
  hasNext: z.boolean(),
  cases: z.array(saved.extend(retired)),
  detail: z
    .strictObject({
      ...retired,
      caseId: id,
      hireDate: z.iso.date(),
      window: z
        .looseObject({ periodStart: z.iso.date(), periodEnd: z.iso.date() })
        .nullable(),
      payroll: z.array(
        saved.extend({
          month: z.string(),
          gross: z.string(),
          finalizedAt: z.iso.datetime(),
        }),
      ),
      draft: savedProfile
        .extend({
          evidence: severanceDraftEvidence,
          result: z.looseObject({
            status: z.string(),
            ruleVersion: z.string(),
          }),
          finalizedAt: z.iso.datetime().nullable(),
          settlement: z
            .looseObject({
              journalId: id,
              journalNo: z.string(),
              settledAt: z.iso.datetime(),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

const direct = (c: Client) =>
  process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", c) : c;
export async function getRetirement(
  c: Client,
  query: { employee?: string; caseId?: string; page?: number } = {},
) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    params.set(key, String(value));
  return overview.parse(
    await payrollRequest(
      direct(c),
      retirementPath + (params.size ? "?" + params : ""),
    ),
  );
}
export async function changeRetirement(c: Client, body: unknown) {
  return saved.parse(await payrollRequest(direct(c), retirementPath, body));
}
export async function readSeverance(
  c: Client,
  caseId: string | null,
  query: Record<string, string> = {},
): Promise<SeveranceWorkspace> {
  const params = new URLSearchParams(query);
  if (caseId !== null) params.set("caseId", caseId);
  return workspace.parse(
    await payrollRequest(
      direct(c),
      severancePath + (params.size ? "?" + params : ""),
    ),
  ) as SeveranceWorkspace;
}
export async function changeSeverance(c: Client, body: unknown, race?: string) {
  return savedProfile.parse(
    await payrollRequest(
      direct(c),
      severancePath,
      body,
      race ? { "x-ax-test-race": race } : undefined,
    ),
  );
}

export const retireFields = {
  createItem: ["code", "title", "required"],
  createCase: ["date", "status"],
  checkItem: ["items"],
  confirm: ["status", "retiredOn", "active", "authzVersion"],
  cancel: ["status"],
};
export const severanceFields = {
  calculate: ["snapshot", "rowVersion"],
  finalize: ["finalizedBy", "finalizedAt", "rowVersion"],
  settle: ["settlement", "journalId", "settledBy", "settledAt", "rowVersion"],
};
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function expectRetirement(
  actor: string,
  raw: unknown,
  result: { id: string },
  subjects: string[],
) {
  const parsed = retirementCommand.parse(raw);
  const action = "retirement." + parsed.action;
  const { rows } = await db.query(
    `select payload_hash,result,http_status,authz_version from command_results
     where actor_id=$1 and operation='retirement.change' and idempotency_key=$2`,
    [actor, parsed.requestId],
  );
  expect(rows).toEqual([
    { payload_hash: hash(parsed), result, http_status: 200, authz_version: 1 },
  ]);
  const events = await db.query(
    `select subject_ids,changed_fields from audit_events where actor_id=$1 and action=$2 and outcome='SUCCESS' and subject_ids=$3::jsonb`,
    [actor, action, JSON.stringify(subjects)],
  );
  expect(events.rows).toEqual([
    { subject_ids: subjects, changed_fields: retireFields[parsed.action] },
  ]);
}

export async function expectSeverance(
  actor: string,
  raw: unknown,
  result: { id: string; rowVersion: number },
  count = 1,
) {
  const parsed = severanceCommand.parse(raw);
  const op = "severance." + parsed.action;
  const { rows } = await db.query(
    "select payload_hash,result,http_status from command_results where actor_id=$1 and operation=$2 and idempotency_key=$3",
    [actor, op, parsed.requestId],
  );
  expect(rows).toEqual([
    { payload_hash: hash(parsed), result, http_status: 200 },
  ]);
  const events = await db.query(
    "select changed_fields from audit_events where actor_id=$1 and action=$2 and outcome='SUCCESS' and subject_ids=jsonb_build_array($3::text)",
    [actor, op, result.id],
  );
  expect(events.rows).toEqual(
    Array.from({ length: count }, () => ({
      changed_fields: severanceFields[parsed.action],
    })),
  );
}

// DB의 jsonb 키 순서는 해시 입력과 다르다. 원천 행을 TS의 순서로 읽고 결과는 원본 산식으로 다시 만든다.
export async function checkSource(caseId: string) {
  const {
    rows: [stored],
  } = await db.query<{ snapshot: SeveranceStoredDraft }>(
    "select snapshot from severance_cases where case_id=$1",
    [caseId],
  );
  const {
    rows: [retirement],
  } = await db.query(
    `select id,employee_id as "employeeId",retirement_date::text as "retiredOn",row_version as "rowVersion" from retirement_cases where id=$1`,
    [caseId],
  );
  const {
    rows: [person],
  } = await db.query(
    `select id,hire_date::text as "hireDate",retired_on::text as "retiredOn",status from employees where id=$1`,
    [retirement.employeeId],
  );
  const { evidence } = stored.snapshot;
  const result = calculateSeverance({
    hireDate: person.hireDate,
    lastEmploymentDate: retirement.retiredOn,
    evidence: {
      ...evidence,
      wagePeriods: evidence.wagePeriods.map((r) => ({
        from: r.from,
        to: r.to,
        evidenceRef: r.evidenceRef,
        amount: String(
          BigInt(r.amount) +
            BigInt(
              r.source === "PAYROLL" ? (r.unpaidWage?.amount ?? "0") : "0",
            ),
        ),
      })),
    },
  });
  expect(stored.snapshot.result).toEqual(result);
  const { rows: payroll } = await db.query(
    `select id,month,row_version as "rowVersion",snapshot->>'gross' as gross,finalized_at as "finalizedAt"
     from payroll_runs where employee_id=$1 and finalized_at is not null and month between $2 and $3 order by month`,
    [person.id, result.periodStart?.slice(0, 7), result.periodEnd?.slice(0, 7)],
  );
  expect(stored.snapshot.sourceVersion).toBe(
    hash({
      retirement,
      person,
      payroll,
      result,
      serviceExclusions: evidence.serviceExclusions?.map((row) =>
        Object.entries(row).sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      ),
    }),
  );
}

export async function payoutAccounts() {
  const { rows } = await db.query<{ id: string }>(
    `insert into finance_accounts(code,name,type) values ('2210','미지급퇴직금','LIABILITY'),('2220','퇴직연금 이전 미지급금','LIABILITY'),
    ('2300','예수금','LIABILITY'),('5110','퇴직급여','EXPENSE') on conflict(code) do nothing returning id`,
  );
  return rows.map((row) => row.id);
}

export async function seedRetirement(
  actor: string,
  employee: string,
  day: string,
  confirmed = true,
  items: unknown[] = [],
  caseId: string = randomUUID(),
) {
  const { rows } = await db.query<{ id: string }>(
    `insert into retirement_cases(id,employee_id,employee_no,employee_name,org_name,retirement_date,status,reason,items,created_by,confirmed_by,confirmed_at)
     select $1,e.id,e.employee_no,e.name,o.name,$3,$4::text::retirement_status,'합성 퇴직',$5,$6,$7,$8 from employees e join organizations o on o.id=e.org_id where e.id=$2 returning id`,
    [
      caseId,
      employee,
      day,
      confirmed ? "CONFIRMED" : "DRAFT",
      JSON.stringify(items),
      actor,
      confirmed ? actor : null,
      confirmed ? day + "T12:00:00Z" : null,
    ],
  );
  expect(rows).toEqual([{ id: caseId }]);
  return caseId;
}

export async function removeSeverance(people: string[]) {
  const { rows } = await db.query(
    "delete from severance_cases where employee_id=any($1) returning journal_id",
    [people],
  );
  const ids = rows.map((r) => r.journal_id).filter(Boolean);
  await db.query(
    "delete from finance_ledger_entries where journal_id=any($1)",
    [ids],
  );
  await db.query("delete from finance_journals where id=any($1)", [ids]);
  await db.query("delete from retirement_cases where employee_id=any($1)", [
    people,
  ]);
}

export class RetireFixture {
  readonly org = randomUUID();
  readonly other = randomUUID();
  readonly actors: string[] = [];
  readonly accounts: string[] = [];
  private created = false;
  constructor(readonly code: string) {}
  async setup() {
    await db.query(
      `insert into organizations(id,code,name) values($1,$2,'합성 퇴직 조직'),($3,$4,'합성 별도 조직')`,
      [this.org, this.code + "A", this.other, this.code + "B"],
    );
    this.created = true;
  }
  async actor(name: string, role: string, scope: string, employee?: string) {
    const account = await payrollUser(
      "api-" + this.code.toLowerCase() + "-" + name,
      role,
      scope,
      this.org,
      employee,
    );
    this.actors.push(account.actorId);
    return account;
  }
  async employee(
    id: string,
    no: string,
    retired: string | null = null,
    org = this.org,
    hire = "2020-01-01",
  ) {
    await db.query(
      `insert into employees(id,employee_no,name,org_id,hire_date,status,retired_on) values($1,$2,'합성 사원',$3,$4,$5,$6)`,
      [id, this.code + no, org, hire, retired ? "RETIRED" : "ACTIVE", retired],
    );
  }
  async cleanup() {
    if (!this.created) return;
    const orgs = [this.org, this.other];
    const { rows } = await db.query(
      "select id from employees where org_id=any($1)",
      [orgs],
    );
    const people = rows.map((r) => r.id);
    await removeSeverance(people);
    await db.query(
      "delete from retirement_items where id in (select (result->>'id')::uuid from command_results where actor_id=any($1) and operation='retirement.change' and result->>'id' is not null)",
      [this.actors],
    );
    await db.query("delete from finance_periods where reviewed_by=any($1)", [
      this.actors,
    ]);
    await db.query("delete from finance_accounts where id=any($1)", [
      this.accounts,
    ]);
    await db.query("delete from day_work_plans where employee_id=any($1)", [
      people,
    ]);
    await db.query("delete from payroll_runs where employee_id=any($1)", [
      people,
    ]);
    await db.query("delete from command_results where actor_id=any($1)", [
      this.actors,
    ]);
    await api.cleanup();
    await db.query(
      "update organizations set manager_employee_id=null where id=any($1)",
      [orgs],
    );
    await db.query("delete from employees where org_id=any($1)", [orgs]);
    await db.query("delete from organizations where id=any($1)", [orgs]);
  }
}

export type User = Awaited<ReturnType<typeof payrollUser>>;
