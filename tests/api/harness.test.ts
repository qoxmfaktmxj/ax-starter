import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, expect, it } from "vitest";
import {
  api,
  Client,
  db,
  expectUpstream,
  lastRecordedSignIn,
  signIn,
} from "./harness";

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

it("via(rust)는 Caddy 없이 같은 세션 쿠키로 응답한다", async () => {
  const client = await api.as("hr-admin");
  const res = await api.via("rust", client).request("GET", "/api/me");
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

// 처음 limited번은 429(x-retry-after: 0), 그 뒤는 200을 주는 sign-in 대역 서버.
async function stub(limited: number) {
  let hits = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits++;
      if (hits <= limited) {
        res.writeHead(429, { "x-retry-after": "0" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    client: new Client(`http://127.0.0.1:${port}`),
    hits: () => hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

it("sign-in이 429면 x-retry-after + 1초 뒤 두 번까지 다시 보내고 시도 시각을 남긴다", async () => {
  const server = await stub(2);
  try {
    const before = Date.now();
    const started = performance.now();
    await expect(signIn(server.client, "stub")).resolves.toBe(server.client);
    expect(server.hits()).toBe(3);
    expect(performance.now() - started).toBeGreaterThanOrEqual(1900);
    expect(lastRecordedSignIn()).toBeGreaterThanOrEqual(before);
  } finally {
    await server.close();
  }
});

it("세 번 모두 429면 상태를 담아 실패한다", async () => {
  const server = await stub(3);
  try {
    await expect(signIn(server.client, "stub")).rejects.toThrow(
      "sign-in stub failed: 429",
    );
    expect(server.hits()).toBe(3);
  } finally {
    await server.close();
  }
});
