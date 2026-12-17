import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  educationReasonMaxLength,
  educationRequestSave,
} from "../../packages/contracts/education-requests";
import { submitCommand } from "../../packages/contracts/approvals";
import { api, type Client, db, RawBody } from "./harness";
import {
  denied,
  expectCommand,
  invalid,
  missing,
  org,
  request,
  reused,
  review,
  saveDraft,
  stale,
  submit,
} from "./approval-fixtures";

const base = "/api/requests";
const courseId = "2";
let owner: Client, admin: Client;
let ownerId: string, adminId: string;
const actors: string[] = [];
beforeAll(async () => {
  const usernames = ["api-draft-owner", "api-draft-admin"];
  const { rows } = await db.query(
    `select username from "user" where username=any($1) or email=any($2)
    union all select subject from app_users where issuer='local-password' and subject=any($1)`,
    [usernames, usernames.map((name) => name + "@password.example.invalid")],
  );
  expect(rows, "이미 사용 중인 교육 초안 계정").toEqual([]);
  async function create(username: string, role: string, dataScope: string) {
    // 같은 사원에게 연결된 두 계정도 본인 초안만 조회한다. 결재선에 없는 사원을 쓴다.
    const client = await api.createUser({
      username,
      role,
      dataScope,
      orgId: org,
      employeeId: "00000000-0000-4000-8000-000000000001",
    });
    const account = await db.query(
      "select id from app_users where issuer='local-password' and subject=$1",
      [username],
    );
    actors.push(account.rows[0].id);
    return client;
  }
  owner = await create(usernames[0], "ORG_MANAGER", "ORG");
  admin = await create(usernames[1], "HR_ADMIN", "ALL");
  [ownerId, adminId] = actors;
});
afterAll(async () => {
  const approvals = (
    await db.query("select id from approval_requests where owner_id=any($1)", [
      actors,
    ])
  ).rows.map((row) => row.id);
  await db.query(
    "delete from education_submissions where approval_id=any($1)",
    [approvals],
  );
  await db.query("delete from approval_steps where request_id=any($1)", [
    approvals,
  ]);
  await db.query("delete from approval_requests where id=any($1)", [approvals]);
  await db.query("delete from education_drafts where owner_id=any($1)", [
    actors,
  ]);
  await db.query("delete from command_results where actor_id=any($1)", [
    actors,
  ]);
  await api.cleanup();
});
const course = z.strictObject({
  id: z.string(),
  code: z.string(),
  name: z.string(),
});
const summary = z.strictObject({
  id: z.uuid(),
  rowVersion: z.number().int(),
  course: course.nullable(),
  status: z.literal("DRAFT"),
  updatedAt: z.iso.datetime(),
});
async function getDraft(client: Client, id: string) {
  return summary
    .extend({ reason: z.string() })
    .parse(await request(client, base + "/" + id));
}
async function inbox(client: Client) {
  return z
    .strictObject({
      drafts: z.array(summary),
      courses: z.array(
        course.extend({
          acceptingRequests: z.boolean(),
          available: z.boolean().optional(),
        }),
      ),
      applicant: z.strictObject({
        account: z.string(),
        employee: z
          .strictObject({ employeeNo: z.string(), name: z.string() })
          .nullable(),
      }),
    })
    .parse(await request(client, base));
}

// 먼저 초안 행에 도달한 요청이 계정 잠금을 가진 채 기다리도록 한다.
// 두 요청의 대기를 확인한 뒤 잠금을 풀어 서버별 승자가 달라지지 않게 한다.
async function race<A, B>(
  id: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
) {
  const tx = await db.connect();
  try {
    await tx.query("begin");
    const { rows } = await tx.query(
      "select pg_backend_pid() as pid from education_drafts where id=$1 for update",
      [id],
    );
    const waiting = (n: number) =>
      expect
        .poll(
          async () =>
            (
              await db.query(
                `with recursive blocked(pid) as (
       select $1::int union select a.pid from pg_stat_activity a join blocked b on b.pid=any(pg_blocking_pids(a.pid))
       ) select (count(*)-1)::int as n from blocked`,
                [rows[0].pid],
              )
            ).rows[0].n,
          { timeout: 5000 },
        )
        .toBeGreaterThanOrEqual(n);
    const winner = first();
    await waiting(1);
    const results = Promise.allSettled([winner, second()] as const);
    await waiting(2);
    return results;
  } finally {
    await tx.query("rollback");
    tx.release();
  }
}

