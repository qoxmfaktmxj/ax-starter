import { createHash } from "node:crypto";
import { expect } from "vitest";
import { z } from "zod";
import { api, type Client, db, expectUpstream } from "./harness";

// 산정 해시와 응답 순서를 고정하는 키다. 하나라도 사용 중이면 쓰기 전에 중단한다.
export async function assertLeaveKeysFree(keys: {
  orgs: string[];
  employees: string[];
  employeeNos: string[];
  usernames: string[];
  policyId: string;
  policyCode: string;
  grants?: string[];
  entitlements?: string[];
}) {
  const { rows } = await db.query(
    `select 'organizations' as occupied from organizations where id=any($1) or code=any($2)
     union all select 'employees' from employees where id=any($3) or employee_no=any($4)
     union all select 'user' from "user" where username=any($5) or email=any($6)
     union all select 'app_users' from app_users where issuer='local-password' and subject=any($5)
     union all select 'leave_policies' from leave_policies where id=$7 or code=$8
     union all select 'leave_grants' from leave_grants where id=any($9)
     union all select 'leave_statutory_entitlements' from leave_statutory_entitlements where id=any($10)`,
    [
      keys.orgs,
      [keys.policyCode + "A", keys.policyCode + "B"],
      keys.employees,
      keys.employeeNos,
      keys.usernames,
      keys.usernames.map((name) => name + "@password.example.invalid"),
      keys.policyId,
      keys.policyCode,
      keys.grants ?? [],
      keys.entitlements ?? [],
    ],
  );
  expect(rows, "이미 사용 중인 연차 테스트 키").toEqual([]);
}

export async function leaveRequest(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const direct =
    process.env.AX_RECORD_SIDE === "rust" &&
    (path.startsWith("/api/leave/accrual") ||
      path.startsWith("/api/leave/promotion"));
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

export async function leaveUser(
  username: string,
  role: string,
  orgId: string,
  employeeId?: string,
) {
  const client = await api.createUser({
    username,
    role,
    orgId,
    employeeId,
    dataScope:
      role === "HR_ADMIN" ? "ALL" : role === "ORG_MANAGER" ? "ORG" : "SELF",
  });
  const { rows } = await db.query(
    "select id from app_users where issuer='local-password' and subject=$1",
    [username],
  );
  return { client, actorId: rows[0].id as string };
}

export async function expectLeaveCommand(
  actorId: string,
  operation: string,
  parsed: { requestId: string },
  result: { id: string },
) {
  const { rows } = await db.query(
    `select payload_hash, result, (select count(*)::int from audit_events
      where actor_id=$1 and action=$2 and outcome='SUCCESS' and subject_ids=jsonb_build_array($4::text)) audits
     from command_results where actor_id=$1 and operation=$2 and idempotency_key=$3`,
    [actorId, operation, parsed.requestId, result.id],
  );
  expect(rows).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(parsed))
        .digest("hex"),
      result,
      audits: 1,
    },
  ]);
}
