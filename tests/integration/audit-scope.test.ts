import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { listAuditEvents } from "../../packages/server/audit/service";
import { db } from "../../packages/server/db";
import { appUsers } from "../../packages/server/db/schema";

const allId = randomUUID();
const orgId = randomUUID();

beforeAll(async () => {
  await db.insert(appUsers).values([
    {
      id: allId,
      issuer: "audit-scope-test",
      subject: allId,
      roleCode: "HR_ADMIN",
      dataScope: "ALL",
    },
    {
      id: orgId,
      issuer: "audit-scope-test",
      subject: orgId,
      roleCode: "HR_ADMIN",
      dataScope: "ORG",
    },
  ]);
});

afterAll(async () => {
  await db.delete(appUsers).where(inArray(appUsers.id, [allId, orgId]));
});

it("감사 기록은 전사 범위 계정만 조회하고 조직 범위 HR 관리자는 403을 받는다", async () => {
  const all = await resolveActorContext(allId);
  await expect(listAuditEvents(all, {})).resolves.toBeInstanceOf(Array);

  const limited = await resolveActorContext(orgId);
  await expect(listAuditEvents(limited, {})).rejects.toMatchObject({
    status: 403,
    code: "FORBIDDEN",
  });
});
