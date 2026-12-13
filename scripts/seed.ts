import { seedBusinessFixtures } from "./business-fixtures";
import { isFixtureProfile } from "../packages/server/runtime";
import { eq } from "drizzle-orm";
import { exampleEducationCourses } from "../packages/contracts/education-requests";
import { hashPassword } from "better-auth/crypto";
import { account, user } from "../packages/server/auth/auth-schema";
import { PASSWORD_ISSUER } from "../packages/server/auth/context";
import { db, pool } from "../packages/server/db";
import { payrollProfiles } from "../packages/server/payroll-profiles/tables";
import {
  appUsers,
  educationCourses,
  policyHeads,
  policySteps,
  policyVersions,
  purchaseItems,
  suppliers,
  employees,
  organizations,
} from "../packages/server/db/schema";

const orgA = "11111111-1111-4111-8111-111111111111";
const orgB = "22222222-2222-4222-8222-222222222222";
const issuer =
  process.env.OIDC_ISSUER ?? "http://host.docker.internal:8090/default";

if (!isFixtureProfile())
  throw new Error("가상 계정 시드는 local/test 프로필에서만 실행합니다.");
const fixturePassword = process.env.LOCAL_FIXTURE_PASSWORD;
if (!fixturePassword || fixturePassword.length < 8)
  throw new Error("LOCAL_FIXTURE_PASSWORD must have at least 8 characters");

// 비밀번호 로그인용 계정. SSO 계정과 별도의 업무 계정으로 감사에 기록된다.
const buyingUsers = [
  {
    username: "purchase-user",
    appUserId: "55555555-5555-4555-8555-555555555555",
    roleCode: "PURCHASE_REQUESTER",
    dataScope: "SELF",
    active: 1,
  },
  {
    username: "purchase-manager",
    appUserId: "66666666-6666-4666-8666-666666666666",
    roleCode: "PURCHASE_MANAGER",
    dataScope: "SELF",
    active: 1,
  },
  {
    username: "purchase-buyer",
    appUserId: "77777777-7777-4777-8777-777777777777",
    roleCode: "PURCHASER",
    dataScope: "ORG",
    active: 1,
  },
];
const passwordUsers = [
  ...buyingUsers,
  {
    username: "education-reviewer",
    appUserId: "33333333-3333-4333-8333-333333333333",
    roleCode: "EDUCATION_REVIEWER",
    dataScope: "SELF",
    active: 1,
  },
  {
    username: "hr-admin",
    appUserId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    roleCode: "HR_ADMIN",
    dataScope: "ALL",
    active: 1,
  },
  {
    username: "org-manager",
    appUserId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    roleCode: "ORG_MANAGER",
    dataScope: "ORG",
    active: 1,
  },
  {
    username: "inactive-user",
    appUserId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    roleCode: "ORG_MANAGER",
    dataScope: "ORG",
    active: 0,
  },
];

