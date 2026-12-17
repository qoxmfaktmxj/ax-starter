import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect } from "vitest";
import { z } from "zod";
import {
  payrollCommand,
  type PayrollView,
  type PayrollRegister,
} from "../../../packages/contracts/payroll";
import type { WithholdingQuote } from "../../../packages/contracts/payroll-withholding";
import { api, type Client, db } from "../harness";
import {
  payrollUser,
  deleteKnownSalaryProfiles,
  payrollRequest,
} from "./payroll";
import { expectCommand } from "./finance";

export const payPath = "/api/payroll";
export const registerPath = payPath + "/register";
export const reused = { status: 409, code: "IDEMPOTENCY_KEY_REUSED" };
export const runResult = z.strictObject({ id: z.uuid() });
export const batchResult = runResult.extend({
  finalizedIds: z.array(z.uuid()),
});
export const newRequest = () => ({ requestId: randomUUID() });
export const payrollClient = (client: Client) =>
  process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", client) : client;

export async function readPayroll(client: Client, query: URLSearchParams) {
  const raw = await payrollRequest(
    payrollClient(client),
    payPath + "?" + query,
  );
  z.object({
    mode: z.enum(["manage", "self"]),
    statement: z
      .object({
        month: z.string(),
        rowVersion: z.int(),
        status: z.enum(["calculated", "finalized"]),
        gross: z.string(),
        deductions: z.string(),
        net: z.string(),
        amounts: z.array(z.object({ code: z.string(), amount: z.string() })),
      })
      .nullable(),
  }).parse(raw);
  return raw as PayrollView;
}
export async function readPayrollRegister(
  client: Client,
  query: URLSearchParams,
) {
  const raw = await payrollRequest(
    payrollClient(client),
    registerPath + "?" + query,
  );
  z.strictObject({
    organizations: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
    rows: z.array(
      z.object({
        employeeNo: z.string(),
        status: z.enum([
          "blocked",
          "uncalculated",
          "stale",
          "ready",
          "finalized",
        ]),
      }),
    ),
    month: z.string(),
    orgId: z.uuid().nullable(),
    page: z.int(),
    hasNext: z.boolean(),
    financeClosed: z.boolean(),
  }).parse(raw);
  return raw as PayrollRegister;
}
export async function writePayroll(client: Client, body: unknown) {
  const raw = await payrollRequest(payrollClient(client), payPath, body);
  return payrollCommand.parse(body).action === "finalizeBatch"
    ? batchResult.parse(raw)
    : runResult.parse(raw);
}

export async function checkPayrollCommand(
  actor: string,
  input: unknown,
  result: { id: string },
  quote?: WithholdingQuote,
) {
  const data = payrollCommand.parse(input);
  const manual =
    data.action === "calculate" &&
    data.withholding &&
    "inputs" in data.withholding
      ? data.withholding
      : undefined;
  if (manual) expect(quote).toBeDefined();
  // 수동 간이세액은 가족 입력을 보관하지 않고 서버가 재구성한 세액 근거로 해시한다.
  const payload =
    manual && quote
      ? {
          ...data,
          withholding: {
            itemCode: manual.itemCode,
            incomeTax: quote.incomeTax,
            rate: quote.rate,
            effectiveFrom: quote.effectiveFrom,
            sourceSha256: quote.sourceSha256,
            sourceUrl: quote.sourceUrl,
            source: "manual",
            overrideReason: manual.overrideReason,
            localTaxItemCode: manual.localTaxItemCode,
          },
        }
      : data;
  const fields =
    data.action === "saveItem"
      ? ["payrollItem"]
      : data.action === "saveInsuranceNotice"
        ? ["insuranceBasis", "insuranceNotice"]
        : ["payrollStatus"];
  await expectCommand(actor, "payroll." + data.action, payload, result, fields);
  if (data.action !== "finalizeBatch" && data.action !== "finalize") return;
  const ids =
    data.action === "finalizeBatch"
      ? batchResult.parse(result).finalizedIds
      : [result.id];
  const audits = await db.query(
    `select subject_ids->>0 as id from audit_events where actor_id=$1 and action='finance.source.post'
       and outcome='SUCCESS' and subject_ids->>0=any($2) and changed_fields='["ledger"]'::jsonb`,
    [actor, ids],
  );
  expect(audits.rows.map((row) => row.id).sort()).toEqual([...ids].sort());
  if (data.action === "finalizeBatch") {
    const rows = await db.query(
      `select changed_fields from audit_events where actor_id=$1 and action='payroll.finalizeBatch.rows'
       and subject_ids=$2::jsonb and outcome='SUCCESS'`,
      [actor, JSON.stringify(ids)],
    );
    expect(rows.rows).toEqual([{ changed_fields: ["payrollStatus"] }]);
  }
}

