import { createHash } from "node:crypto";
import { expect } from "vitest";
import { z } from "zod";
import { api, type Client, db, expectUpstream } from "../harness";

export const profilePath = "/api/payroll-profiles";
export const taxPath = "/api/payroll/tax-profiles";
export const savedProfile = z.strictObject({
  id: z.uuid(),
  rowVersion: z.number().int().positive(),
});
export const denied = { status: 403, code: "FORBIDDEN" };
export const missing = { status: 404, code: "NOT_FOUND" };
export const invalid = { status: 422, code: "VALIDATION" };

export async function payrollRequest(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const direct =
    process.env.AX_RECORD_SIDE === "rust" &&
    [profilePath, taxPath].includes(path.split("?")[0]);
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
        details: z
          .object({
            formErrors: z.array(z.string()),
            fieldErrors: z.record(z.string(), z.array(z.string())),
          })
          .optional(),
        issues: z
          .array(
            z.strictObject({
              path: z.array(z.union([z.string(), z.number()])),
              message: z.string(),
            }),
          )
          .optional(),
      })
      .parse(res.body);
    throw Object.assign(new Error(problem.message), problem, {
      status: res.status,
    });
  }
  return res.body;
}

export async function payrollUser(
  username: string,
  role: string,
  dataScope: string,
  orgId: string,
  employeeId?: string,
) {
  const existing = await db.query(
    `select username from "user" where username=$1 or email=$2
     union all select subject from app_users where issuer='local-password' and subject=$1`,
    [username, username + "@password.example.invalid"],
  );
  expect(existing.rows, "이미 사용 중인 급여 테스트 계정").toEqual([]);
  const client = await api.createUser({
    username,
    role,
    orgId,
    dataScope,
    employeeId,
  });
  const { rows } = await db.query(
    "select id from app_users where issuer='local-password' and subject=$1",
    [username],
  );
  return { client, actorId: rows[0].id as string };
}

// 급여 계산 버전은 기본급 이력 ID도 해시하므로 고정 사번에서 시험 전용 ID를 만든다.
export async function seedKnownSalaryProfiles(ids: string[]) {
  const { rows } = await db.query(
    "select id,employee_no from employees where id=any($1) and monthly_salary is not null",
    [ids],
  );
  for (const person of rows) {
    const hash = createHash("sha256")
      .update("api-payroll:" + person.employee_no)
      .digest("hex");
    const profileId =
      hash.slice(0, 8) +
      "-" +
      hash.slice(8, 12) +
      "-4" +
      hash.slice(13, 16) +
      "-8" +
      hash.slice(17, 20) +
      "-" +
      hash.slice(20, 32);
    await db.query(
      `insert into payroll_profiles (id,employee_id,org_id,effective_from,monthly_salary,source,evidence_ref,reason)
       select $1,id,org_id,hire_date,monthly_salary,'BASELINE','합성 급여 근거','검사에 알려진 급여 기준' from employees where id=$2`,
      [profileId, person.id],
    );
  }
}
export async function deleteKnownSalaryProfiles(ids: string[]) {
  await db.query("delete from payroll_profiles where employee_id=any($1)", [
    ids,
  ]);
}

export async function expectProfileCommand(
  actorId: string,
  operation: string,
  parsed: { requestId: string; action: string },
  result: { id: string; rowVersion: number },
  employeeId?: string,
) {
  const action = operation + "." + parsed.action;
  const saved = await db.query(
    "select payload_hash,http_status,result from command_results where actor_id=$1 and operation=$2 and idempotency_key=$3",
    [
      actorId,
      operation === "payroll.profile" ? operation : action,
      parsed.requestId,
    ],
  );
  expect(saved.rows).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(parsed))
        .digest("hex"),
      http_status: 200,
      result,
    },
  ]);
  const subjects = employeeId ? [employeeId, result.id] : [result.id];
  const events = await db.query(
    `select subject_ids,source,changed_fields from audit_events
      where actor_id=$1 and action=$2 and outcome='SUCCESS' and subject_ids=$3::jsonb`,
    [actorId, action, JSON.stringify(subjects)],
  );
  expect(events.rows).toEqual([
    {
      subject_ids: subjects,
      source: "web",
      changed_fields:
        parsed.action === "cancel"
          ? ["status", "cancellationReason"]
          : employeeId
            ? ["effectiveFrom", "monthlySalary", "evidenceRef", "reason"]
            : [
                "effectiveFrom",
                "familyCount",
                "eligibleChildren",
                "rate",
                "mealExempt",
              ],
    },
  ]);
}
