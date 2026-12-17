import { createHash } from "node:crypto";
import { expect } from "vitest";
import { z } from "zod";
import {
  benefitCycles,
  benefitPayrollKinds,
  benefitStatuses,
  type BenefitsWorkspace,
} from "../../packages/contracts/benefits";
import { api, type Client, db } from "./harness";
import { timeRequest } from "./time-fixtures";

const path = "/api/benefits";
const id = z.uuid();
const money = z.int().nonnegative();
const kind = z.enum(benefitPayrollKinds).nullable();
const policy = z.strictObject({
  id,
  orgId: id.nullable(),
  code: z.string(),
  name: z.string(),
  limitAmount: money,
  cycle: z.enum(benefitCycles),
  startsOn: z.iso.date(),
  endsOn: z.iso.date(),
  active: z.boolean(),
  payrollKind: kind,
  rowVersion: z.int().positive(),
});
const row = z.strictObject({
  id,
  policyId: id,
  benefitName: z.string(),
  employeeName: z.string(),
  orgName: z.string(),
  limitAmount: money,
  budgetPeriod: z.string().nullable(),
  amount: money,
  description: z.string(),
  status: z.enum(benefitStatuses),
  approvedAmount: money.nullable(),
  payrollKind: kind,
  payrollMonth: z.string().nullable(),
  reason: z.string().nullable(),
  rowVersion: z.int().positive(),
  submittedAt: z.iso.datetime(),
  withdrawnAt: z.iso.datetime().nullable(),
});
const workspace = z.strictObject({
  today: z.iso.date(),
  canApply: z.boolean(),
  canManage: z.boolean(),
  canManageGlobal: z.boolean(),
  organizations: z.array(z.strictObject({ id, name: z.string() })),
  policies: z.array(
    policy.extend({
      availableAmount: money,
      pendingAmount: money,
      approvedTotal: money,
    }),
  ),
  manageablePolicies: z.array(policy),
  history: z.array(row),
  inbox: z.array(row),
  historyPageCount: z.int().positive(),
  inboxPageCount: z.int().positive(),
});
const saved = z.strictObject({ id });

type Actor = { client: Client; actorId: string };

function request(actor: Actor, suffix: string, body?: unknown, race?: string) {
  const client =
    process.env.AX_RECORD_SIDE === "rust"
      ? api.via("rust", actor.client)
      : actor.client;
  return timeRequest(
    client,
    path + suffix,
    body,
    race ? { "x-ax-test-race": race } : undefined,
  );
}

export async function readBenefits(
  actor: Actor,
  query = "",
): Promise<BenefitsWorkspace> {
  return workspace.parse(await request(actor, query));
}
export async function saveBenefitPolicy(actor: Actor, body: unknown) {
  return saved.parse(await request(actor, "/policies", body));
}
export async function submitBenefit(
  actor: Actor,
  body: unknown,
  race?: string,
) {
  return saved.parse(await request(actor, "", body, race));
}
export async function decideBenefit(
  actor: Actor,
  target: string,
  body: unknown,
  race?: string,
) {
  return saved.parse(
    await request(actor, "/" + target + "/decision", body, race),
  );
}
export async function withdrawBenefit(
  actor: Actor,
  target: string,
  body: unknown,
  race?: string,
) {
  return saved.parse(
    await request(actor, "/" + target + "/withdraw", body, race),
  );
}

export function signature(target: string, command: unknown) {
  return createHash("sha256")
    .update(JSON.stringify([target, command]))
    .digest("hex");
}

export async function expectCommand(
  actor: Actor,
  action: string,
  target: string,
  parsed: { requestId: string },
  result: string,
  fields: string[],
) {
  const { rows } = await db.query(
    `select actor_id,action,signature,result_id from benefit_commands where request_id=$1`,
    [parsed.requestId],
  );
  expect(rows).toEqual([
    {
      actor_id: actor.actorId,
      action,
      signature: signature(target, parsed),
      result_id: result,
    },
  ]);
  const audit = await db.query(
    `select actor_id,source,changed_fields from audit_events
      where action=$1 and outcome='SUCCESS' and subject_ids=jsonb_build_array($2::text)`,
    [action, result],
  );
  expect(audit.rows).toEqual([
    { actor_id: actor.actorId, source: "web", changed_fields: fields },
  ]);
}

// 서로 다른 동작이 경합할 때 사원 잠금 대기열을 같은 순서로 만들어 성공/실패 본문까지 비교한다.
export async function orderedRace(
  employeeId: string,
  first: () => Promise<{ id: string }>,
  second: () => Promise<{ id: string }>,
) {
  const blocker = await db.connect();
  // 두 번째 요청은 첫 대기자의 행 잠금 뒤에 선다. 별도 연결에서 대기 사슬을 매번 새로 읽는다.
  const waiting = (pid: number, count: number) =>
    expect
      .poll(
        async () =>
          (
            await db.query(
              `with recursive blocked(pid) as (
                select $1::int
                union
                select a.pid from pg_stat_activity a join blocked b on b.pid=any(pg_blocking_pids(a.pid))
              ) select (count(*)-1)::int as n from blocked`,
              [pid],
            )
          ).rows[0].n,
        { timeout: 5000 },
      )
      .toBeGreaterThanOrEqual(count);
  try {
    await blocker.query("begin");
    const {
      rows: [{ pid }],
    } = await blocker.query(
      "select pg_backend_pid() as pid from employees where id=$1 for update",
      [employeeId],
    );
    const winner = first();
    await waiting(pid, 1);
    const results = Promise.allSettled([winner, second()]);
    await waiting(pid, 2);
    return results;
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }
}