it("요청 출처와 인증, 초안과 상신 문서 경로의 오류를 구분한다", async () => {
  const anon = api.anonymous();
  await expect(inbox(anon)).rejects.toMatchObject({ status: 401 });
  for (const path of [base, base + "/bad/submit"]) {
    await expect(
      request(
        anon,
        path,
        {},
        { origin: "https://invalid.example", "content-type": "text/plain" },
      ),
    ).rejects.toMatchObject(denied);
    await expect(
      request(anon, path, {}, { "content-type": "text/plain" }),
    ).rejects.toMatchObject({ ...invalid, message: "JSON 요청이 필요합니다" });
    await expect(request(anon, path, {})).rejects.toMatchObject({
      status: 401,
    });
  }
  await expect(getDraft(owner, "bad")).rejects.toMatchObject({
    ...missing,
    message: "신청서를 찾을 수 없습니다",
  });
  await expect(review(owner, "bad")).rejects.toMatchObject({
    ...missing,
    message: "신청서를 찾을 수 없습니다.",
  });
  await expect(submit(owner, "bad", {})).rejects.toMatchObject(missing);
  await expect(saveDraft(owner, new RawBody("{"))).rejects.toMatchObject({
    ...invalid,
    issues: expect.any(Array),
  });
  await expect(submit(owner, randomUUID(), {})).rejects.toMatchObject({
    ...invalid,
    issues: expect.any(Array),
  });
});

// 저장, 상신에 optional, default, transform, 배열은 없다. 신규 저장은 id와 rowVersion이 없는 분기다.
it("같은 요청의 동시 저장은 초안과 감사를 한 건만 남기고 공백과 줄바꿈을 유지한다", async () => {
  const reason = "  첫 번째 줄\n\n두 번째 줄  ";
  const input = { requestId: randomUUID(), courseId: null, reason };
  const [first, retry] = await Promise.all([
    saveDraft(owner, input),
    saveDraft(owner, input),
  ]);
  expect(retry).toEqual(first);
  expect(first.rowVersion).toBe(1);
  await expect(getDraft(owner, first.id)).resolves.toMatchObject({
    ...first,
    course: null,
    reason,
    status: "DRAFT",
  });
  const list = await inbox(owner);
  expect(list.drafts.filter((item) => item.id === first.id)).toHaveLength(1);
  expect(list.courses).toContainEqual(
    expect.objectContaining({
      id: courseId,
      code: "ED-002",
      name: "데이터 분석 1차",
    }),
  );
  const audit = await expectCommand(
    ownerId,
    "education.draft.save",
    input.requestId,
    educationRequestSave.parse(input),
    first,
  );
  expect(JSON.stringify(audit)).not.toContain("두 번째 줄");
  await expect(
    saveDraft(owner, { ...input, reason: reason.trim() }),
  ).rejects.toMatchObject(reused);
  await expect(
    saveDraft(owner, { ...input, courseId: undefined }),
  ).rejects.toMatchObject(invalid);
  await expect(
    saveDraft(owner, { ...input, id: null, rowVersion: null }),
  ).rejects.toMatchObject(invalid);
});

it("동일 버전 수정은 한 번만 저장하고 다른 편집자의 덮어쓰기를 막는다", async () => {
  const initial = await saveDraft(owner, {
    requestId: randomUUID(),
    courseId,
    reason: "",
  });
  const edit = {
    ...initial,
    courseId: "4",
    reason: "수정한 사유\n두 번째 줄",
    requestId: randomUUID(),
  };
  const saved = await saveDraft(owner, edit);
  expect(saved).toEqual({ id: initial.id, rowVersion: 2 });
  await expect(saveDraft(owner, edit)).resolves.toEqual(saved);
  await expect(getDraft(owner, initial.id)).resolves.toMatchObject({
    course: { code: "ED-004" },
    reason: edit.reason,
    rowVersion: 2,
  });
  const send = (reason: string) =>
    saveDraft(
      owner,
      { ...edit, rowVersion: 2, requestId: randomUUID(), reason },
      { "x-ax-test-race": "draft-edit" },
    );
  const [first, second] = await race(
    initial.id,
    () => send("첫 화면"),
    () => send("두 번째 화면"),
  );
  expect(first).toMatchObject({
    status: "fulfilled",
    value: { rowVersion: 3 },
  });
  expect(second).toMatchObject({ status: "rejected", reason: stale });
  await expect(getDraft(owner, initial.id)).resolves.toMatchObject({
    rowVersion: 3,
    reason: "첫 화면",
  });
});

