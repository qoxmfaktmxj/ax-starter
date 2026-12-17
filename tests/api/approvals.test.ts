import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  decisionCommand,
  withdrawCommand,
} from "../../packages/contracts/approvals";
import { documentNumber } from "../../packages/core/document-number";
import { api, type Client, db, RawBody } from "./harness";
import {
  applicantId,
  managerId,
  reviewerId,
  managerEmployee,
  reviewerEmployee,
  org,
  approvalResult,
  checkedApproval,
  expectCommand,
  request,
  review,
  saveDraft,
  submit,
  denied,
  missing,
  invalid,
  reused,
  stale,
} from "./approval-fixtures";

const root = "/api/approvals";
const courseId = "API-APPROVAL-63";
const reason = "결재 공개 범위 검증";
let admin: Client, manager: Client, reviewer: Client, other: Client;
const keys: string[] = [],
  drafts: string[] = [],
  fixtures: string[] = [];
let createdCourse = false;
function key() {
  const id = randomUUID();
  keys.push(id);
  return id;
}

beforeAll(async () => {
  admin = await api.as("hr-admin");
  manager = await api.as("org-manager");
  reviewer = await api.as("education-reviewer");
  other = await api.as("purchase-user");
  expect(
    (await db.query("select current_database() as name")).rows[0].name,
  ).toBe("ax_e2e");
  expect(
    (
      await db.query(
        "select id from education_courses where id=$1 or code=$1",
        [courseId],
      )
    ).rows,
  ).toEqual([]);
  await db.query(
    "insert into education_courses(id,code,name) values ($1,$1,'결재 통합 검사')",
    [courseId],
  );
  createdCourse = true;
});

afterAll(async () => {
  if (!createdCourse) return;
  const { rows } = await db.query(
    "delete from education_submissions where draft_id=any($1) returning approval_id",
    [drafts],
  );
  const ids = [...fixtures, ...rows.map((r) => r.approval_id)];
  await db.query("delete from approval_steps where request_id=any($1)", [ids]);
  await db.query("delete from approval_requests where id=any($1)", [ids]);
  await db.query(
    "delete from education_drafts where id=any($1) and owner_id=$2",
    [drafts, applicantId],
  );
  await db.query("delete from education_courses where id=$1", [courseId]);
  await db.query(
    "delete from command_results where idempotency_key=any($1) and actor_id=any($2)",
    [keys, [applicantId, managerId, reviewerId]],
  );
});

const summary = approvalResult.extend({
  kind: z.string(),
  title: z.string(),
  applicant: z.string(),
  organization: z.string(),
  submittedAt: z.iso.datetime(),
  currentStep: z.string().nullable(),
});
const page = z.strictObject({
  rows: z.array(summary).max(20),
  hasNext: z.boolean(),
});
const detail = summary.extend({
  policyVersion: z.number().int().nullable(),
  closedAt: z.iso.datetime().nullable(),
  allowedActions: z.array(z.enum(["copy", "withdraw", "decide"])),
  steps: z.array(
    z.strictObject({
      ordinal: z.number().int(),
      label: z.string(),
      name: z.string(),
      status: z.enum(["WAITING", "PENDING", "APPROVED", "REJECTED", "SKIPPED"]),
      actedAt: z.iso.datetime().nullable(),
      reason: z.string().nullable(),
    }),
  ),
});
const education = detail.extend({
  kind: z.literal("education"),
  education: z.strictObject({
    courseId: z.string(),
    courseCode: z.string(),
    courseName: z.string(),
    reason: z.string(),
  }),
});
async function list(client: Client, query = "") {
  return page.parse(await request(client, root + query));
}
async function read(client: Client, id: string) {
  return education.parse(await request(client, root + "/" + id));
}
async function ready() {
  const draft = await saveDraft(admin, { requestId: key(), courseId, reason });
  drafts.push(draft.id);
  const preview = await review(admin, draft.id);
  const result = await submit(admin, draft.id, {
    requestId: key(),
    rowVersion: draft.rowVersion,
    reviewToken: preview.reviewToken,
  });
  expect(result).toMatchObject({ status: "PENDING", rowVersion: 1 });
  return result.id;
}
function approve(rowVersion: number) {
  return { requestId: key(), rowVersion, decision: "APPROVED" as const };
}
async function act(
  client: Client,
  id: string,
  input: unknown,
  action = "decision",
  raceId?: string,
) {
  return checkedApproval(
    await request(
      client,
      root + "/" + id + "/" + action,
      input,
      raceId ? { "x-ax-test-race": raceId } : undefined,
    ),
  );
}

