import {
  getPolicies,
  publishPolicy,
} from "../../packages/server/approvals/policies";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "../../packages/server/db";
import {
  appUsers,
  approvalRequests,
  approvalSteps,
  educationSubmissions,
  educationDrafts,
  educationCourses,
  organizations,
  commandResults,
  auditEvents,
} from "../../packages/server/db/schema";
import { resolveActorContext } from "../../packages/server/auth/context";
import { approvalDetail as readDetail } from "../../packages/server/approvals/detail";
import {
  reviewEducation,
  submitEducation,
} from "../../packages/server/education-requests/approval";
import {
  saveEducationDraft,
  getEducationDraft,
  listEducationDrafts,
} from "../../packages/server/education-requests/service";
import {
  transitionApproval,
  listApprovals,
  createApproval,
} from "../../packages/server/approvals/service";

async function approvalDetail(...args: Parameters<typeof readDetail>) {
  const detail = await readDetail(...args);
  if (detail.kind !== "education") throw new Error("교육 신청이 필요합니다.");
  return detail;
}
const applicantId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  managerId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  reviewerId = "33333333-3333-4333-8333-333333333333";
const org = "11111111-1111-4111-8111-111111111111",
  managerEmployee = "00000000-0000-4000-8000-000000000002",
  reviewerEmployee = "00000000-0000-4000-8000-000000000005";
const draftIds: string[] = [],
  approvalIds: string[] = [];