it("같은 사원에 연결된 관리자 계정도 다른 계정의 초안을 열거나 수정할 수 없다", async () => {
  const saved = await saveDraft(owner, {
    requestId: randomUUID(),
    courseId,
    reason: "본인만 볼 수 있는 사유",
  });
  expect((await inbox(admin)).drafts.map((item) => item.id)).not.toContain(
    saved.id,
  );
  await expect(getDraft(admin, saved.id)).rejects.toMatchObject(missing);
  await expect(review(admin, saved.id)).rejects.toMatchObject(missing);
  const other = {
    ...saved,
    courseId,
    reason: "남의 신청 변경",
    requestId: randomUUID(),
  };
  await expect(saveDraft(admin, other)).rejects.toMatchObject(missing);
  await expect(saveDraft(admin, other)).rejects.toMatchObject(missing);
  await expect(getDraft(owner, saved.id)).resolves.toMatchObject({
    rowVersion: 1,
    reason: "본인만 볼 수 있는 사유",
  });
  const stored = await db.query(
    "select http_status,result from command_results where actor_id=$1 and idempotency_key=$2",
    [adminId, other.requestId],
  );
  expect(stored.rows).toMatchObject([
    { http_status: 404, result: { code: "NOT_FOUND" } },
  ]);
  expect(stored.rows[0].result).not.toHaveProperty("approvalId");
});

it("미등록 과정의 생성과 수정은 기존 목록과 버전을 바꾸지 않는다", async () => {
  const count = (await inbox(owner)).drafts.length;
  await expect(
    saveDraft(owner, {
      requestId: randomUUID(),
      courseId: "999",
      reason: "미등록 과정",
    }),
  ).rejects.toMatchObject(invalid);
  expect((await inbox(owner)).drafts).toHaveLength(count);
  const saved = await saveDraft(owner, {
    requestId: randomUUID(),
    courseId,
    reason: "이전 사유",
  });
  await expect(
    saveDraft(owner, {
      ...saved,
      requestId: randomUUID(),
      courseId: "999",
      reason: "새 사유",
    }),
  ).rejects.toMatchObject(invalid);
  await expect(getDraft(owner, saved.id)).resolves.toMatchObject({
    rowVersion: 1,
    course: { code: "ED-002" },
    reason: "이전 사유",
  });
});

it("사유 길이, 소유자 주입과 불완전한 수정 키를 검증한다", async () => {
  const input = {
    requestId: randomUUID(),
    courseId: null,
    reason: "가".repeat(educationReasonMaxLength),
  };
  const saved = await saveDraft(owner, input);
  const next = { ...input, ...saved, requestId: randomUUID() };
  for (const bad of [
    { ...next, reason: input.reason + "나" },
    { ...next, ownerId: adminId },
    { ...input, id: saved.id },
    { ...input, rowVersion: 1 },
  ]) {
    await expect(saveDraft(owner, bad)).rejects.toMatchObject({
      ...invalid,
      issues: expect.any(Array),
      details: expect.any(Object),
    });
  }
  await expect(getDraft(owner, saved.id)).resolves.toMatchObject({
    reason: input.reason,
    rowVersion: 1,
  });
});

it("현재 권한이 바뀌면 저장 결과 재생, 조회와 신규 저장을 다시 판정한다", async () => {
  const input = {
    requestId: randomUUID(),
    courseId: null,
    reason: "권한 재확인",
  };
  const saved = await saveDraft(owner, input);
  try {
    // HTTP는 매번 최신 계정으로 인증한다. 이전 버전의 명령 재생과 실제 읽기 권한 회수를 따로 확인한다.
    await db.query("update app_users set authz_version=2 where id=$1", [
      ownerId,
    ]);
    await expect(saveDraft(owner, input)).rejects.toMatchObject({
      ...denied,
      message: "권한이 변경되었습니다",
    });
    await db.query(
      "update app_users set role_code='PURCHASE_REQUESTER' where id=$1",
      [ownerId],
    );
    await expect(getDraft(owner, saved.id)).rejects.toMatchObject(denied);
    await expect(saveDraft(owner, input)).rejects.toMatchObject(denied);
    const deniedAudit = await db.query(
      "select id from audit_events where actor_id=$1 and action='education.draft.save' and outcome='DENIED'",
      [ownerId],
    );
    expect(deniedAudit.rows.length).toBeGreaterThanOrEqual(2);
    await db.query(
      "update app_users set role_code='ORG_MANAGER',active=0 where id=$1",
      [ownerId],
    );
    await expect(inbox(owner)).rejects.toMatchObject(denied);
    await expect(
      saveDraft(owner, { ...input, requestId: randomUUID() }),
    ).rejects.toMatchObject(denied);
  } finally {
    await db.query(
      "update app_users set role_code='ORG_MANAGER',authz_version=1,active=1 where id=$1",
      [ownerId],
    );
  }
});

async function prepare() {
  const create = {
    requestId: randomUUID(),
    courseId,
    reason: "보존할 교육 사유",
  };
  const draft = await saveDraft(owner, create);
  const checked = await review(owner, draft.id);
  expect(checked).toMatchObject({
    courseId,
    reason: create.reason,
    rowVersion: draft.rowVersion,
  });
  const input = submitCommand.parse({
    requestId: randomUUID(),
    rowVersion: draft.rowVersion,
    reviewToken: checked.reviewToken,
  });
  return { create, draft, input };
}

