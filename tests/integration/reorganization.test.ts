import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import type { ReorganizationChange } from "../../packages/contracts/reorganization";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  auditEvents,
  employees,
  hrAppointments,
  hrBasis,
  organizations,
} from "../../packages/server/db/schema";
import {
  applyDueReorganizations,
  changeReorganization,
  readOrgChart,
  readReorganizations,
} from "../../packages/server/org-master/reorganization";
import {
  reorganizationChanges,
  reorganizations,
} from "../../packages/server/org-master/reorganization-tables";
import { saveDepartment } from "../../packages/server/org-master/service";

const suffix = randomUUID().slice(0, 6).toUpperCase();
const [root, alpha, beta, child, created] = Array.from({ length: 5 }, () =>
  randomUUID(),
);
const people = Array.from({ length: 3 }, () => randomUUID());
const reasonId = randomUUID();
const planIds: string[] = [];

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(hrAppointments)
      .where(inArray(hrAppointments.employeeId, people));
    if (planIds.length) {
      await tx
        .delete(reorganizationChanges)
        .where(inArray(reorganizationChanges.planId, planIds));
      await tx
        .delete(reorganizations)
        .where(inArray(reorganizations.id, planIds));
    }
    await tx.delete(employees).where(inArray(employees.id, people));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [root, alpha, beta, child, created]));
    await tx.delete(hrBasis).where(eq(hrBasis.id, reasonId));
  });
});

async function today() {
  const result = await db.execute<{ day: string }>(
    sql`select (clock_timestamp() at time zone 'Asia/Seoul')::date::text as day`,
  );
  return result.rows[0].day;
}
const previousDay = (day: string) =>
  new Date(Date.parse(day + "T00:00:00Z") - 86400000)
    .toISOString()
    .slice(0, 10);

