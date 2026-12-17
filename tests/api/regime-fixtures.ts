import { createHash } from "node:crypto";
import { expect } from "vitest";
import { z } from "zod";
import type { WorkSheet } from "../../packages/contracts/day-work";
import {
  assignWorkRegimeCommand,
  closeWorkRegimeCommand,
  workRegimeAssignment,
  workRegimeFact,
  workRegimeReviewResolution,
  type WorkRegimeWorkspace,
} from "../../packages/contracts/work-regimes";
import { api, db, expectUpstream, type Client } from "./harness";
import { timeRequest } from "./time-fixtures";

export const PATH = "/api/attendance/regimes";
export const SETTLE = PATH + "/settlements";
const saved = z.strictObject({ id: z.uuid() });
const actorByClient = new WeakMap<Client, string>();
const workspace = z.strictObject({
  employeeNo: z.string(),
  name: z.string(),
  today: z.iso.date(),
  canManage: z.boolean(),
  self: z.boolean(),
  assignments: z.array(
    z.strictObject({ id: z.uuid(), assignment: workRegimeAssignment }),
  ),
  review: z
    .looseObject({
      assignmentId: z.uuid(),
      from: z.iso.date(),
      to: z.iso.date(),
      version: z.string().regex(/^[0-9a-f]{64}$/),
      closedAt: z.iso.datetime().nullable(),
      canClose: z.boolean(),
      canCloseWithReview: z.boolean(),
      facts: z.array(workRegimeFact),
      reviewResolution: workRegimeReviewResolution.optional(),
    })
    .nullable(),
});

export async function account(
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
  const { rows } = await db.query<{ id: string }>(
    "select id from app_users where issuer='local-password' and subject=$1",
    [username],
  );
  actorByClient.set(client, rows[0].id);
  return { client, actorId: rows[0].id };
}

function regimeRequest(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  return timeRequest(
    process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", client) : client,
    path,
    body,
    headers,
  );
}
export async function readWorkRegimes(
  client: Client,
  employeeNo: string | null,
  date: string,
) {
  const query = new URLSearchParams({
    date,
    ...(employeeNo === null ? {} : { employeeNo }),
  });
  const raw = (await regimeRequest(
    client,
    PATH + "?" + query,
  )) as WorkRegimeWorkspace;
  workspace.parse(raw);
  // 응답을 다시 파싱하면 jsonb의 키 순서가 달라진다. 미확정 정산은 원본으로 검산한다.
  if (raw.review && !raw.review.closedAt) {
    const {
      assignmentId: id,
      from,
      to,
      facts,
      version,
      closedAt,
      canClose,
      canCloseWithReview,
      ...calculated
    } = raw.review;
    expect(closedAt).toBeNull();
    expect(canClose && canCloseWithReview).toBe(false);
    const assignment = raw.assignments.find((row) => row.id === id)?.assignment;
    expect(assignment).toBeDefined();
    const digest = createHash("sha256")
      .update(JSON.stringify({ id, assignment, from, to, facts, calculated }))
      .digest("hex");
    expect(version === digest).toBe(true);
  }
  return raw;
}
export async function assignWorkRegime(
  client: Client,
  body: unknown,
  headers?: Record<string, string>,
) {
  return saved.parse(await regimeRequest(client, PATH, body, headers));
}
export async function closeWorkRegime(
  client: Client,
  body: unknown,
  headers?: Record<string, string>,
) {
  const result = saved.parse(
    await regimeRequest(client, SETTLE, body, headers),
  );
  const parsed = closeWorkRegimeCommand.parse(body);
  expect(result.id).toBe(parsed.assignmentId);
  await checkSaved(client, "attendance.regime.close", parsed, result.id, [
    "facts",
    "version",
    "closedAt",
    ...(parsed.reviewResolution ? ["reviewResolution"] : []),
  ]);
  return result;
}