it("상신 동시 재전송은 한 건만 접수하고 새 키와 저장 재시도에는 원래 결재 ID를 반환한다", async () => {
  const { create, draft, input } = await prepare();
  await expect(submit(admin, draft.id, input)).rejects.toMatchObject(missing);
  const [first, again] = await Promise.all([
    submit(owner, draft.id, input),
    submit(owner, draft.id, input),
  ]);
  expect(first).toEqual(again);
  expect(first.status).toBe("PENDING");
  await expect(
    submit(owner, draft.id, { ...input, reviewToken: "0".repeat(64) }),
  ).rejects.toMatchObject(reused);
  const locked = {
    status: 409,
    code: "ALREADY_SUBMITTED",
    message: "이미 접수된 신청입니다.",
    approvalId: first.id,
  };
  await expect(
    submit(owner, draft.id, { ...input, requestId: randomUUID() }),
  ).rejects.toMatchObject(locked);
  await expect(getDraft(owner, draft.id)).rejects.toMatchObject(locked);
  await expect(saveDraft(owner, create)).rejects.toMatchObject(locked);
  const edit = { ...draft, requestId: randomUUID(), courseId, reason: "수정" };
  await expect(saveDraft(owner, edit)).rejects.toMatchObject(locked);
  await expect(saveDraft(owner, edit)).rejects.toMatchObject(locked);
  const stored = await db.query(
    "select http_status,result from command_results where actor_id=$1 and operation='education.draft.save' and idempotency_key=$2",
    [ownerId, edit.requestId],
  );
  expect(stored.rows).toEqual([
    {
      http_status: 409,
      result: {
        code: locked.code,
        message: locked.message,
        approvalId: first.id,
      },
    },
  ]);
  expect((await inbox(owner)).drafts.some((row) => row.id === draft.id)).toBe(
    false,
  );
  await expect(
    request(owner, "/api/approvals/" + first.id),
  ).resolves.toMatchObject({
    id: first.id,
    receipt: first.receipt,
    kind: "education",
    education: { reason: create.reason },
  });
  const mine = await request(owner, "/api/approvals?box=mine&page=1");
  expect(mine).toMatchObject({
    rows: [{ id: first.id, receipt: first.receipt }],
  });
  expect(JSON.stringify(mine)).not.toContain(create.reason);
  const audit = await expectCommand(
    ownerId,
    "education.submit",
    input.requestId,
    { id: draft.id, input },
    first,
  );
  expect(JSON.stringify(audit)).not.toContain(create.reason);
});

it.each(["상신", "수정"])(
  "%s이 먼저 잠그면 동시에 도착한 다른 요청은 검토 내용이나 수정본을 덮지 않는다",
  async (first) => {
    const { create, draft, input } = await prepare();
    const headers = { "x-ax-test-race": "education-write" };
    const send = () => submit(owner, draft.id, input, headers);
    const edit = () =>
      saveDraft(
        owner,
        {
          ...draft,
          requestId: randomUUID(),
          courseId,
          reason: "나중에 바꾼 내용",
        },
        headers,
      );
    if (first === "상신") {
      const [submitted, changed] = await race(draft.id, send, edit);
      expect(submitted.status).toBe("fulfilled");
      if (submitted.status === "rejected") throw submitted.reason;
      expect(changed).toMatchObject({
        status: "rejected",
        reason: {
          status: 409,
          code: "ALREADY_SUBMITTED",
          approvalId: submitted.value.id,
        },
      });
      await expect(
        request(owner, "/api/approvals/" + submitted.value.id),
      ).resolves.toMatchObject({ education: { reason: create.reason } });
    } else {
      const [changed, submitted] = await race(draft.id, edit, send);
      expect(changed).toMatchObject({
        status: "fulfilled",
        value: { id: draft.id, rowVersion: 2 },
      });
      expect(submitted).toMatchObject({ status: "rejected", reason: stale });
      await expect(getDraft(owner, draft.id)).resolves.toMatchObject({
        reason: "나중에 바꾼 내용",
        rowVersion: 2,
      });
    }
  },
);

it("신청자 활성 값은 인증과 동일하게 0일 때만 비활성으로 판정한다", async () => {
  await db.query("update app_users set active=2 where id=$1", [ownerId]);
  try {
    const { draft, input } = await prepare();
    expect((await submit(owner, draft.id, input)).status).toBe("PENDING");
  } finally {
    await db.query("update app_users set active=1 where id=$1", [ownerId]);
  }
});