// 한 문서의 행 잠금을 잡아 요청을 차례로 대기시킨다. 같은 계정은 actor 잠금도 대기 사슬에 들어간다.
async function race(
  id: string,
  first: () => ReturnType<typeof act>,
  second: () => ReturnType<typeof act>,
) {
  const lock = await db.connect();
  try {
    await lock.query("begin");
    const {
      rows: [{ pid }],
    } = await lock.query(
      "select pg_backend_pid() as pid from approval_requests where id=$1 for update",
      [id],
    );
    const waiting = (n: number) =>
      expect
        .poll(
          async () =>
            (
              await db.query(
                `with recursive blocked(pid) as (
        select $1::int union select a.pid from pg_stat_activity a
        join blocked b on b.pid=any(pg_blocking_pids(a.pid))
      ) select (count(*)-1)::int as n from blocked`,
                [pid],
              )
            ).rows[0].n,
          { timeout: 5000 },
        )
        .toBeGreaterThanOrEqual(n);
    const winner = first();
    await waiting(1);
    const results = Promise.allSettled([winner, second()]);
    await waiting(2);
    return results;
  } finally {
    await lock.query("rollback");
    lock.release();
  }
}

it("1차 처리 전에는 2차 결재자와 다른 발급자의 같은 사원에게 공개하지 않는다", async () => {
  const id = await ready();
  const sameEmployee = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  // 시드의 동일 사원 SSO 계정에 이 시험 문서를 잠시 귀속시킨다.
  const moved = await db.query(
    `update approval_requests r set owner_id=b.id from app_users a,app_users b
    where r.id=$1 and r.owner_id=a.id and a.id=$2 and b.id=$3
      and a.employee_id=b.employee_id and a.issuer<>b.issuer`,
    [id, applicantId, sameEmployee],
  );
  expect(moved.rowCount).toBe(1);
  try {
    await expect(read(admin, id)).rejects.toMatchObject(missing);
  } finally {
    await db.query(
      "update approval_requests set owner_id=$1 where id=$2 and owner_id=$3",
      [applicantId, id, sameEmployee],
    );
  }
  expect(await read(admin, id)).toMatchObject({
    allowedActions: ["withdraw"],
    education: { reason },
    closedAt: null,
  });
  expect((await read(manager, id)).allowedActions).toEqual(["decide"]);
  await expect(read(reviewer, id)).rejects.toMatchObject(missing);
  await expect(act(reviewer, id, approve(1))).rejects.toMatchObject(missing);
  expect((await list(reviewer)).rows.some((r) => r.id === id)).toBe(false);
  const input = approve(1);
  const first = await act(manager, id, input);
  expect(first).toMatchObject({ status: "PENDING", rowVersion: 2 });
  expect(await act(manager, id, input)).toEqual(first);
  await expect(
    act(manager, id, { ...input, rowVersion: 2 }),
  ).rejects.toMatchObject(reused);
  const audit = await expectCommand(
    managerId,
    "approval.decision",
    input.requestId,
    { id, input: { ...decisionCommand.parse(input), action: "decision" } },
    first,
  );
  expect(audit.changed_fields).toEqual(["status", "steps"]);
  expect((await list(reviewer)).rows.find((r) => r.id === id)).toMatchObject({
    currentStep: "교육 담당자",
  });
  expect((await read(reviewer, id)).allowedActions).toEqual(["decide"]);
  expect((await read(manager, id)).allowedActions).toEqual([]);
  const finalInput = approve(2);
  const [won, lost] = await race(
    id,
    () => act(reviewer, id, finalInput, "decision", "final"),
    () =>
      act(admin, id, { requestId: key(), rowVersion: 2 }, "withdraw", "final"),
  );
  expect(won).toMatchObject({
    status: "fulfilled",
    value: { status: "APPROVED", rowVersion: 3 },
  });
  expect(lost).toMatchObject({ status: "rejected", reason: stale });
  const final = await read(admin, id);
  expect(final.status).toBe("APPROVED");
  expect(final.rowVersion).toBe(3);
  expect(final.closedAt).not.toBeNull();
  expect(final.steps.map((s) => s.status)).toEqual(["APPROVED", "APPROVED"]);
  expect(final.allowedActions).toEqual([]);
});

