import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  policyEdit,
  policyKind,
  policyStep,
} from "../../packages/contracts/approval-policies";
import { submitCommand } from "../../packages/contracts/approvals";
import { purchaseSave } from "../../packages/contracts/purchasing";
import { api, type Client, db, RawBody } from "./harness";
import {
  applicantId,
  managerId,
  reviewerId,
  org,
  managerEmployee,
  reviewerEmployee,
  denied,
  invalid,
  missing,
  reused,
  stale,
  request,
  expectCommand,
  savedDraft,
  saveDraft,
  review,
  submit,
  checkedApproval,
} from "./approval-fixtures";

const root = "/api/approval-policies";
const purchase = "/api/purchase-requests";
const buyerId = "55555555-5555-4555-8555-555555555555";
const chiefId = "66666666-6666-4666-8666-666666666666";
const courseId = "API-POLICY-61";
let admin: Client, manager: Client, user: Client, chief: Client, alt: Client;
const keys: string[] = [],
  drafts: string[] = [],
  purchases: string[] = [];
function key() {
  const id = randomUUID();
  keys.push(id);
  return id;
}
let createdCourse = false;
let heads: { kind: string; revision: number; version_id: string }[] = [];
beforeAll(async () => {
  admin = await api.as("hr-admin");
  manager = await api.as("org-manager");
  user = await api.as("purchase-user");
  chief = await api.as("purchase-manager");
  alt = await api.as("education-reviewer");
  heads = (
    await db.query(
      "select kind,revision,version_id from approval_policies where kind in ('education','purchase') order by kind",
    )
  ).rows;
  expect(heads).toHaveLength(2);
  await db.query(
    "insert into education_courses(id,code,name) values ($1,$1,'결재 통합 검사')",
    [courseId],
  );
  createdCourse = true;
});

