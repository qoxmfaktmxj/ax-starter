import { expect, it } from "vitest";
import { api, expectUpstream } from "./harness";

it("health live/ready는 인증 없이 200이다", async () => {
  const anonymous = api.anonymous();
  for (const path of ["/api/health/live", "/api/health/ready"]) {
    const res = await anonymous.request("GET", path);
    expect(res.status, path).toBe(200);
    expectUpstream(res, path);
  }
});

it("hr-admin의 /api/me 권한에 emp.read가 있다", async () => {
  const client = await api.as("hr-admin");
  const res = await client.request("GET", "/api/me");
  expect(res.status).toBe(200);
  expectUpstream(res, "/api/me");
  expect((res.body as { permissions: string[] }).permissions).toContain(
    "emp.read",
  );
});

it("/api/internal/receipt-access는 Caddy에서 404이고 upstream 헤더가 없다", async () => {
  const client = await api.as("hr-admin");
  const res = await client.request("GET", "/api/internal/receipt-access");
  expect(res.status).toBe(404);
  expectUpstream(res, "/api/internal/receipt-access");
  expect(res.headers["x-ax-upstream"]).toBeUndefined();
});