const fixtureEmployees: Record<string, string> = {
  "purchase-user": "00000000-0000-4000-8000-000000000007",
  "purchase-manager": "00000000-0000-4000-8000-000000000006",
  "purchase-buyer": "00000000-0000-4000-8000-000000000008",
  "education-reviewer": "00000000-0000-4000-8000-000000000005",
  "hr-admin": "00000000-0000-4000-8000-000000000001",
  "org-manager": "00000000-0000-4000-8000-000000000002",
};
try {
  const passwordHash = await hashPassword(fixturePassword);
  await db.transaction(async (tx) => {
    await tx
      .insert(educationCourses)
      .values(exampleEducationCourses)
      .onConflictDoNothing();
    const insertedOrganizations = await tx
      .insert(organizations)
      .values([
        { id: orgA, code: "A", name: "가상조직A" },
        { id: orgB, code: "B", name: "가상조직B 매우 긴 조직명 검증 부서" },
      ])
      .onConflictDoNothing()
      .returning({ id: organizations.id });

    const rows = Array.from({ length: 24 }, (_, index) => {
      const number = index + 1;
      return {
        id: `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
        employeeNo: `E${String(number).padStart(3, "0")}`,
        name:
          number === 2 || number === 14
            ? "김가람"
            : `가상사원${String(number).padStart(2, "0")}`,
        orgId: number <= 12 ? orgA : orgB,
        position: number % 3 === 0 ? "선임" : "사원",
        hireDate:
          number === 1
            ? "2024-01-31"
            : `2024-${String((number % 12) + 1).padStart(2, "0")}-15`,
        status: number % 9 === 0 ? "LEAVE" : "ACTIVE",
        email: number === 4 ? "" : `employee${number}@example.invalid`,
        monthlySalary:
          number === 1
            ? "9999999999999999.99"
            : `${3000000 + number * 10000}.00`,
      };
    });
    const addedEmployees = await tx
      .insert(employees)
      .values(rows)
      .onConflictDoNothing()
      .returning({ id: employees.id });
    const newEmployeeIds = new Set(addedEmployees.map(({ id }) => id));
    if (process.env.APP_PROFILE === "test") {
      await tx
        .insert(payrollProfiles)
        .values(
          rows.map((sample) => ({
            employeeId: sample.id,
            orgId: sample.orgId,
            effectiveFrom: sample.hireDate,
            monthlySalary: sample.monthlySalary,
            evidenceRef: "가상 사원 시드",
            reason: "격리 검사에 알려진 가상 급여 기준",
            source: "BASELINE" as const,
          })),
        )
        .onConflictDoNothing();
    } else if (newEmployeeIds.size) {
      const today = new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Asia/Seoul",
      }).format(new Date());
      await tx
        .insert(payrollProfiles)
        .values(
          rows
            .filter(({ id }) => newEmployeeIds.has(id))
            .map((sample) => ({
              employeeId: sample.id,
              orgId: sample.orgId,
              effectiveFrom: sample.hireDate > today ? sample.hireDate : today,
              monthlySalary: sample.monthlySalary,
              evidenceRef: "가상 사원 시드",
              reason: "신규 가상 사원 급여 기준",
              source: "BASELINE" as const,
            })),
        )
        .onConflictDoNothing();
    }
    for (const kind of ["education", "purchase"] as const) {
      const [newHead] = await tx
        .insert(policyHeads)
        .values({ kind })
        .onConflictDoNothing()
        .returning();
      if (!newHead) continue;
      const [v] = await tx
        .insert(policyVersions)
        .values({ kind, version: 1 })
        .returning();
      await tx.insert(policySteps).values([
        {
          versionId: v.id,
          ordinal: 1,
          label: "조직 책임자",
          source: "ORG_MANAGER_OF_APPLICANT",
        },
        {
          versionId: v.id,
          ordinal: 2,
          label: kind === "education" ? "교육 담당자" : "구매 책임자",
          source: "NAMED_EMPLOYEE",
          employeeId:
            fixtureEmployees[
              kind === "education" ? "education-reviewer" : "purchase-manager"
            ],
        },
      ]);
      await tx
        .update(policyHeads)
        .set({ versionId: v.id, revision: 1 })
        .where(eq(policyHeads.kind, kind));
    }
    await tx
      .insert(purchaseItems)
      .values([
        { code: "IT-001", name: "노트북", unit: "대" },
        { code: "IT-002", name: "도킹스테이션", unit: "개" },
      ])
      .onConflictDoNothing();
    await tx
      .insert(suppliers)
      .values([
        { code: "SUP-A", name: "가상 공급사 A" },
        { code: "SUP-B", name: "가상 공급사 B" },
      ])
      .onConflictDoNothing();
    if (insertedOrganizations.some((org) => org.id === orgA)) {
      await tx
        .update(organizations)
        .set({ managerEmployeeId: fixtureEmployees["org-manager"] })
        .where(eq(organizations.id, orgA));
    }

    await tx
      .insert(appUsers)
      .values([
        {
          id: "88888888-8888-4888-8888-888888888888",
          issuer,
          subject: "purchase-user",
          employeeId: fixtureEmployees["purchase-user"],
          orgId: orgA,
          roleCode: "PURCHASE_REQUESTER",
          dataScope: "SELF",
        },
        {
          id: "99999999-9999-4999-8999-999999999999",
          issuer,
          subject: "purchase-manager",
          employeeId: fixtureEmployees["purchase-manager"],
          orgId: orgA,
          roleCode: "PURCHASE_MANAGER",
          dataScope: "SELF",
        },
        {
          id: "12121212-1212-4212-8212-121212121212",
          issuer,
          subject: "purchase-buyer",
          employeeId: fixtureEmployees["purchase-buyer"],
          orgId: orgA,
          roleCode: "PURCHASER",
          dataScope: "ORG",
        },
        {
          id: "44444444-4444-4444-8444-444444444444",
          issuer,
          subject: "education-reviewer",
          employeeId: fixtureEmployees["education-reviewer"],
          orgId: orgA,
          roleCode: "EDUCATION_REVIEWER",
          dataScope: "SELF",
        },
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          issuer,
          subject: "hr-admin",
          employeeId: fixtureEmployees["hr-admin"],
          orgId: orgA,
          roleCode: "HR_ADMIN",
          dataScope: "ALL",
        },
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          issuer,
          subject: "org-manager",
          employeeId: fixtureEmployees["org-manager"],
          orgId: orgA,
          roleCode: "ORG_MANAGER",
          dataScope: "ORG",
        },
        {
          id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          issuer,
          subject: "inactive-user",
          orgId: orgA,
          active: 0,
          roleCode: "ORG_MANAGER",
          dataScope: "ORG",
        },
      ])
      .onConflictDoNothing();

    await tx
      .insert(appUsers)
      .values(
        passwordUsers.map((entry) => ({
          id: entry.appUserId,
          issuer: PASSWORD_ISSUER,
          subject: entry.username,
          employeeId: fixtureEmployees[entry.username] ?? null,
          orgId: orgA,
          active: entry.active,
          roleCode: entry.roleCode,
          dataScope: entry.dataScope,
        })),
      )
      .onConflictDoNothing();

    for (const entry of passwordUsers) {
      const userId = `password-${entry.username}`;
      await tx
        .insert(user)
        .values({
          id: userId,
          name: entry.username,
          email: `${entry.username}@password.example.invalid`,
          emailVerified: false,
          username: entry.username,
          displayUsername: entry.username,
        })
        .onConflictDoNothing();
      // 비밀번호 값이 바뀌어도 다시 seed하면 반영되게 갱신한다.
      await tx
        .insert(account)
        .values({
          id: `${userId}-credential`,
          accountId: userId,
          providerId: "credential",
          userId,
          password: passwordHash,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: account.id,
          set: { password: passwordHash, updatedAt: new Date() },
        });
    }
  });
  await seedBusinessFixtures();
  console.log("Synthetic seed complete");
} finally {
  await pool.end();
}