export function payrollRunFixture(tag: string, count: number) {
  const orgId = randomUUID(),
    otherOrg = randomUUID();
  // 전표 충돌 시 어느 사번이 두 번째인지 실행마다 동일하게 유지한다.
  const people = Array.from({ length: count }, () => randomUUID())
    .sort()
    .map((id, index) => ({ id, employeeNo: tag + "-" + (index + 1) }));
  const actors: string[] = [],
    created: string[] = [],
    basisIds: string[] = [];
  let createdOrgs = false;
  beforeAll(async () => {
    await db.query(
      "insert into organizations(id,code,name) values ($1,$2,$3),($4,$5,$6)",
      [
        orgId,
        tag + "-A",
        tag + " 급여 검사 조직",
        otherOrg,
        tag + "-B",
        tag + " 외부 조직",
      ],
    );
    createdOrgs = true;
  });
  async function add(
    person: (typeof people)[number],
    name: string,
    org = orgId,
    salary = "3200000",
    hireDate = "2021-01-01",
  ) {
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date,monthly_salary) values ($1,$2,$3,$4,$5,$6)",
      [person.id, org, person.employeeNo, name, hireDate, salary],
    );
    created.push(person.id);
  }
  async function user(
    name: string,
    role: string,
    scope: string,
    org = orgId,
    employeeId?: string,
  ) {
    const actor = await payrollUser(
      "api-" + tag.toLowerCase() + "-" + name,
      role,
      scope,
      org,
      employeeId,
    );
    actors.push(actor.actorId);
    return actor;
  }
  async function close(
    employeeId: string,
    month: string,
    actor: string,
    days: unknown[] = [],
    version = "a",
  ) {
    await db.query(
      "insert into day_work_closures(org_id,employee_id,month,days,version,closed_by) values ($1,$2,$3,$4,$5,$6)",
      [
        orgId,
        employeeId,
        month,
        JSON.stringify(days),
        version.repeat(64),
        actor,
      ],
    );
  }
  afterAll(async () => {
    if (!createdOrgs) return;
    const runs = (
      await db.query("select id from payroll_runs where employee_id=any($1)", [
        created,
      ])
    ).rows.map((row) => row.id);
    await db.query("delete from finance_periods where reviewed_by=any($1)", [
      actors,
    ]);
    await db.query(
      "delete from finance_ledger_entries where journal_id=any($1)",
      [runs],
    );
    await db.query("delete from finance_journals where id=any($1)", [runs]);
    await db.query("delete from payroll_runs where employee_id=any($1)", [
      created,
    ]);
    await db.query(
      "delete from payroll_insurance_notices where employee_id=any($1)",
      [created],
    );
    await db.query("delete from payroll_items where org_id=$1", [orgId]);
    await db.query("delete from benefit_requests where employee_id=any($1)", [
      created,
    ]);
    await db.query("delete from benefit_policies where org_id=$1", [orgId]);
    await db.query("delete from hr_appointments where employee_id=any($1)", [
      created,
    ]);
    await db.query("delete from hr_basis where id=any($1)", [basisIds]);
    await db.query("delete from day_work_closures where employee_id=any($1)", [
      created,
    ]);
    await deleteKnownSalaryProfiles(created);
    await db.query("delete from command_results where actor_id=any($1)", [
      actors,
    ]);
    if (actors.length) await api.cleanup();
    await db.query("delete from employees where id=any($1)", [created]);
    await db.query("delete from organizations where id=any($1)", [
      [orgId, otherOrg],
    ]);
  });
  return { orgId, otherOrg, people, created, basisIds, add, user, close };
}