const courseId = randomUUID().slice(0, 12);
const reason = "보존할 교육 사유 " + courseId;
beforeAll(async () => {
  await db
    .insert(educationCourses)
    .values({ id: courseId, code: courseId, name: "결재 통합 검사" });
});
afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(educationSubmissions)
      .where(inArray(educationSubmissions.approvalId, approvalIds));
    await tx
      .delete(approvalSteps)
      .where(inArray(approvalSteps.requestId, approvalIds));
    await tx
      .delete(approvalRequests)
      .where(inArray(approvalRequests.id, approvalIds));
    await tx
      .delete(educationDrafts)
      .where(inArray(educationDrafts.id, draftIds));
    await tx.delete(educationCourses).where(eq(educationCourses.id, courseId));
  });
});
async function prepare(actorId = applicantId) {
  const ctx = await resolveActorContext(actorId);
  const draft = await saveEducationDraft(ctx, {
    requestId: randomUUID(),
    courseId,
    reason,
  });
  draftIds.push(draft.id);
  return { ctx, draft };
}
async function ready() {
  const { ctx, draft } = await prepare();
  const review = await reviewEducation(ctx, draft.id);
  const input = {
    requestId: randomUUID(),
    rowVersion: draft.rowVersion,
    reviewToken: review.reviewToken,
  };
  const submitted = await submitEducation(ctx, draft.id, input);
  approvalIds.push(submitted.id);
  return { ctx, draft, input, submitted };
}
const decide = (rowVersion: number) => ({
  decision: "APPROVED",
  rowVersion,
  requestId: randomUUID(),
});
it("상신 재전송과 다른 키를 구별하고 접수 본문과 초안을 잠근다", async () => {
  const { ctx, draft } = await prepare();
  const review = await reviewEducation(ctx, draft.id);
  const input = {
    requestId: randomUUID(),
    rowVersion: draft.rowVersion,
    reviewToken: review.reviewToken,
  };
  const [first, again] = await Promise.all([
    submitEducation(ctx, draft.id, input),
    submitEducation(ctx, draft.id, input),
  ]);
  approvalIds.push(first.id);
  expect(first).toEqual(again);
  await expect(
    submitEducation(ctx, draft.id, { ...input, reviewToken: "0".repeat(64) }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  await expect(
    submitEducation(ctx, draft.id, { ...input, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409, approvalId: first.id });
  await expect(getEducationDraft(ctx, draft.id)).rejects.toMatchObject({
    status: 409,
    approvalId: first.id,
  });
  await expect(
    saveEducationDraft(ctx, {
      ...draft,
      courseId,
      reason: "수정",
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409, approvalId: first.id });
  expect(
    (await listEducationDrafts(ctx)).drafts.some((r) => r.id === draft.id),
  ).toBe(false);
  expect((await approvalDetail(ctx, first.id)).education.reason).toBe(reason);
  const list = await listApprovals(ctx, "mine", 1);
  expect(JSON.stringify(list)).not.toContain(reason);
  const [result] = await db
    .select()
    .from(commandResults)
    .where(eq(commandResults.idempotencyKey, input.requestId));
  expect(JSON.stringify(result.result)).not.toContain(reason);
  const audit = await db
    .select()
    .from(auditEvents)
    .where(
      sql`${auditEvents.subjectIds} @> ${JSON.stringify([first.id])}::jsonb`,
    );
  expect(audit).toHaveLength(1);
  expect(JSON.stringify(audit)).not.toContain(reason);
});
it("1차 이후에만 2차에 공개하고 회수와 최종 승인은 한 번만 확정한다", async () => {
  const { ctx, submitted: r } = await ready();
  const first = await resolveActorContext(managerId),
    second = await resolveActorContext(reviewerId);
  const otherProvider = await resolveActorContext(
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  );
  await expect(approvalDetail(otherProvider, r.id)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    transitionApproval(second, r.id, "decision", decide(1)),
  ).rejects.toMatchObject({ status: 404 });
  const a = decide(1);
  expect(await transitionApproval(first, r.id, "decision", a)).toMatchObject({
    rowVersion: 2,
    status: "PENDING",
  });
  expect(await transitionApproval(first, r.id, "decision", a)).toMatchObject({
    rowVersion: 2,
  });
  expect(
    (await listApprovals(second, "pending", 1)).rows.some(
      (item) => item.id === r.id,
    ),
  ).toBe(true);
  const race = await Promise.allSettled([
    transitionApproval(second, r.id, "decision", decide(2)),
    transitionApproval(ctx, r.id, "withdraw", {
      rowVersion: 2,
      requestId: randomUUID(),
    }),
  ]);
  expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  const final = await approvalDetail(ctx, r.id);
  expect(final.rowVersion).toBe(3);
  expect(["WITHDRAWN", "APPROVED"]).toContain(final.status);
  expect(final.steps.some((s) => s.status === "PENDING")).toBe(false);
});
it.each([1, 2])(
  "%i차 반려는 이유를 당사자에게만 보여 주고 이후 단계는 닫는다",
  async (n) => {
    const { ctx, submitted: r } = await ready();
    const first = await resolveActorContext(managerId),
      second = await resolveActorContext(reviewerId);
    if (n === 2) await transitionApproval(first, r.id, "decision", decide(1));
    const actor = n === 1 ? first : second;
    const input = {
      decision: "REJECTED",
      reason: "과정 일정 확인",
      requestId: randomUUID(),
      rowVersion: n,
    };
    await expect(
      transitionApproval(actor, r.id, "decision", { ...input, reason: "  " }),
    ).rejects.toThrow();
    await transitionApproval(actor, r.id, "decision", input);
    const detail = await approvalDetail(ctx, r.id);
    expect(detail.status).toBe("REJECTED");
    expect(detail.steps[n - 1].reason).toBe(input.reason);
    expect(detail.allowedActions).toEqual(["copy"]);
    expect(detail.steps[1].status).toBe(n === 1 ? "SKIPPED" : "REJECTED");
    expect(
      JSON.stringify(await listApprovals(actor, "processed", 1)),
    ).not.toContain(input.reason);
  },
);
it("공석, 동일인, 마감과 검토 이후 정책 변경을 재검증한다", async () => {
  const { ctx, draft } = await prepare();
  const review = await reviewEducation(ctx, draft.id);
  const input = {
    requestId: randomUUID(),
    rowVersion: 1,
    reviewToken: review.reviewToken,
  };
  const self = await prepare(managerId);
  await expect(reviewEducation(self.ctx, self.draft.id)).rejects.toMatchObject({
    status: 422,
  });
  try {
    await db
      .update(educationCourses)
      .set({ acceptingRequests: false })
      .where(eq(educationCourses.id, courseId));
    await expect(submitEducation(ctx, draft.id, input)).rejects.toMatchObject({
      status: 422,
    });
    await db
      .update(educationCourses)
      .set({ acceptingRequests: true })
      .where(eq(educationCourses.id, courseId));
    await db
      .update(organizations)
      .set({ managerEmployeeId: null })
      .where(eq(organizations.id, org));
    await expect(reviewEducation(ctx, draft.id)).rejects.toMatchObject({
      status: 422,
    });
    await db
      .update(organizations)
      .set({ managerEmployeeId: managerEmployee })
      .where(eq(organizations.id, org));
    await assignFinalReviewer(managerEmployee);
    await expect(reviewEducation(ctx, draft.id)).rejects.toMatchObject({
      status: 422,
    });
    await assignFinalReviewer(reviewerEmployee);
    await expect(submitEducation(ctx, draft.id, input)).rejects.toMatchObject({
      status: 409,
    });
    expect((await getEducationDraft(ctx, draft.id)).rowVersion).toBe(1);
  } finally {
    await db
      .update(educationCourses)
      .set({ acceptingRequests: true })
      .where(eq(educationCourses.id, courseId));
    await db
      .update(organizations)
      .set({ managerEmployeeId: managerEmployee })
      .where(eq(organizations.id, org));
    await assignFinalReviewer(reviewerEmployee);
  }
});
it("지정 변경은 기존 건을 재배정하지 않고 비활성 계정은 결정을 재생할 수 없다", async () => {
  const { ctx, submitted: r } = await ready();
  const first = await resolveActorContext(managerId);
  const input = decide(1);
  try {
    await db
      .update(organizations)
      .set({ managerEmployeeId: reviewerEmployee })
      .where(eq(organizations.id, org));
    await transitionApproval(first, r.id, "decision", input);
    await db
      .update(appUsers)
      .set({ active: 0 })
      .where(eq(appUsers.id, managerId));
    await expect(
      transitionApproval(first, r.id, "decision", input),
    ).rejects.toMatchObject({ status: 403 });
    await transitionApproval(ctx, r.id, "withdraw", {
      requestId: randomUUID(),
      rowVersion: 2,
    });
  } finally {
    await db
      .update(appUsers)
      .set({ active: 1 })
      .where(eq(appUsers.id, managerId));
    await db
      .update(organizations)
      .set({ managerEmployeeId: managerEmployee })
      .where(eq(organizations.id, org));
  }
});
it("다른 업무의 한 단계 결재를 교육 본문 없이 같은 목록과 결정 서비스에서 처리한다", async () => {
  const first = await resolveActorContext(managerId);
  const r = await db.transaction((tx) =>
    createApproval(
      tx,
      {
        kind: "fixture",
        title: "다른 업무",
        ownerId: applicantId,
        employeeId: "00000000-0000-4000-8000-000000000001",
        orgId: org,
        applicant: "신청자",
        organization: "A",
      },
      [
        {
          accountId: managerId,
          employeeId: managerEmployee,
          requiredOrgId: null,
          label: "확인",
          name: "확인자",
        },
      ],
    ),
  );
  approvalIds.push(r.id);
  expect(
    (await listApprovals(first, "pending", 1)).rows.find((x) => x.id === r.id)
      ?.kind,
  ).toBe("fixture");
  expect(
    await transitionApproval(first, r.id, "decision", decide(1)),
  ).toMatchObject({ status: "APPROVED", rowVersion: 2 });
});

it("다음 단계 기록 실패 시 이전 단계, 문서 버전, 멱등 결과와 성공 감사를 롤백한다", async () => {
  const { ctx, submitted: r } = await ready();
  const manager = await resolveActorContext(managerId);
  const input = decide(1);
  if (new URL(process.env.DATABASE_URL!).pathname !== "/ax_integration")
    throw new Error("격리 통합 DB가 필요합니다.");
  // 이 테스트의 새 문서만 대상으로 다음 단계 쓰기를 실패시킨다.
  const constraint = "test_step_" + r.id.replaceAll("-", "");
  const rule = sql.raw(
    `ALTER TABLE approval_steps ADD CONSTRAINT "${constraint}" CHECK (request_id <> '${r.id}'::uuid OR ordinal <> 2 OR status <> 'PENDING') NOT VALID`,
  );
  await db.execute(rule);
  try {
    await expect(
      transitionApproval(manager, r.id, "decision", input),
    ).rejects.toThrow();
  } finally {
    await db.execute(
      sql.raw(`ALTER TABLE approval_steps DROP CONSTRAINT "${constraint}"`),
    );
  }
  const detail = await approvalDetail(ctx, r.id);
  expect(detail.rowVersion).toBe(1);
  expect(detail.steps.map((s) => s.status)).toEqual(["PENDING", "WAITING"]);
  expect(
    await db
      .select()
      .from(commandResults)
      .where(eq(commandResults.idempotencyKey, input.requestId)),
  ).toHaveLength(0);
  const successAudits = await db
    .select({ id: auditEvents.id })
    .from(auditEvents)
    .where(
      sql`${auditEvents.action}='approval.decision' and ${auditEvents.outcome}='SUCCESS' and ${auditEvents.subjectIds} @> ${JSON.stringify([r.id])}::jsonb`,
    );
  expect(successAudits).toHaveLength(0);
  expect(
    await transitionApproval(manager, r.id, "decision", input),
  ).toMatchObject({ rowVersion: 2, status: "PENDING" });
});

it("저장과 상신이 경합해도 검토한 내용만 접수하거나 최신 초안을 보존한다", async () => {
  const { ctx, draft } = await prepare();
  const review = await reviewEducation(ctx, draft.id);
  const [submit, edit] = await Promise.allSettled([
    submitEducation(ctx, draft.id, {
      requestId: randomUUID(),
      rowVersion: draft.rowVersion,
      reviewToken: review.reviewToken,
    }),
    saveEducationDraft(ctx, {
      ...draft,
      requestId: randomUUID(),
      courseId,
      reason: "나중에 바꾼 내용",
    }),
  ]);
  expect([submit, edit].filter((r) => r.status === "fulfilled")).toHaveLength(
    1,
  );
  if (submit.status === "fulfilled") {
    approvalIds.push(submit.value.id);
    expect((await approvalDetail(ctx, submit.value.id)).education.reason).toBe(
      reason,
    );
  } else {
    expect(submit.reason).toMatchObject({ status: 409 });
    expect((await getEducationDraft(ctx, draft.id)).reason).toBe(
      "나중에 바꾼 내용",
    );
  }
});
it("같은 단계에서 승인과 반려가 동시에 도착해도 결정 한 건만 남는다", async () => {
  const { ctx, submitted: r } = await ready();
  const first = await resolveActorContext(managerId);
  const results = await Promise.allSettled([
    transitionApproval(first, r.id, "decision", decide(1)),
    transitionApproval(first, r.id, "decision", {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "REJECTED",
      reason: "일정 중복",
    }),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  const detail = await approvalDetail(ctx, r.id);
  expect(detail.rowVersion).toBe(2);
  expect(detail.steps.filter((s) => s.actedAt)).toHaveLength(1);
});

async function assignFinalReviewer(employeeId: string) {
  const ctx = await resolveActorContext(applicantId);
  const p = (await getPolicies(ctx)).policies.find(
    (p) => p.kind === "education",
  )!;
  return publishPolicy(ctx, {
    kind: p.kind,
    revision: p.revision,
    requestId: randomUUID(),
    steps: [
      {
        label: "조직 책임자",
        source: "ORG_MANAGER_OF_APPLICANT",
        employeeId: null,
      },
      { label: "교육 담당자", source: "NAMED_EMPLOYEE", employeeId },
    ],
  });
}