it.each([1, 2])(
  "%i차 반려는 이유를 당사자에게만 공개하고 이후 단계를 닫는다",
  async (n) => {
    const id = await ready();
    if (n === 2) await act(manager, id, approve(1));
    const actor = n === 1 ? manager : reviewer;
    const input = {
      requestId: key(),
      rowVersion: n,
      decision: "REJECTED",
      reason: "  과정 일정 확인  ",
    };
    await expect(
      act(actor, id, { ...input, reason: "  " }),
    ).rejects.toMatchObject(invalid);
    const result = await act(actor, id, input);
    expect(
      await act(actor, id, { ...input, reason: input.reason.trim() }),
    ).toEqual(result);
    await expectCommand(
      n === 1 ? managerId : reviewerId,
      "approval.decision",
      input.requestId,
      { id, input: { ...decisionCommand.parse(input), action: "decision" } },
      result,
    );
    const final = await read(admin, id);
    expect(final.status).toBe("REJECTED");
    expect(final.steps[n - 1].reason).toBe(input.reason.trim());
    expect(final.allowedActions).toEqual(["copy"]);
    expect(final.steps[1].status).toBe(n === 1 ? "SKIPPED" : "REJECTED");
    if (n === 1)
      await expect(read(reviewer, id)).rejects.toMatchObject(missing);
    await expect(read(other, id)).rejects.toMatchObject(missing);
    const processed = await list(actor, "?box=processed");
    expect(processed.rows.some((r) => r.id === id)).toBe(true);
    expect(JSON.stringify(processed)).not.toContain(input.reason.trim());
  },
);

it("담당 변경 후에도 기존 지정자가 처리하며 비활성 계정은 이전 결정을 재생하지 못한다", async () => {
  const id = await ready();
  const first = approve(1);
  const change = await db.query(
    "update organizations set manager_employee_id=$1 where id=$2 and manager_employee_id=$3",
    [reviewerEmployee, org, managerEmployee],
  );
  expect(change.rowCount).toBe(1);
  try {
    await expect(read(reviewer, id)).rejects.toMatchObject(missing);
    await act(manager, id, first);
    const disabled = await db.query(
      "update app_users set active=0 where id=$1 and active=1",
      [managerId],
    );
    expect(disabled.rowCount).toBe(1);
    try {
      await expect(act(manager, id, first)).rejects.toMatchObject(denied);
      const input = { rowVersion: 2, requestId: key() };
      const withdrawal = await act(admin, id, input, "withdraw");
      expect(withdrawal).toMatchObject({ status: "WITHDRAWN", rowVersion: 3 });
      expect(await act(admin, id, input, "withdraw")).toEqual(withdrawal);
      await expect(
        act(admin, id, { ...input, rowVersion: 1 }, "withdraw"),
      ).rejects.toMatchObject(reused);
      await expectCommand(
        applicantId,
        "approval.withdraw",
        input.requestId,
        { id, input: { ...withdrawCommand.parse(input), action: "withdraw" } },
        withdrawal,
      );
      const final = await read(admin, id);
      expect(final.steps.map((s) => s.status)).toEqual(["APPROVED", "SKIPPED"]);
      expect(final.allowedActions).toEqual(["copy"]);
      await expect(read(reviewer, id)).rejects.toMatchObject(missing);
    } finally {
      await db.query("update app_users set active=1 where id=$1 and active=0", [
        managerId,
      ]);
    }
  } finally {
    await db.query(
      "update organizations set manager_employee_id=$1 where id=$2 and manager_employee_id=$3",
      [managerEmployee, org, reviewerEmployee],
    );
  }
});