afterAll(async () => {
  if (!createdCourse) return;
  const versions = (
    await db.query(
      "select result->>'id' as id from command_results where actor_id=$1 and operation='policy.publish' and idempotency_key=any($2)",
      [applicantId, keys],
    )
  ).rows.map((row) => row.id);
  // 이 시험에서 발행한 정책이 적용 중인 경우에만 원래 head와 revision을 복원한다.
  for (const head of heads) {
    await db.query(
      "update approval_policies set revision=$1,version_id=$2 where kind=$3 and version_id=any($4)",
      [head.revision, head.version_id, head.kind, versions],
    );
  }
  const approvals = (
    await db.query(
      "select approval_id from purchase_submissions where draft_id=any($1) union all select approval_id from education_submissions where draft_id=any($2)",
      [purchases, drafts],
    )
  ).rows.map((row) => row.approval_id);
  await db.query("delete from purchase_lines where approval_id=any($1)", [
    approvals,
  ]);
  await db.query("delete from purchase_submissions where draft_id=any($1)", [
    purchases,
  ]);
  await db.query("delete from education_submissions where draft_id=any($1)", [
    drafts,
  ]);
  await db.query("delete from approval_steps where request_id=any($1)", [
    approvals,
  ]);
  await db.query("delete from approval_requests where id=any($1)", [approvals]);
  await db.query("delete from purchase_drafts where id=any($1)", [purchases]);
  await db.query("delete from education_drafts where id=any($1)", [drafts]);
  await db.query("delete from education_courses where id=$1", [courseId]);
  await db.query("delete from approval_policy_steps where version_id=any($1)", [
    versions,
  ]);
  await db.query("delete from approval_policy_versions where id=any($1)", [
    versions,
  ]);
  await db.query(
    "delete from command_results where actor_id=any($1) and idempotency_key=any($2)",
    [[applicantId, managerId, reviewerId, buyerId, chiefId], keys],
  );
  expect(
    (
      await db.query(
        "select kind,revision,version_id from approval_policies where kind in ('education','purchase') order by kind",
      )
    ).rows,
  ).toEqual(heads);
});
const directory = z.strictObject({
  policies: z.array(
    z.strictObject({
      kind: policyKind,
      revision: z.number().int(),
      steps: z.array(policyStep),
    }),
  ),
  employees: z.array(
    z.strictObject({ id: z.uuid(), name: z.string(), employeeNo: z.string() }),
  ),
  applicants: z.array(
    z.strictObject({ id: z.uuid(), subject: z.string(), issuer: z.string() }),
  ),
});
async function policy(kind: "education" | "purchase") {
  return directory
    .parse(await request(admin, root))
    .policies.find((row) => row.kind === kind)!;
}
async function publish(
  client: Client,
  body: unknown,
  headers?: Record<string, string>,
) {
  return z
    .strictObject({ id: z.uuid(), revision: z.number().int() })
    .parse(await request(client, root, body, headers));
}
async function preview(client: Client, body: unknown) {
  return z
    .array(z.strictObject({ label: z.string(), name: z.string() }))
    .parse(await request(client, root + "/preview", body));
}
it("결재선 조회, 미리보기와 발행에서 출처, 인증, 입력, 권한과 중복 사원을 검증한다", async () => {
  const anon = api.anonymous();
  await expect(request(anon, root)).rejects.toMatchObject({ status: 401 });
  for (const path of [root, root + "/preview"]) {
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
    await expect(request(user, path, new RawBody("{"))).rejects.toMatchObject({
      ...invalid,
      issues: expect.any(Array),
      details: expect.any(Object),
    });
  }
  await expect(request(user, root)).rejects.toMatchObject(denied);
  const current = await policy("purchase");
  const previewInput = { ...current, applicantId: buyerId };
  await expect(preview(user, previewInput)).rejects.toMatchObject(denied);
  await expect(
    preview(admin, { ...previewInput, applicantId: randomUUID() }),
  ).rejects.toMatchObject({ ...invalid, message: "신청 계정을 확인하세요." });
  await expect(
    preview(admin, { ...previewInput, applicantId: managerId }),
  ).rejects.toMatchObject({
    ...invalid,
    message: "신청자와 단계별 결재자는 서로 다른 사원이어야 합니다.",
  });
  for (const step of current.steps) {
    await expect(
      publish(admin, { ...current, requestId: key(), steps: [step, step] }),
    ).rejects.toMatchObject({
      ...invalid,
      message: "중복된 결재자 기준을 확인하세요.",
    });
  }
  await expect(
    publish(admin, {
      ...current,
      requestId: key(),
      steps: [{ ...current.steps[1], employeeId: randomUUID() }],
    }),
  ).rejects.toMatchObject({
    ...invalid,
    message: "재직 중인 지정 사원을 선택하세요.",
  });
});
async function preparePurchase() {
  const { items } = z
    .object({ items: z.array(z.object({ id: z.uuid() })).min(2) })
    .parse(await request(user, purchase));
  const lines = items.slice(0, 2).map((item, index) => ({
    id: randomUUID(),
    itemId: item.id,
    quantity: index === 0 ? 10 : 4,
  }));
  const draft = savedDraft.parse(
    await request(
      user,
      purchase,
      purchaseSave.parse({ requestId: key(), lines }),
    ),
  );
  purchases.push(draft.id);
  const path = purchase + "/" + draft.id;
  const checked = z
    .object({
      rowVersion: z.literal(draft.rowVersion),
      reviewToken: submitCommand.shape.reviewToken,
    })
    .parse(await request(user, path + "/review"));
  const input = submitCommand.parse({ ...checked, requestId: key() });
  return async () =>
    checkedApproval(await request(user, path + "/submit", input));
}
const approve = async (client: Client, id: string, rowVersion: number) =>
  checkedApproval(
    await request(client, "/api/approvals/" + id + "/decision", {
      decision: "APPROVED",
      requestId: key(),
      rowVersion,
    }),
  );