async function checkSaved(
  client: Client,
  operation: string,
  input: { requestId: string },
  id: string,
  fields: string[],
) {
  const command = await db.query(
    "select actor_id,payload_hash,http_status,result from command_results where operation=$1 and idempotency_key=$2",
    [operation, input.requestId],
  );
  expect(command.rows).toHaveLength(1);
  const row = command.rows[0];
  expect(row.actor_id).toBe(actorByClient.get(client));
  expect(row.result).toEqual({ id });
  expect(row.http_status).toBe(200);
  expect(
    row.payload_hash ===
      createHash("sha256").update(JSON.stringify(input)).digest("hex"),
  ).toBe(true);
  const audits = await db.query(
    "select actor_id,changed_fields from audit_events where action=$1 and outcome='SUCCESS' and subject_ids=$2::jsonb and actor_id=$3",
    [operation, JSON.stringify([id]), row.actor_id],
  );
  expect(audits.rows).toEqual([
    { actor_id: row.actor_id, changed_fields: fields },
  ]);
}

// DB 기본 UUID가 정산과 월마감 해시에 들어간다. 실제 ID로 재생, 해시, 감사까지 검증한 뒤
// 조회와 마감에만 쓸 가상 배정 ID를 고정한다. 이 뒤 해당 배정 명령은 다시 보내지 않는다.
export async function assignFixed(
  client: Client,
  body: unknown,
  first?: { id: string },
) {
  const parsed = assignWorkRegimeCommand.parse(body);
  const saved = first ?? (await assignWorkRegime(client, body));
  expect(await assignWorkRegime(client, body)).toEqual(saved);
  await checkSaved(client, "attendance.regime.assign", parsed, saved.id, [
    "employeeId",
    "orgId",
    "assignment",
  ]);
  const id =
    "aa530000-0000-4000-8000-0000" + parsed.assignment.from.replaceAll("-", "");
  const updated = await db.query(
    "update work_regime_assignments set id=$1 where id=$2 returning assignment",
    [id, saved.id],
  );
  expect(updated.rows).toEqual([{ assignment: parsed.assignment }]);
  return { id };
}

// timeRequest의 work, leave 직통 모드는 Task 5.2용이다. 여기서는 연계 경로에 Caddy를 거친다.
async function related(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const res = await client.request(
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
export async function readWork(
  client: Client,
  employeeNo: string,
  date: string,
) {
  const raw = (await related(
    client,
    "/api/attendance/work?" + new URLSearchParams({ date, employeeNo }),
  )) as WorkSheet;
  if (!raw.closedAt)
    expect(
      raw.version ===
        createHash("sha256").update(JSON.stringify(raw.month)).digest("hex"),
    ).toBe(true);
  return raw;
}
export async function changeWork(
  client: Client,
  body: unknown,
  headers?: Record<string, string>,
) {
  return z
    .strictObject({ ok: z.literal(true) })
    .parse(await related(client, "/api/attendance/work", body, headers));
}
export async function changeLeave(client: Client, body: unknown) {
  return saved.parse(await related(client, "/api/leave", body));
}
export async function cleanupPeople(
  ids: string[],
  orgs: string[],
  actors: string[],
) {
  await db.query(
    "delete from work_regime_settlements where employee_id=any($1)",
    [ids],
  );
  await db.query(
    "delete from work_regime_assignments where employee_id=any($1)",
    [ids],
  );
  await db.query("delete from day_work_closures where employee_id=any($1)", [
    ids,
  ]);
  await db.query("delete from day_work_plans where employee_id=any($1)", [ids]);
  await db.query("delete from attendance_punches where employee_id=any($1)", [
    ids,
  ]);
  await db.query("delete from punch_corrections where employee_id=any($1)", [
    ids,
  ]);
  await db.query("delete from command_results where actor_id=any($1)", [
    actors,
  ]);
  await api.cleanup();
  await db.query("delete from employees where id=any($1)", [ids]);
  await db.query("delete from organizations where id=any($1)", [orgs]);
}
