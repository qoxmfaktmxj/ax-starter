import { randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { policyForRole } from "../../packages/core/authz";
import { api, Client, db, expectUpstream, type ApiResponse } from "./harness";

// 공통 조회(/api/me, /api/runtime-config, /api/health/*, /api/desktop-reviewer).
// 로그인은 언제나 Caddy를 거친다(/api/auth는 이미 rust). AX_RECORD_SIDE=rust면 이 모듈 경로만
// 같은 쿠키로 api:8081에 직접 보낸다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const FILE_ROOT = process.env.FILE_ROOT ?? "/data/files";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const grant = z
  .object({ read: z.boolean(), write: z.boolean(), export: z.boolean() })
  .strict();
const meSchema = z
  .object({
    actorId: z.uuid(),
    permissions: z.array(z.string()),
    fields: z.partialRecord(
      z.enum([
        "salary",
        "bank",
        "rrn",
        "evaluation",
        "contact",
        "family",
        "discipline",
      ]),
      grant,
    ),
    dataScope: z.enum(["ALL", "ORG", "SELF"]),
  })
  .strict();
const reviewerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("sign-in") }).strict(),
  z.object({ status: z.literal("forbidden") }).strict(),
  z.object({ status: z.literal("ready"), account: z.string() }).strict(),
]);

async function call(
  c: Client,
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  const res = await (rust ? api.via("rust", c) : c).request(
    method,
    path,
    undefined,
    headers,
  );
  expectUpstream(res, path);
  return res;
}
const get = (c: Client, path: string, headers?: Record<string, string>) =>
  call(c, "GET", path, headers);

async function submitToIdp(url: string, subject: string) {
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: subject, claims: "" }),
  });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location") ?? "");
  return location.pathname + location.search;
}

// fixture IdP로 SSO 로그인한다. 세션은 desktop_authorized = false인 브라우저 세션이다.
async function oidc(subject: string) {
  const c = api.anonymous();
  const begun = await c.request("POST", "/api/auth/sign-in/social", {
    provider: "local-oidc",
    callbackURL: "/desktop-link",
  });
  expect(begun.status).toBe(200);
  const done = await c.request(
    "GET",
    await submitToIdp((begun.body as { url: string }).url, subject),
  );
  expect(done.status).toBe(302);
  expect(done.headers.location).toBe("/desktop-link");
  return c;
}

function expectPolicy(body: unknown, role: string) {
  const me = meSchema.parse(body);
  const policy = policyForRole(role);
  // 화면(디자인 시스템 "사용할 수 있는 기능")이 이 순서로 나열하므로 TS Set 순서까지 같아야 한다.
  expect(me.permissions).toEqual([...policy.permissions]);
  expect(me.fields).toEqual(policy.fieldGrants);
  return me;
}

function expectProblem(res: ApiResponse, status: number, message: string) {
  expect(res.status).toBe(status);
  const body = problem.parse(res.body);
  expect(body.code).toBe(status === 401 ? "UNAUTHENTICATED" : "FORBIDDEN");
  expect(body.message).toBe(message);
  expect([res.headers["set-cookie"] ?? []].flat()).toEqual([]);
}

let hrAdmin: Client;
let orgManager: Client;
let inactive: Client;
let ssoHrAdmin: Client;
let ssoInactive: Client;
let ssoUnknown: Client;

beforeAll(async () => {
  hrAdmin = await api.as("hr-admin");
  orgManager = await api.as("org-manager");
  inactive = await api.as("inactive-user");
  ssoHrAdmin = await oidc("hr-admin");
  ssoInactive = await oidc("inactive-user");
  ssoUnknown = await oidc(`unknown-me-${randomUUID()}`);
});

afterAll(() => api.cleanup());