it("목록의 첫 쿼리 값, 페이지 범위, 권한과 문서별 잘못된 입력을 검사한다", async () => {
  const id = await ready();
  await expect(list(reviewer, "?box=mine")).rejects.toMatchObject(denied);
  await expect(list(other)).rejects.toMatchObject(denied);
  for (const query of [
    "?box=unknown",
    "?page=0",
    "?page=1000001",
    "?page=bad",
  ]) {
    await expect(list(manager, query)).rejects.toMatchObject({
      ...invalid,
      issues: [{ path: [] }],
    });
  }
  const own = await list(admin, "?box=mine&box=other&page=0x1&page=bad");
  expect(own.rows.some((r) => r.id === id)).toBe(true);
  expect(JSON.stringify(own)).not.toContain(reason);
  expect(await list(manager, "?box=pending&page=1000000")).toEqual({
    rows: [],
    hasNext: false,
  });
  await expect(read(admin, "bad-id")).rejects.toMatchObject(missing);
  await expect(act(manager, "bad-id", {})).rejects.toMatchObject(missing);
  await expect(act(admin, "bad-id", {}, "withdraw")).rejects.toMatchObject(
    missing,
  );
  await expect(act(manager, id, new RawBody("{"))).rejects.toMatchObject(
    invalid,
  );
  const decision = approve(1);
  const withdraw = { requestId: key(), rowVersion: 1 };
  for (const body of [
    { ...decision, reason: null },
    { ...decision, decision: "OTHER" },
    { ...decision, rowVersion: "1" },
  ]) {
    await expect(act(manager, id, body)).rejects.toMatchObject(invalid);
  }
  await expect(
    act(admin, id, { ...withdraw, extra: null }, "withdraw"),
  ).rejects.toMatchObject(invalid);
  await expect(act(manager, id, withdraw, "withdraw")).rejects.toMatchObject(
    missing,
  );
  await expect(act(other, id, decision)).rejects.toMatchObject(denied);
  await expect(act(manager, id, approve(2))).rejects.toMatchObject(stale);
  await expect(
    act(admin, id, { ...withdraw, rowVersion: 2 }, "withdraw"),
  ).rejects.toMatchObject(stale);
  expect(await act(admin, id, withdraw, "withdraw")).toMatchObject({
    status: "WITHDRAWN",
  });
  await expect(act(manager, id, decision)).rejects.toMatchObject(missing);
});

it("다른 업무의 한 단계 결재는 목록에 표시하고 결정할 수 있지만 전용 상세는 없다", async () => {
  const {
    rows: [{ id }],
  } = await db.query(
    `with created as (
    insert into approval_requests (kind,title,owner_id,employee_id,org_id,applicant,organization)
    select 'fixture','다른 업무',id,employee_id,org_id,'신청자','A' from app_users where id=$1 returning id)
    insert into approval_steps (request_id,ordinal,label,account_id,employee_id,name,status)
    select id,1,'확인',$2,$3,'확인자','PENDING' from created returning request_id as id`,
    [applicantId, managerId, managerEmployee],
  );
  fixtures.push(id);
  expect((await list(manager)).rows.find((r) => r.id === id)).toMatchObject({
    kind: "fixture",
    currentStep: "확인",
  });
  await expect(read(manager, id)).rejects.toMatchObject(missing);
  expect(await act(manager, id, approve(1))).toMatchObject({
    status: "APPROVED",
    rowVersion: 2,
  });
  expect(
    (await list(manager, "?box=processed")).rows.find((r) => r.id === id),
  ).toMatchObject({ kind: "fixture", currentStep: null });
});

