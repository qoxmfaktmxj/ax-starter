import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { shiftDay } from "../../packages/core/day-work";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  leaveAccrualReviews,
  leaveStatutoryAllocations,
  leaveStatutoryEntitlements,
} from "../../packages/server/leave/accrual-tables";
import {
  changeLeavePromotion,
  readLeaveExpiryBasis,
  readLeavePromotion,
} from "../../packages/server/leave/promotion";
import {
  leavePromotionCases,
  leavePromotionNotices,
  leavePromotionPlans,
  leavePromotionReads,
} from "../../packages/server/leave/promotion-tables";
import {
  leavePolicies,
  leaveRequests,
} from "../../packages/server/leave/tables";

const clock = vi.hoisted(() => ({ date: "2027-02-10T09:00:00+09:00" }));
vi.mock("../../packages/server/attendance/service", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../packages/server/attendance/service")
  >()),
  serverTime: async () => new Date(clock.date),
}));
const at = (day: string) => {
  clock.date = day + "T09:00:00+09:00";
};

const orgA = randomUUID();
const orgB = randomUUID();
const hr = randomUUID();
const managerA = randomUUID();
const managerB = randomUUID();
const member = randomUUID();
const outsider = randomUUID();
const accounts = [hr, managerA, managerB, member, outsider];
const policyCode = "PROM-" + randomUUID().slice(0, 8).toUpperCase();
const lots = {
  current: randomUUID(),
  foreign: randomUUID(),
  expired: randomUUID(),
  hrOwn: randomUUID(),
};
const lotIds: string[] = Object.values(lots);
const usedRequest = randomUUID();
let policyId = "";

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [orgA, orgB].map((id) => ({
        id,
        code: id.slice(0, 20),
        name: "촉진 검사 조직",
      })),
    );
    const roles: Record<string, [string, "ALL" | "ORG" | "SELF", string]> = {
      [hr]: ["HR_ADMIN", "ALL", orgA],
      [managerA]: ["ORG_MANAGER", "ORG", orgA],
      [managerB]: ["ORG_MANAGER", "ORG", orgB],
      [member]: ["PURCHASE_REQUESTER", "SELF", orgA],
      [outsider]: ["PURCHASE_REQUESTER", "SELF", orgB],
    };
    for (const [id, [roleCode, dataScope, orgId]] of Object.entries(roles)) {
      await tx.insert(employees).values({
        id,
        orgId,
        employeeNo: id.slice(0, 18),
        name: "촉진 검사 사원",
        hireDate: "2024-08-15",
      });
      await tx.insert(appUsers).values({
        id,
        employeeId: id,
        orgId,
        issuer: "leave-promotion-test",
        subject: id,
        roleCode,
        dataScope,
      });
    }
    const [policy] = await tx
      .insert(leavePolicies)
      .values({
        code: policyCode,
        year: 2026,
        name: "합성 촉진 연차",
        unit: 30,
      })
      .returning();
    policyId = policy.id;
    const lot = (
      id: string,
      employeeId: string,
      orgId: string,
      validFrom: string,
    ) => ({ id, employeeId, orgId, validFrom });
    for (const item of [
      lot(lots.current, member, orgA, "2026-08-15"),
      lot(lots.foreign, outsider, orgB, "2026-08-15"),
      lot(lots.expired, member, orgA, "2025-08-15"),
      lot(lots.hrOwn, hr, orgA, "2026-08-15"),
    ]) {
      const [review] = await tx
        .insert(leaveAccrualReviews)
        .values({
          employeeId: item.employeeId,
          orgId: item.orgId,
          policyId,
          version: "0".repeat(64),
          snapshot: {
            input: {
              schedule: { kind: "FULL_TIME", standardDailyMinutes: 480 },
            },
          } as never,
          reviewedBy: hr,
        })
        .returning({ id: leaveAccrualReviews.id });
      const year = Number(item.validFrom.slice(0, 4));
      await tx.insert(leaveStatutoryEntitlements).values({
        id: item.id,
        employeeId: item.employeeId,
        orgId: item.orgId,
        reviewId: review.id,
        policyCode,
        kind: "ANNUAL",
        periodStart: year - 1 + item.validFrom.slice(4),
        periodEnd: shiftDay(item.validFrom, -1),
        validFrom: item.validFrom,
        validThrough: shiftDay(year + 1 + item.validFrom.slice(4), -1),
        minutes: 7200,
        postedBy: hr,
      });
    }
    await tx.insert(leaveRequests).values({
      id: usedRequest,
      policyId,
      employeeId: member,
      orgId: orgA,
      actorId: member,
      date: "2026-03-02",
      start: "09:00",
      end: "18:00",
      minutes: 480,
      segments: [{ start: 540, end: 1080 }],
      reason: "합성 사용",
      status: "APPROVED",
    });
    await tx.insert(leaveStatutoryAllocations).values({
      entitlementId: lots.expired,
      requestId: usedRequest,
      minutes: 480,
    });
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const noticeIds = (
      await tx
        .select({ id: leavePromotionNotices.id })
        .from(leavePromotionNotices)
        .where(inArray(leavePromotionNotices.entitlementId, lotIds))
    ).map((row) => row.id);
    if (noticeIds.length)
      await tx
        .delete(leavePromotionReads)
        .where(inArray(leavePromotionReads.noticeId, noticeIds));
    await tx
      .delete(leavePromotionPlans)
      .where(inArray(leavePromotionPlans.entitlementId, lotIds));
    await tx
      .delete(leavePromotionNotices)
      .where(inArray(leavePromotionNotices.entitlementId, lotIds));
    await tx
      .delete(leavePromotionCases)
      .where(inArray(leavePromotionCases.entitlementId, lotIds));
    await tx
      .delete(leaveStatutoryAllocations)
      .where(inArray(leaveStatutoryAllocations.entitlementId, lotIds));
    await tx.delete(leaveRequests).where(eq(leaveRequests.id, usedRequest));
    await tx
      .delete(leaveStatutoryEntitlements)
      .where(inArray(leaveStatutoryEntitlements.id, lotIds));
    await tx
      .delete(leaveAccrualReviews)
      .where(inArray(leaveAccrualReviews.employeeId, accounts));
    await tx.delete(leavePolicies).where(eq(leavePolicies.code, policyCode));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, accounts));
    await tx.delete(appUsers).where(inArray(appUsers.id, accounts));
    await tx.delete(employees).where(inArray(employees.id, accounts));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgA, orgB]));
  });
});

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected failure");
    },
    (error: { status: number; code: string }) => ({
      status: error.status,
      code: error.code,
    }),
  );