describe("/api/me", () => {
  it("세션이 없으면 401이다", async () => {
    const res = await get(api.anonymous(), "/api/me");
    expectProblem(res, 401, "로그인이 필요합니다");
  });

  it("hr-admin은 HR_ADMIN 정책과 ALL 범위를 받는다", async () => {
    const res = await get(hrAdmin, "/api/me");
    expect(res.status).toBe(200);
    expect([res.headers["set-cookie"] ?? []].flat()).toEqual([]);
    const me = expectPolicy(res.body, "HR_ADMIN");
    expect(me.actorId).toBe("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
    expect(me.dataScope).toBe("ALL");
    expect(me.fields.salary).toEqual({ read: true, write: true, export: true });
  });

  it("org-manager는 ORG 범위이고 급여 필드 권한이 없다", async () => {
    const res = await get(orgManager, "/api/me");
    expect(res.status).toBe(200);
    const me = expectPolicy(res.body, "ORG_MANAGER");
    expect(me.actorId).toBe("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
    expect(me.dataScope).toBe("ORG");
    expect(me.fields.salary).toBeUndefined();
  });

  it("SSO 계정은 IdP subject의 업무 계정을 쓴다", async () => {
    const res = await get(ssoHrAdmin, "/api/me");
    expect(res.status).toBe(200);
    const me = expectPolicy(res.body, "HR_ADMIN");
    expect(me.actorId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  });

  it("비활성 업무 계정은 403이다", async () => {
    expectProblem(
      await get(inactive, "/api/me"),
      403,
      "활성화된 업무 계정이 아닙니다",
    );
    expectProblem(
      await get(ssoInactive, "/api/me"),
      403,
      "활성화된 업무 계정이 아닙니다",
    );
  });

  it("업무 계정이 없는 SSO 사용자는 403이다", async () => {
    expectProblem(
      await get(ssoUnknown, "/api/me"),
      403,
      "업무 계정이 없습니다",
    );
  });

  it("ALL, ORG, SELF 밖의 접근 범위는 403이다", async () => {
    // 아이디는 30자 제한이 있고 기록 비교에 쓰이므로 고정 값을 쓰고, 이전 실행의 흔적을 먼저 지운다.
    const username = "api-me-org-tree";
    await db.query(
      `delete from app_users where issuer = 'local-password' and subject = $1`,
      [username],
    );
    await db.query(`delete from "user" where username = $1`, [username]);
    const c = await api.createUser({
      username,
      role: "ORG_MANAGER",
      orgId: ORG_A,
      dataScope: "ORG_TREE",
    });
    expectProblem(
      await get(c, "/api/me"),
      403,
      "지원하지 않는 접근 범위입니다",
    );
  });
});

describe("인증 없는 조회", () => {
  it("runtime-config는 브랜드와 fixture 프로필을 알려 준다", async () => {
    const res = await get(api.anonymous(), "/api/runtime-config");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ brand: "AX Starter", profile: "test" });
  });

  it("health live와 ready는 200이다", async () => {
    const anonymous = api.anonymous();
    const live = await get(anonymous, "/api/health/live");
    expect(live.status).toBe(200);
    expect(live.body).toEqual({ status: "ok" });
    const ready = await get(anonymous, "/api/health/ready");
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: "ready" });
  });

  it("저장소 표식이 없으면 ready는 503이다", async () => {
    const marker = join(FILE_ROOT, ".ax-storage-marker");
    const moved = `${marker}.api-test`;
    await rename(marker, moved);
    try {
      const res = await get(api.anonymous(), "/api/health/ready");
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ status: "unavailable" });
    } finally {
      await rename(moved, marker);
    }
    expect((await get(api.anonymous(), "/api/health/ready")).status).toBe(200);
  });

  it("GET 전용 경로에 POST는 405다", async () => {
    for (const path of [
      "/api/me",
      "/api/runtime-config",
      "/api/health/live",
      "/api/health/ready",
      "/api/desktop-reviewer",
    ]) {
      const res = await call(hrAdmin, "POST", path);
      expect(res.status, path).toBe(405);
      expect(res.body, path).toBeNull();
    }
  });
});

describe("/api/desktop-reviewer", () => {
  async function reviewer(c: Client, headers?: Record<string, string>) {
    const res = await get(c, "/api/desktop-reviewer", headers);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    return reviewerSchema.parse(res.body);
  }

  it("쿠키가 없으면 sign-in이다", async () => {
    expect(await reviewer(api.anonymous())).toEqual({ status: "sign-in" });
  });

  it("비밀번호 세션은 SSO 계정이 아니므로 sign-in이다", async () => {
    expect(await reviewer(hrAdmin)).toEqual({ status: "sign-in" });
  });

  it("활성 SSO 업무 계정은 ready이고 IdP 계정 ID를 알려 준다", async () => {
    expect(await reviewer(ssoHrAdmin)).toEqual({
      status: "ready",
      account: "hr-admin",
    });
  });

  it("Authorization 헤더가 있으면 sign-in이다", async () => {
    expect(
      await reviewer(ssoHrAdmin, { authorization: "Bearer not-a-session" }),
    ).toEqual({ status: "sign-in" });
  });

  it("비활성이거나 업무 계정이 없는 SSO 사용자는 forbidden이다", async () => {
    expect(await reviewer(ssoInactive)).toEqual({ status: "forbidden" });
    expect(await reviewer(ssoUnknown)).toEqual({ status: "forbidden" });
  });
});
