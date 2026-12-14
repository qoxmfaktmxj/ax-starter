import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveRequestContext } from "../../packages/server/auth/context";
import { pool } from "../../packages/server/db";

// crates/auth/tests/context.rs와 같은 시험 데이터와 기대값을 쓴다.
const fixtures = new URL("../../crates/auth/tests/fixtures/", import.meta.url);
const issuer =
  process.env.OIDC_ISSUER ?? "http://host.docker.internal:8090/default";
const scenario = readFileSync(
  new URL("context-scenario.sql", fixtures),
  "utf8",
).replaceAll("{{OIDC_ISSUER}}", issuer);
const cases: Array<{
  name: string;
  token: string;
  actorId?: string;
  status?: number;
  code?: string;
  message?: string;
}> = JSON.parse(readFileSync(new URL("context-cases.json", fixtures), "utf8"));

beforeAll(async () => {
  await pool.query(scenario);
});

afterAll(async () => {
  await pool.query(
    `DELETE FROM app_users WHERE subject LIKE 'ctx-%';
     DELETE FROM "user" WHERE id LIKE 'ctx-%';`,
  );
});

describe("요청 컨텍스트의 업무 계정 선택", () => {
  for (const testCase of cases) {
    it(testCase.name, async () => {
      const headers = new Headers({
        authorization: `Bearer ${testCase.token}`,
      });
      if (testCase.actorId) {
        const ctx = await resolveRequestContext(headers);
        expect(ctx.principal).toMatchObject({ actorId: testCase.actorId });
      } else {
        await expect(resolveRequestContext(headers)).rejects.toMatchObject({
          status: testCase.status,
          code: testCase.code,
          message: testCase.message,
        });
      }
    });
  }
});