// policy.publish에는 optional, default, 중첩 배열이 없다. 조직 책임자의 employeeId는 null이 필수다.
it("구매 정책 동시 발행은 한 번만 반영하고 기존 결재선은 유지하며 이전 검토 토큰을 거절한다", async () => {
  const old = await policy("purchase");
  const before = await (await preparePurchase())(),
    waiting = await preparePurchase();
  const steps = old.steps.map((step) =>
    step.source === "NAMED_EMPLOYEE"
      ? { ...step, employeeId: reviewerEmployee }
      : step,
  );
  const edit = { ...old, steps };
  const input = { ...edit, requestId: key() };
  await expect(publish(user, input)).rejects.toMatchObject(denied);
  await expect(
    publish(admin, {
      ...input,
      steps: [{ ...steps[0], employeeId: undefined }, steps[1]],
    }),
  ).rejects.toMatchObject({ ...invalid, issues: expect.any(Array) });
  const line = await preview(admin, { ...edit, applicantId: buyerId });
  expect(line[1].name).toContain("05");
  const race = [input, { ...input, requestId: key() }];
  const writers = await Promise.allSettled(
    race.map((body) =>
      publish(admin, body, { "x-ax-test-race": "policy-publish" }),
    ),
  );
  const successes = writers.filter((row) => row.status === "fulfilled");
  expect(successes).toHaveLength(1);
  expect(writers.find((row) => row.status === "rejected")).toMatchObject({
    reason: { ...stale, message: "처리 상태가 바뀌었습니다. 다시 조회하세요." },
  });
  const result = successes[0].value;
  const winner = race[writers.findIndex((row) => row.status === "fulfilled")];
  expect(result.revision).toBe(old.revision + 1);
  await expect(
    publish(admin, {
      ...winner,
      steps: steps.map((step) => ({ ...step, label: " " + step.label + " " })),
    }),
  ).resolves.toEqual(result);
  await expect(
    publish(admin, { ...winner, steps: [...steps].reverse() }),
  ).rejects.toMatchObject(reused);
  await expectCommand(
    applicantId,
    "policy.publish",
    winner.requestId,
    policyEdit.extend({ requestId: z.uuid() }).parse(winner),
    result,
  );
  expect(await policy("purchase")).toEqual({
    ...edit,
    revision: result.revision,
  });
  await expect(waiting()).rejects.toMatchObject(stale);
  const after = await (await preparePurchase())();
  const snapshots = await db.query(
    "select id,policy_version_id from approval_requests where id=any($1)",
    [[before.id, after.id]],
  );
  expect(snapshots.rows).toEqual(
    expect.arrayContaining([
      {
        id: before.id,
        policy_version_id: heads.find((h) => h.kind === "purchase")!.version_id,
      },
      { id: after.id, policy_version_id: result.id },
    ]),
  );
  await approve(manager, before.id, 1);
  await approve(manager, after.id, 1);
  const pending = z
    .object({ rows: z.array(z.object({ id: z.uuid() })) })
    .parse(await request(chief, "/api/approvals?box=pending&page=1"));
  expect(pending.rows.map((row) => row.id)).toContain(before.id);
  await expect(
    request(chief, "/api/approvals/" + after.id),
  ).rejects.toMatchObject(missing);
  await expect(approve(alt, after.id, 2)).resolves.toMatchObject({
    status: "APPROVED",
  });
  await expect(approve(chief, before.id, 2)).resolves.toMatchObject({
    status: "APPROVED",
  });
});

it("교육 신청은 공석, 동일인, 모집 마감과 검토 이후의 결재선 변경을 다시 검사한다", async () => {
  async function prepare(client: Client) {
    const draft = await saveDraft(client, {
      requestId: key(),
      courseId,
      reason: "결재 정책 검증",
    });
    drafts.push(draft.id);
    return draft;
  }
  const draft = await prepare(admin);
  const { reviewToken, rowVersion } = await review(admin, draft.id);
  const input = { requestId: key(), reviewToken, rowVersion };
  const self = await prepare(manager);
  await expect(review(manager, self.id)).rejects.toMatchObject(invalid);
  await db.query(
    "update education_courses set accepting_requests=false where id=$1",
    [courseId],
  );
  await expect(submit(admin, draft.id, input)).rejects.toMatchObject(invalid);
  await db.query(
    "update education_courses set accepting_requests=true where id=$1",
    [courseId],
  );
  const current = await policy("education");
  const previous = (
    await db.query(
      "select manager_employee_id from organizations where id=$1",
      [org],
    )
  ).rows[0].manager_employee_id;
  expect(previous).toBe(managerEmployee);
  try {
    await db.query(
      "update organizations set manager_employee_id=null where id=$1 and manager_employee_id=$2",
      [org, previous],
    );
    await expect(review(admin, draft.id)).rejects.toMatchObject({
      ...invalid,
      message: "조직 책임자 담당자가 지정되지 않았습니다.",
    });
  } finally {
    await db.query(
      "update organizations set manager_employee_id=$1 where id=$2 and manager_employee_id is null",
      [previous, org],
    );
  }
  const duplicate = await publish(admin, {
    ...current,
    requestId: key(),
    steps: [
      current.steps[0],
      { ...current.steps[1], employeeId: managerEmployee },
    ],
  });
  await expect(review(admin, draft.id)).rejects.toMatchObject(invalid);
  await publish(admin, {
    ...current,
    revision: duplicate.revision,
    requestId: key(),
  });
  await expect(submit(admin, draft.id, input)).rejects.toMatchObject(stale);
  await expect(
    request(admin, "/api/requests/" + draft.id),
  ).resolves.toMatchObject({ rowVersion: 1 });
});