it("다음 단계 기록 실패 시 이전 단계, 문서 버전, 멱등 결과와 성공 감사를 롤백한다", async () => {
  const id = await ready();
  const input = approve(1);
  const constraint = "test_approval_" + id.replaceAll("-", "");
  // id는 실제 상신 결과에서 UUID로 검증한 이 시험 전용 문서다.
  await db.query(`alter table approval_steps add constraint "${constraint}"
    check (request_id <> '${id}'::uuid or ordinal <> 2 or status <> 'PENDING') not valid`);
  try {
    await expect(act(manager, id, input)).rejects.toMatchObject({
      status: 500,
      code: "INTERNAL",
    });
  } finally {
    await db.query(
      `alter table approval_steps drop constraint "${constraint}"`,
    );
  }
  const after = await read(admin, id);
  expect(after.rowVersion).toBe(1);
  expect(after.steps.map((s) => s.status)).toEqual(["PENDING", "WAITING"]);
  expect(after.steps.every((s) => s.actedAt === null)).toBe(true);
  expect(
    (
      await db.query("select 1 from command_results where idempotency_key=$1", [
        input.requestId,
      ])
    ).rows,
  ).toEqual([]);
  expect(
    (
      await db.query(
        `select 1 from audit_events where action='approval.decision'
    and outcome='SUCCESS' and subject_ids @> jsonb_build_array($1::text)`,
        [id],
      )
    ).rows,
  ).toEqual([]);
  expect(await act(manager, id, input)).toMatchObject({
    rowVersion: 2,
    status: "PENDING",
  });
});

it("같은 단계의 승인과 반려가 경합할 때 한 결정만 남긴다", async () => {
  const id = await ready();
  const input = approve(1);
  const rejected = {
    requestId: key(),
    rowVersion: 1,
    decision: "REJECTED",
    reason: "일정 중복",
  };
  const [won, lost] = await race(
    id,
    () => act(manager, id, input, "decision", "decision"),
    () => act(manager, id, rejected, "decision", "decision"),
  );
  expect(won).toMatchObject({
    status: "fulfilled",
    value: { status: "PENDING", rowVersion: 2 },
  });
  expect(lost).toMatchObject({ status: "rejected", reason: stale });
  const final = await read(admin, id);
  expect(final.rowVersion).toBe(2);
  expect(final.steps.filter((s) => s.actedAt)).toHaveLength(1);
  expect(final.steps.map((s) => s.status)).toEqual(["APPROVED", "PENDING"]);
  expect(
    (
      await db.query(
        "select idempotency_key from command_results where actor_id=$1 and operation='approval.decision' and idempotency_key=any($2)",
        [managerId, [input.requestId, rejected.requestId]],
      )
    ).rows,
  ).toEqual([{ idempotency_key: input.requestId }]);
});