const days = (from: string, count: number, minutes = 480) =>
  Array.from({ length: count }, (_, index) => ({
    date: shiftDay(from, index),
    minutes,
  }));

it("1차 촉구, 열람, 계획, 2차 지정을 기간과 권한, 요청 ID, 행 버전으로 기록한다", async () => {
  const hrCtx = await resolveActorContext(hr);
  const managerACtx = await resolveActorContext(managerA);
  const managerBCtx = await resolveActorContext(managerB);
  const memberCtx = await resolveActorContext(member);
  const outsiderCtx = await resolveActorContext(outsider);
  const issue = (entitlementId: string, extra: object = {}) => ({
    action: "issueFirst",
    requestId: randomUUID(),
    entitlementId,
    ...extra,
  });

  at("2027-02-10");
  expect(
    await failure(changeLeavePromotion(hrCtx, issue(lots.current))),
  ).toEqual({ status: 422, code: "VALIDATION" });
  expect(
    await failure(changeLeavePromotion(memberCtx, issue(lots.current))),
  ).toMatchObject({ status: 403 });
  expect(
    await failure(changeLeavePromotion(managerBCtx, issue(lots.current))),
  ).toMatchObject({ status: 404 });
  expect(
    await failure(changeLeavePromotion(hrCtx, issue(lots.hrOwn))),
  ).toMatchObject({ status: 403 });

  at("2027-02-20");
  const first = issue(lots.current);
  const issued = await changeLeavePromotion(managerACtx, first);
  expect(await changeLeavePromotion(managerACtx, first)).toEqual(issued);
  expect(
    await failure(
      changeLeavePromotion(managerACtx, { ...first, outsideReason: "변경" }),
    ),
  ).toEqual({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  expect(
    await failure(changeLeavePromotion(hrCtx, issue(lots.current))),
  ).toEqual({ status: 409, code: "LEAVE_PROMOTION_CONFLICT" });

  const own = await readLeavePromotion(
    memberCtx,
    new URLSearchParams({ view: "self" }),
  );
  expect(own.lots.map((item) => item.entitlementId).sort()).toEqual(
    [lots.current, lots.expired].sort(),
  );
  const mine = own.lots.find((item) => item.entitlementId === lots.current)!;
  expect(mine).toMatchObject({
    rowVersion: 1,
    remainingMinutes: 7200,
    status: "IN_PROGRESS",
    nextAction: "AWAIT_PLAN",
    dueOn: "2027-03-02",
    schedule: {
      firstStart: "2027-02-15",
      firstEnd: "2027-02-24",
      secondDeadline: "2027-06-14",
    },
  });
  expect(mine.notices).toEqual([
    expect.objectContaining({
      id: issued.id,
      step: "FIRST",
      issuedOn: "2027-02-20",
      planDueOn: "2027-03-02",
      remainingMinutes: 7200,
      inWindow: true,
      readAt: null,
    }),
  ]);
  expect(
    (
      await readLeavePromotion(
        outsiderCtx,
        new URLSearchParams({ view: "self" }),
      )
    ).lots.map((item) => item.entitlementId),
  ).toEqual([lots.foreign]);
  expect(
    await failure(
      readLeavePromotion(memberCtx, new URLSearchParams({ view: "manage" })),
    ),
  ).toMatchObject({ status: 403 });
  expect(
    await failure(
      changeLeavePromotion(outsiderCtx, {
        action: "acknowledge",
        requestId: randomUUID(),
        noticeId: issued.id,
      }),
    ),
  ).toMatchObject({ status: 404 });
  const read = await changeLeavePromotion(memberCtx, {
    action: "acknowledge",
    requestId: randomUUID(),
    noticeId: issued.id,
  });
  const again = await changeLeavePromotion(memberCtx, {
    action: "acknowledge",
    requestId: randomUUID(),
    noticeId: issued.id,
  });
  expect(again.readAt).toBe(read.readAt);

  const hrDue = await readLeavePromotion(
    hrCtx,
    new URLSearchParams({ view: "manage" }),
  );
  const due = hrDue.lots.filter((item) => lotIds.includes(item.entitlementId));
  expect(
    due.map((item) => [item.entitlementId, item.nextAction]).sort(),
  ).toEqual(
    [
      [lots.current, "AWAIT_PLAN"],
      [lots.foreign, "FIRST_DUE"],
    ].sort(),
  );
  expect(
    (
      await readLeavePromotion(
        managerACtx,
        new URLSearchParams({ view: "manage" }),
      )
    ).lots
      .filter((item) => lotIds.includes(item.entitlementId))
      .map((item) => item.entitlementId)
      .sort(),
  ).toEqual([lots.current, lots.hrOwn].sort());

  const plan = {
    action: "submitPlan",
    requestId: randomUUID(),
    entitlementId: lots.current,
    entries: days("2027-03-15", 2),
  };
  expect(
    await failure(changeLeavePromotion(memberCtx, { ...plan, rowVersion: 2 })),
  ).toEqual({ status: 409, code: "VERSION_CONFLICT" });
  expect(
    await failure(
      changeLeavePromotion(hrCtx, {
        ...plan,
        requestId: randomUUID(),
        rowVersion: 1,
      }),
    ),
  ).toMatchObject({ status: 404 });
  expect(
    await failure(
      changeLeavePromotion(memberCtx, {
        ...plan,
        requestId: randomUUID(),
        rowVersion: 1,
        entries: [{ date: "2027-08-15", minutes: 480 }],
      }),
    ),
  ).toEqual({ status: 422, code: "VALIDATION" });
  expect(
    await changeLeavePromotion(memberCtx, {
      ...plan,
      requestId: randomUUID(),
      rowVersion: 1,
    }),
  ).toEqual({ id: lots.current, rowVersion: 2 });

  at("2027-03-05");
  const second = {
    action: "issueSecond",
    requestId: randomUUID(),
    entitlementId: lots.current,
    rowVersion: 2,
    designations: days("2027-04-01", 1),
  };
  expect(
    await failure(changeLeavePromotion(hrCtx, { ...second, rowVersion: 1 })),
  ).toEqual({ status: 409, code: "VERSION_CONFLICT" });
  expect(
    await failure(
      changeLeavePromotion(hrCtx, { ...second, requestId: randomUUID() }),
    ),
  ).toEqual({ status: 422, code: "VALIDATION" });
  expect(
    await changeLeavePromotion(hrCtx, {
      ...second,
      requestId: randomUUID(),
      designations: days("2027-04-01", 13),
    }),
  ).toEqual({ id: lots.current, rowVersion: 3 });
  expect(
    await failure(
      changeLeavePromotion(memberCtx, {
        ...plan,
        requestId: randomUUID(),
        rowVersion: 3,
      }),
    ),
  ).toEqual({ status: 409, code: "LEAVE_PROMOTION_CONFLICT" });

  const done = (
    await readLeavePromotion(
      hrCtx,
      new URLSearchParams({ view: "manage", stage: "all" }),
    )
  ).lots.find((item) => item.entitlementId === lots.current)!;
  expect(done).toMatchObject({ status: "MET", nextAction: "COMPLETE" });
  expect(done.plan).toMatchObject({
    minutes: 960,
    remainingMinutes: 7200,
    submittedOn: "2027-02-20",
    onTime: true,
  });
  expect(done.notices[1]).toMatchObject({
    step: "SECOND",
    windowStart: "2027-02-20",
    windowEnd: "2027-06-14",
    requiredMinutes: 6240,
    inWindow: true,
  });
  expect(done.notices[0].readAt).toBe(read.readAt);

  at("2027-03-01");
  expect(
    await failure(changeLeavePromotion(hrCtx, issue(lots.foreign))),
  ).toEqual({ status: 422, code: "VALIDATION" });
  await changeLeavePromotion(
    hrCtx,
    issue(lots.foreign, { outsideReason: "합성 지연 발송" }),
  );
  const late = (
    await readLeavePromotion(outsiderCtx, new URLSearchParams({ view: "self" }))
  ).lots[0];
  expect(late.status).toBe("NOT_MET");
  expect(late.notices[0]).toMatchObject({
    inWindow: false,
    outsideReason: "합성 지연 발송",
  });

  const audits = await db
    .select({ action: auditEvents.action, outcome: auditEvents.outcome })
    .from(auditEvents)
    .where(
      and(
        inArray(auditEvents.actorId, [hr, managerA, member]),
        inArray(auditEvents.action, [
          "leave.promotion.issueFirst",
          "leave.promotion.submitPlan",
          "leave.promotion.issueSecond",
          "leave.promotion.acknowledge",
        ]),
      ),
    );
  expect(audits).toEqual(
    expect.arrayContaining([
      { action: "leave.promotion.issueFirst", outcome: "SUCCESS" },
      { action: "leave.promotion.issueFirst", outcome: "DENIED" },
      { action: "leave.promotion.submitPlan", outcome: "SUCCESS" },
      { action: "leave.promotion.issueSecond", outcome: "SUCCESS" },
      { action: "leave.promotion.acknowledge", outcome: "SUCCESS" },
    ]),
  );
});

it("만료 권리의 미사용 분과 보상 필요 여부를 산정 근거로 제공한다", async () => {
  at("2027-08-20");
  const hrCtx = await resolveActorContext(hr);
  const managerACtx = await resolveActorContext(managerA);
  const memberCtx = await resolveActorContext(member);
  const range = { from: "2026-01-01", to: "2027-12-31" };
  const basis = await readLeaveExpiryBasis(
    hrCtx,
    new URLSearchParams({ view: "manage", ...range }),
  );
  const pick = (id: string) =>
    basis.items.find((item) => item.entitlementId === id)!;
  expect(pick(lots.current)).toMatchObject({
    validThrough: "2027-08-14",
    unusedMinutes: 7200,
    dailyMinutes: 480,
    dailyMinutesSource: "ACCRUAL_REVIEW",
    unusedDays: 15,
    payoutRequired: false,
    promotion: {
      status: "MET",
      firstIssuedOn: "2027-02-20",
      firstInWindow: true,
      planOnTime: true,
      secondIssuedOn: "2027-03-05",
      secondInWindow: true,
    },
  });
  expect(pick(lots.expired)).toMatchObject({
    validThrough: "2026-08-14",
    usedMinutes: 480,
    unusedMinutes: 6720,
    unusedDays: 14,
    payoutRequired: true,
    promotion: { status: "NOT_MET", firstIssuedOn: null },
  });
  expect(pick(lots.foreign)).toMatchObject({
    payoutRequired: true,
    promotion: { status: "NOT_MET", firstInWindow: false },
  });
  const scoped = await readLeaveExpiryBasis(
    managerACtx,
    new URLSearchParams({ view: "manage", ...range }),
  );
  expect(scoped.items.some((item) => item.entitlementId === lots.foreign)).toBe(
    false,
  );
  const own = await readLeaveExpiryBasis(
    memberCtx,
    new URLSearchParams({ view: "self", ...range }),
  );
  expect(own.items.map((item) => item.entitlementId).sort()).toEqual(
    [lots.current, lots.expired].sort(),
  );
  expect(
    await failure(
      readLeaveExpiryBasis(
        memberCtx,
        new URLSearchParams({ view: "manage", ...range }),
      ),
    ),
  ).toMatchObject({ status: 403 });
  expect(
    await failure(
      changeLeavePromotion(hrCtx, {
        action: "issueFirst",
        requestId: randomUUID(),
        entitlementId: lots.hrOwn,
        outsideReason: "만료 후",
      }),
    ),
  ).toMatchObject({ status: 403 });
});
