import { hashPassword } from "better-auth/crypto";
import { db } from "../packages/server/db";
import { isFixtureProfile } from "../packages/server/runtime";
import {
  appUsers,
  financeAccounts,
  organizations,
} from "../packages/server/db/schema";
import { user, account } from "../packages/server/auth/auth-schema";
import { PASSWORD_ISSUER } from "../packages/server/auth/context";
import { eq } from "drizzle-orm";

const accounts = [
  {
    username: "finance-manager",
    appUserId: "b39fe2e5-d523-4a11-95e0-d748e089de01",
    roleCode: "FINANCE_MANAGER",
    dataScope: "ALL",
    active: 1,
  },
  {
    username: "production-manager",
    appUserId: "b39fe2e5-d523-4a11-95e0-d748e089de02",
    roleCode: "PRODUCTION_MANAGER",
    dataScope: "ORG",
    active: 1,
  },
  {
    username: "sales-manager",
    appUserId: "b39fe2e5-d523-4a11-95e0-d748e089de03",
    roleCode: "SALES_MANAGER",
    dataScope: "ORG",
    active: 1,
  },

  {
    username: "finance-closer",
    appUserId: "b39fe2e5-d523-4a11-95e0-d748e089de04",
    roleCode: "FINANCE_MANAGER",
    dataScope: "ALL",
    active: 1,
  },
];
export async function seedBusinessFixtures() {
  if (!isFixtureProfile()) throw Error("local/test 전용 시드입니다.");
  const password = process.env.LOCAL_FIXTURE_PASSWORD;
  if (!password || password.length < 8)
    throw Error("LOCAL_FIXTURE_PASSWORD is required");
  const passwordHash = await hashPassword(password);
  return db.transaction(async (tx) => {
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, "11111111-1111-4111-8111-111111111111"));
    if (!org) throw Error("기본 가상 조직 시드를 먼저 적용하세요.");
    await tx
      .insert(financeAccounts)
      .values([
        { code: "1010", name: "보통예금", type: "ASSET", isBank: true },
        { code: "1100", name: "매출채권", type: "ASSET" },
        { code: "1500", name: "기계장치", type: "ASSET" },
        { code: "1510", name: "감가상각누계액", type: "ASSET" },
        { code: "2100", name: "매입채무", type: "LIABILITY" },
        { code: "2200", name: "미지급급여", type: "LIABILITY" },
        { code: "2300", name: "예수금", type: "LIABILITY" },
        { code: "2310", name: "지방소득세 예수금", type: "LIABILITY" },
        { code: "2210", name: "미지급퇴직금", type: "LIABILITY" },
        { code: "2220", name: "퇴직연금 이전 미지급금", type: "LIABILITY" },
        { code: "5110", name: "퇴직급여", type: "EXPENSE" },
        { code: "4100", name: "매출", type: "INCOME" },
        { code: "5100", name: "급여", type: "EXPENSE" },
        { code: "5200", name: "감가상각비", type: "EXPENSE" },
        { code: "5300", name: "소모품비", type: "EXPENSE" },
      ])
      .onConflictDoNothing();
    for (const row of accounts) {
      const userId = "password-" + row.username;
      await tx
        .insert(user)
        .values({
          id: userId,
          name: row.username,
          email: row.username + "@password.example.invalid",
          emailVerified: false,
          username: row.username,
          displayUsername: row.username,
        })
        .onConflictDoNothing();
      const [owner] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.username, row.username));
      if (owner?.id !== userId)
        throw Error("가상 계정 이름이 기존 계정과 겹칩니다.");
      await tx
        .insert(account)
        .values({
          id: userId + "-credential",
          accountId: userId,
          providerId: "credential",
          userId,
          password: passwordHash,
          updatedAt: new Date(),
        })
        .onConflictDoNothing();
      await tx
        .insert(appUsers)
        .values({
          id: row.appUserId,
          issuer: PASSWORD_ISSUER,
          subject: row.username,
          orgId: org.id,
          roleCode: row.roleCode,
          dataScope: row.dataScope,
          active: row.active,
        })
        .onConflictDoNothing();
    }
  });
}