it("구매 상세는 접수 시점 품목과 분할 발주별 누적 입고를 구분한다", async () => {
  const numbers = [63000001, 63000002];
  const [a, b] = [randomUUID(), randomUUID()].sort();
  const [first, second] = [randomUUID(), randomUUID()];
  const draft = randomUUID();
  const orderedAt = "2026-07-10T03:04:05.123Z";
  const confirmedAt = "2026-07-12T07:08:09.456Z";
  const client = await db.connect();
  let id: string;
  let lines;
  try {
    await client.query("begin");
    expect(
      (
        await client.query(
          "select id from purchase_orders where number=any($1)",
          [numbers],
        )
      ).rows,
    ).toEqual([]);
    id = (
      await client.query(
        `insert into approval_requests
      (kind,title,owner_id,employee_id,org_id,applicant,organization,status,row_version,closed_at)
      select 'purchase','구매 접수 원본',id,employee_id,org_id,'신청자','A','APPROVED',2,now()
      from app_users where id=$1 returning id`,
        [applicantId],
      )
    ).rows[0].id;
    await client.query(
      "insert into purchase_drafts(id,owner_id,lines) values ($1,$2,'[]')",
      [draft, applicantId],
    );
    await client.query(
      "insert into purchase_submissions(approval_id,draft_id) values ($1,$2)",
      [id, draft],
    );
    // 품목 접수 순서와 발주 행의 source_line_id 오름차순이 반대가 되도록 구성한다.
    const items = (
      await client.query(
        "select id from purchase_items where code in ('IT-001','IT-002') order by code",
      )
    ).rows;
    expect(items).toHaveLength(2);
    lines = [
      {
        id: items[0].id,
        sourceLineId: b,
        code: "SNAP-B",
        name: "접수 품목 B",
        unit: "대",
        quantity: 6,
      },
      {
        id: items[1].id,
        sourceLineId: a,
        code: "SNAP-A",
        name: "접수 품목 A",
        unit: "개",
        quantity: 10,
      },
    ];
    for (const [index, line] of lines.entries()) {
      await client.query(
        `insert into purchase_lines(approval_id,source_line_id,ordinal,item_id,code,name,unit,quantity)
        values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          line.sourceLineId,
          index + 1,
          line.id,
          line.code,
          line.name,
          line.unit,
          line.quantity,
        ],
      );
    }
    for (const [order, number, supplier, confirmed] of [
      [second, numbers[1], "공급사 B", null],
      [first, numbers[0], "공급사 A", confirmedAt],
    ]) {
      await client.query(
        `insert into purchase_orders(id,number,approval_id,supplier_id,supplier,created_by,created_at,confirmed_at)
        select $1,$2,$3,id,$4,$5,$6,$7 from purchase_suppliers where code='SUP-A'`,
        [order, number, id, supplier, applicantId, orderedAt, confirmed],
      );
    }
    await client.query(
      `insert into purchase_order_lines(order_id,approval_id,source_line_id,quantity)
      values ($1,$2,$3,6),($1,$2,$4,7),($5,$2,$4,3)`,
      [first, id, b, a, second],
    );
    await client.query(
      `insert into purchase_receipts(order_id,source_line_id,quantity,location,received_by)
      values ($1,$2,2,'A',$3),($1,$2,3,'B',$3),($1,$4,1,'A',$3)`,
      [first, a, applicantId, b],
    );
    await client.query("commit");
    fixtures.push(id);
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
  try {
    const snapshot = {
      lines,
      orders: [
        {
          id: first,
          number: documentNumber("purchaseOrder", numbers[0]),
          supplier: "공급사 A",
          createdAt: orderedAt,
          confirmedAt,
          lines: [
            { sourceLineId: a, quantity: 7, received: 5 },
            { sourceLineId: b, quantity: 6, received: 1 },
          ],
        },
        {
          id: second,
          number: documentNumber("purchaseOrder", numbers[1]),
          supplier: "공급사 B",
          createdAt: orderedAt,
          confirmedAt: null,
          lines: [{ sourceLineId: a, quantity: 3, received: 0 }],
        },
      ],
    };
    const response = detail
      .extend({ kind: z.literal("purchase"), purchase: z.unknown() })
      .parse(await request(admin, root + "/" + id));
    expect(response.purchase).toEqual(snapshot);
    expect(response).toMatchObject({
      id,
      status: "APPROVED",
      allowedActions: [],
      policyVersion: null,
    });
    await expect(request(other, root + "/" + id)).rejects.toMatchObject(
      missing,
    );
  } finally {
    await db.query("delete from purchase_receipts where order_id=any($1)", [
      [first, second],
    ]);
    await db.query("delete from purchase_order_lines where approval_id=$1", [
      id,
    ]);
    await db.query("delete from purchase_orders where approval_id=$1", [id]);
    await db.query("delete from purchase_lines where approval_id=$1", [id]);
    await db.query("delete from purchase_submissions where approval_id=$1", [
      id,
    ]);
    await db.query("delete from purchase_drafts where id=$1", [draft]);
  }
});
