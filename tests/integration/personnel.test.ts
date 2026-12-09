import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  personnelCommand,
  personnelDetails,
  personnelQuery,
} from "../../packages/contracts/personnel";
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
  changePersonnel,
  getPersonnel,
} from "../../packages/server/personnel/service";
import { personnelRecords } from "../../packages/server/personnel/tables";

const organizationId = randomUUID();
const managerId = randomUUID();
const employeeId = randomUUID();
const otherId = randomUUID();
const selfId = randomUUID();
const otherAccountId = randomUUID();
const code = employeeId.slice(0, 12).toUpperCase();
const actors = [managerId, selfId, otherAccountId];

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .insert(organizations)
      .values({ id: organizationId, code, name: "검증용 조직" });
    await tx.insert(employees).values([
      {
        id: employeeId,
        orgId: organizationId,
        employeeNo: code + "A",
        name: "가상 사원",
        hireDate: "2021-01-01",
      },
      {
        id: otherId,
        orgId: organizationId,
        employeeNo: code + "B",
        name: "가상 사원 둘",
        hireDate: "2021-01-01",
      },
    ]);
    await tx.insert(appUsers).values([
      {
        id: managerId,
        issuer: code,
        subject: "manager",
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
      },
      {
        id: selfId,
        issuer: code,
        subject: "self",
        roleCode: "ORG_MANAGER",
        dataScope: "ORG",
        employeeId,
        orgId: organizationId,
      },
      {
        id: otherAccountId,
        issuer: code,
        subject: "other",
        roleCode: "ORG_MANAGER",
        dataScope: "ORG",
        employeeId: otherId,
        orgId: organizationId,
      },
    ]);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(personnelRecords)
      .where(inArray(personnelRecords.employeeId, [employeeId, otherId]));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
    await tx.delete(employees).where(eq(employees.orgId, organizationId));
    await tx.delete(organizations).where(eq(organizations.id, organizationId));
  });
});

it("본인/관리자와 민감 분류를 분리하고 승인된 구조화 기록만 노출한다", async () => {
  const manager = await resolveActorContext(managerId);
  const self = await resolveActorContext(selfId);
  const other = await resolveActorContext(otherAccountId);
  const browse = (kind: string, employeeId?: string, view = "manage") =>
    personnelQuery.parse({ kind, employeeId, view });
  const command = (action: Record<string, unknown>) =>
    personnelCommand.parse({ requestId: randomUUID(), ...action });
  const create = command({
    action: "create",
    employeeId,
    source: "EMPLOYEE_STATEMENT",
    details: {
      kind: "CAREER",
      employer: "가상 근무처",
      position: "담당",
      from: "2016-01-01",
      to: "2018-03-31",
    },
  });
  await expect(changePersonnel(self, create)).rejects.toMatchObject({
    status: 403,
  });
  const record = await changePersonnel(manager, create);
  await expect(changePersonnel(manager, create)).resolves.toEqual(record);
  const draft = await getPersonnel(manager, browse("CAREER", employeeId));
  expect(draft.records).toEqual([
    expect.objectContaining({ id: record.id, status: "DRAFT" }),
  ]);
  expect(
    (await getPersonnel(self, browse("CAREER", undefined, "self"))).records,
  ).toEqual([]);
  await changePersonnel(
    manager,
    command({
      action: "update",
      recordId: record.id,
      rowVersion: 1,
      source: "HR_RECORD",
      details: {
        kind: "CAREER",
        employer: "검증한 근무처",
        position: "담당",
        from: "2016-01-01",
        to: null,
      },
    }),
  );
  await expect(
    changePersonnel(
      manager,
      command({ action: "approve", recordId: record.id, rowVersion: 1 }),
    ),
  ).rejects.toMatchObject({ status: 409 });
  await changePersonnel(
    manager,
    command({ action: "approve", recordId: record.id, rowVersion: 2 }),
  );
  const approved = await getPersonnel(
    self,
    browse("CAREER", undefined, "self"),
  );
  expect(approved.records).toEqual([
    expect.objectContaining({
      status: "APPROVED",
      source: "HR_RECORD",
      details: expect.objectContaining({ employer: "검증한 근무처" }),
    }),
  ]);
  await expect(
    getPersonnel(other, browse("CAREER", employeeId, "self")),
  ).rejects.toMatchObject({ status: 403 });

  const phone = "01000000000";
  const contact = command({
    action: "create",
    employeeId,
    source: "EMPLOYEE_STATEMENT",
    details: {
      kind: "EMERGENCY_CONTACT",
      relationship: "FAMILY",
      phone: "010-0000-0000",
    },
  });
  const restricted = { ...manager, permissions: new Set(manager.permissions) };
  restricted.permissions.delete("personnel.contact");
  await expect(changePersonnel(restricted, contact)).rejects.toMatchObject({
    status: 403,
  });
  const { id: contactId } = await changePersonnel(manager, contact);
  const approveContact = command({
    action: "approve",
    recordId: contactId,
    rowVersion: 1,
  });
  await expect(
    changePersonnel(restricted, approveContact),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    getPersonnel(restricted, browse("EMERGENCY_CONTACT", employeeId)),
  ).rejects.toMatchObject({ status: 403 });
  await changePersonnel(manager, approveContact);
  expect(
    (await getPersonnel(self, browse("EMERGENCY_CONTACT", undefined, "self")))
      .records[0].details,
  ).toEqual({ kind: "EMERGENCY_CONTACT", relationship: "FAMILY", phone });

  const punishment = command({
    action: "create",
    employeeId,
    source: "HR_RECORD",
    details: { kind: "DISCIPLINE", measure: "WARNING", date: "2022-03-01" },
  });
  const { id: disciplineId } = await changePersonnel(manager, punishment);
  await changePersonnel(
    manager,
    command({ action: "approve", recordId: disciplineId, rowVersion: 1 }),
  );
  await expect(
    getPersonnel(self, browse("DISCIPLINE", undefined, "self")),
  ).rejects.toMatchObject({ status: 403 });
  const restrictedDiscipline = {
    ...manager,
    permissions: new Set(manager.permissions),
  };
  restrictedDiscipline.permissions.delete("personnel.military");
  await expect(
    getPersonnel(restrictedDiscipline, browse("MILITARY", employeeId)),
  ).rejects.toMatchObject({ status: 403 });
  const events = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.actorId, selfId),
        eq(auditEvents.action, "personnel.sensitive_read.emergency_contact"),
      ),
    );
  expect(events).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain(phone);
  expect(
    personnelDetails.safeParse({
      kind: "MILITARY",
      status: "COMPLETED",
      idNumber: "000000-0000000",
    }).success,
  ).toBe(false);

  await db
    .update(employees)
    .set({ status: "LEAVE" })
    .where(eq(employees.id, employeeId));
  await expect(
    getPersonnel(self, browse("CAREER", undefined, "self")),
  ).rejects.toMatchObject({ status: 403 });
});
