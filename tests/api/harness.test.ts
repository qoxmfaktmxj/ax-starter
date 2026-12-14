import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { api, db, expectUpstream } from "./harness";

const orgId = "11111111-1111-4111-8111-111111111111";
const username = `api-harness-${randomUUID().slice(0, 8)}`;

afterAll(() => api.cleanup());

it("createUser는 연결한 계정으로 로그인하고 /api/me가 응답한다", async () => {
  const client = await api.createUser({
    username,
    role: "ORG_MANAGER",
    orgId,
    dataScope: "ORG",
  });
  const res = await client.request("GET", "/api/me");
  expect(res.status).toBe(200);
  expectUpstream(res, "/api/me");
  const { rows } = await db.query(
    `select id from app_users where issuer = 'local-password' and subject = $1`,
    [username],
  );
  expect((res.body as { actorId: string }).actorId).toBe(rows[0].id);
});

it("via(next)는 Caddy 없이 같은 세션 쿠키로 응답한다", async () => {
  const client = await api.as("hr-admin");
  const res = await api.via("next", client).request("GET", "/api/me");
  expect(res.status).toBe(200);
  expect(res.direct).toBe(true);
  expect(res.headers["x-ax-upstream"]).toBeUndefined();
  expect((res.body as { permissions: string[] }).permissions).toContain(
    "emp.read",
  );
});

it("cleanup은 createUser가 만든 계정을 지운다", async () => {
  await api.cleanup();
  for (const table of [`"user"`, "app_users"]) {
    const column = table === "app_users" ? "subject" : "username";
    const { rowCount } = await db.query(
      `select 1 from ${table} where ${column} = $1`,
      [username],
    );
    expect(rowCount, table).toBe(0);
  }
});