it("조직개편안을 검토, 예약, 취소, 적용하고 기준일별 조직도를 계산한다", async () => {
  const hr = await resolveActorContext("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  const manager = await resolveActorContext(
    "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  );
  await db.insert(organizations).values([
    { id: root, code: "R" + suffix, name: "가상 본부" },
    { id: alpha, code: "A" + suffix, name: "가상 알파팀", parentId: root },
    { id: beta, code: "B" + suffix, name: "가상 베타팀", parentId: root },
    { id: child, code: "C" + suffix, name: "가상 하위팀", parentId: alpha },
  ]);
  await db.insert(employees).values(
    people.map((id, index) => ({
      id,
      employeeNo: "RG" + suffix + index,
      name: "개편 가상사원" + index,
      orgId: index === 2 ? child : alpha,
      hireDate: "2020-01-01",
    })),
  );
  await db.insert(hrBasis).values({
    id: reasonId,
    kind: "REASON",
    code: "RG" + suffix,
    name: "조직개편",
  });

  const changes: ReorganizationChange[] = [
    {
      kind: "CREATE",
      orgId: created,
      code: "N" + suffix,
      name: "가상 신설팀",
      parentId: beta,
    },
    { kind: "RENAME", orgId: beta, name: "가상 베타본부" },
    { kind: "MOVE", orgId: child, parentId: created },
    { kind: "ASSIGN", employeeId: people[0], orgId: created },
    { kind: "ASSIGN", employeeId: people[1], orgId: beta },
    { kind: "CLOSE", orgId: alpha },
  ];
  const draft = {
    action: "save",
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    title: "가상 조직개편",
    effectiveOn: "2099-01-01",
    reasonId,
    changes,
  };
  await expect(changeReorganization(manager, draft)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    readOrgChart(manager, new URLSearchParams()),
  ).rejects.toMatchObject({ status: 403 });

  const saved = await changeReorganization(hr, draft);
  planIds.push(saved.id);
  expect(await changeReorganization(hr, draft)).toEqual(saved);
  await expect(
    changeReorganization(hr, { ...draft, title: "다른 내용" }),
  ).rejects.toMatchObject({ status: 409 });

  const detail = (id: string) =>
    readReorganizations(hr, new URLSearchParams({ id })).then(
      (data) => data.selected!,
    );
  const review = await detail(saved.id);
  expect(review).toMatchObject({ status: "DRAFT", issues: [] });
  expect(review.diff.map((row) => [row.kind, row.before, row.after])).toEqual([
    ["CREATE", "없음", "가상 베타본부"],
    ["RENAME", "가상 베타팀", "가상 베타본부"],
    ["MOVE", "가상 알파팀", "가상 신설팀"],
    ["ASSIGN", "가상 알파팀", "가상 신설팀"],
    ["ASSIGN", "가상 알파팀", "가상 베타본부"],
    ["CLOSE", "운영", "폐지"],
  ]);
  expect(review.before.some((node) => node.id === alpha)).toBe(true);
  expect(review.after.some((node) => node.id === alpha)).toBe(false);

  // 사원이 남는 폐지는 확정하지 못한다.
  const invalid = await changeReorganization(hr, {
    ...draft,
    requestId: randomUUID(),
    title: "사원이 남는 폐지",
    changes: [{ kind: "CLOSE", orgId: alpha }],
  });
  planIds.push(invalid.id);
  expect((await detail(invalid.id)).issues).toContain(
    "하위 부서가 남아 있는 부서는 폐지할 수 없습니다: 가상 알파팀",
  );
  await expect(
    changeReorganization(hr, {
      action: "confirm",
      requestId: randomUUID(),
      id: invalid.id,
      rowVersion: invalid.rowVersion,
    }),
  ).rejects.toMatchObject({ status: 422 });

  await expect(
    changeReorganization(hr, {
      action: "confirm",
      requestId: randomUUID(),
      id: saved.id,
      rowVersion: saved.rowVersion + 1,
    }),
  ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
  const confirm = {
    action: "confirm",
    requestId: randomUUID(),
    id: saved.id,
    rowVersion: saved.rowVersion,
  };
  const confirmed = await changeReorganization(hr, confirm);
  expect(await changeReorganization(hr, confirm)).toEqual(confirmed);
  await expect(
    changeReorganization(hr, {
      ...draft,
      requestId: randomUUID(),
      id: saved.id,
      rowVersion: confirmed.rowVersion,
    }),
  ).rejects.toMatchObject({ status: 409 });

  const chart = async (asOf: string) => {
    const data = await readOrgChart(hr, new URLSearchParams({ asOf }));
    return new Map(data.departments.map((node) => [node.id, node]));
  };
  const before = await chart("2098-12-31");
  expect(before.get(alpha)).toMatchObject({ directCount: 2, totalCount: 3 });
  expect(before.get(child)?.parentId).toBe(alpha);
  expect(before.has(created)).toBe(false);
  const after = await chart("2099-01-01");
  expect(after.has(alpha)).toBe(false);
  expect(after.get(beta)).toMatchObject({
    name: "가상 베타본부",
    directCount: 1,
    totalCount: 3,
  });
  expect(after.get(created)).toMatchObject({ parentId: beta, directCount: 1 });
  expect(after.get(child)?.parentId).toBe(created);
  expect(after.get(root)?.totalCount).toBe(3);
  const members = await readOrgChart(
    hr,
    new URLSearchParams({ asOf: "2099-01-01", orgId: created }),
  );
  expect(members.members.map((member) => member.id)).toEqual([people[0]]);

  // 같은 부서를 다른 예약에서 바꾸면 겹침으로 거부한다.
  const overlap = await changeReorganization(hr, {
    ...draft,
    requestId: randomUUID(),
    title: "겹치는 개편",
    effectiveOn: "2099-02-01",
    reasonId: null,
    changes: [{ kind: "RENAME", orgId: beta, name: "겹치는 이름" }],
  });
  planIds.push(overlap.id);
  await expect(
    changeReorganization(hr, {
      action: "confirm",
      requestId: randomUUID(),
      id: overlap.id,
      rowVersion: overlap.rowVersion,
    }),
  ).rejects.toMatchObject({ status: 409 });
  // 예약에 포함된 부서는 직접 수정할 수 없다.
  await expect(
    saveDepartment(hr, {
      requestId: randomUUID(),
      id: beta,
      rowVersion: 1,
      code: "B" + suffix,
      name: "직접 수정",
      parentId: root,
    }),
  ).rejects.toMatchObject({ status: 409 });

  const cancel = {
    action: "cancel",
    requestId: randomUUID(),
    id: saved.id,
    rowVersion: confirmed.rowVersion,
  };
  const cancelled = await changeReorganization(hr, cancel);
  expect(await changeReorganization(hr, cancel)).toEqual(cancelled);
  expect((await detail(saved.id)).status).toBe("CANCELLED");
  const restored = await chart("2099-01-01");
  expect(restored.get(alpha)).toMatchObject({ directCount: 2 });
  expect(restored.has(created)).toBe(false);

  // 같은 내용을 다시 예약하고 효력일 도래를 재현해 원장에 적용한다.
  const again = await changeReorganization(hr, {
    ...draft,
    requestId: randomUUID(),
  });
  planIds.push(again.id);
  const reserved = await changeReorganization(hr, {
    action: "confirm",
    requestId: randomUUID(),
    id: again.id,
    rowVersion: again.rowVersion,
  });
  const day = await today();
  await db
    .update(reorganizations)
    .set({ effectiveOn: day })
    .where(eq(reorganizations.id, again.id));
  await expect(
    changeReorganization(hr, {
      action: "cancel",
      requestId: randomUUID(),
      id: again.id,
      rowVersion: reserved.rowVersion,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(await applyDueReorganizations()).toBeGreaterThanOrEqual(1);
  expect((await detail(again.id)).status).toBe("APPLIED");
  const [closed] = await db
    .select({ closedOn: organizations.closedOn })
    .from(organizations)
    .where(eq(organizations.id, alpha));
  expect(closed.closedOn).toBe(day);
  const moved = await db
    .select({ id: employees.id, orgId: employees.orgId })
    .from(employees)
    .where(inArray(employees.id, people));
  expect(new Map(moved.map((row) => [row.id, row.orgId]))).toEqual(
    new Map([
      [people[0], created],
      [people[1], beta],
      [people[2], child],
    ]),
  );
  const appointments = await db
    .select()
    .from(hrAppointments)
    .where(inArray(hrAppointments.employeeId, people));
  expect(appointments).toHaveLength(2);
  expect(appointments[0]).toMatchObject({ effectiveDate: day, reasonId });

  const past = await chart(previousDay(day));
  expect(past.get(alpha)).toMatchObject({ directCount: 2, totalCount: 3 });
  expect(past.get(beta)?.name).toBe("가상 베타팀");
  expect(past.has(created)).toBe(false);
  expect(past.get(child)?.parentId).toBe(alpha);
  const current = await chart(day);
  expect(current.has(alpha)).toBe(false);
  expect(current.get(created)).toMatchObject({ directCount: 1, totalCount: 2 });

  const audits = await db
    .select({ action: auditEvents.action })
    .from(auditEvents)
    .where(
      and(
        sql`${auditEvents.subjectIds} ? ${again.id}`,
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(audits.map((row) => row.action).sort()).toEqual([
    "org.reorganization.apply",
    "org.reorganization.confirm",
    "org.reorganization.save",
  ]);
});
