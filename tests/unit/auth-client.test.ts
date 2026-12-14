import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  signInSocial,
  signInUsername,
  signOut,
} from "../../apps/web/app/auth-client";

type Sent = { url: string; init: RequestInit };
let sent: Sent[];
let reply: Response;
const location = { href: "/login" };

beforeEach(() => {
  sent = [];
  location.href = "/login";
  vi.stubGlobal("window", { location });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return reply;
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function expectPost(path: string, body: unknown) {
  expect(sent).toHaveLength(1);
  expect(sent[0]?.url).toBe(path);
  expect(sent[0]?.init.method).toBe("POST");
  expect(sent[0]?.init.credentials).toBe("include");
  expect(sent[0]?.init.headers).toEqual({ "Content-Type": "application/json" });
  expect(JSON.parse(String(sent[0]?.init.body))).toEqual(body);
}

describe("auth-client", () => {
  it("signInUsername은 아이디와 비밀번호를 보내고 상태를 돌려준다", async () => {
    reply = json(200, { token: "t", user: {} });
    expect(await signInUsername("hr-admin", "pw")).toEqual({
      ok: true,
      status: 200,
    });
    expectPost("/api/auth/sign-in/username", {
      username: "hr-admin",
      password: "pw",
    });
  });

  it("signInUsername은 rememberMe를 줄 때만 보낸다", async () => {
    reply = json(200, {});
    await signInUsername("hr-admin", "pw", false);
    expectPost("/api/auth/sign-in/username", {
      username: "hr-admin",
      password: "pw",
      rememberMe: false,
    });
  });

  it("signInUsername 실패는 HTTP 상태로 알려 준다", async () => {
    reply = json(429, { message: "Too many requests" });
    expect(await signInUsername("hr-admin", "pw")).toEqual({
      ok: false,
      status: 429,
    });
    reply = json(401, { code: "INVALID_USERNAME_OR_PASSWORD" });
    expect(await signInUsername("hr-admin", "pw")).toEqual({
      ok: false,
      status: 401,
    });
  });

  it("signInSocial은 local-oidc로 시작하고 받은 IdP 주소로 이동한다", async () => {
    reply = json(200, {
      url: "http://oidc.localhost:8190/default/authorize?state=s",
      redirect: true,
    });
    expect(await signInSocial("/desktop-link")).toEqual({
      ok: true,
      status: 200,
    });
    expectPost("/api/auth/sign-in/social", {
      provider: "local-oidc",
      callbackURL: "/desktop-link",
    });
    expect(location.href).toBe(
      "http://oidc.localhost:8190/default/authorize?state=s",
    );
  });

  it("signInSocial 실패나 안전하지 않은 주소는 이동하지 않는다", async () => {
    reply = json(429, { message: "Too many requests" });
    expect(await signInSocial("/")).toEqual({ ok: false, status: 429 });
    reply = json(200, { url: "javascript:alert(1)", redirect: true });
    expect((await signInSocial("/")).ok).toBe(false);
    reply = json(200, { url: "http://idp.example.test/", redirect: false });
    expect((await signInSocial("/")).ok).toBe(false);
    expect(location.href).toBe("/login");
  });

  it("signOut은 빈 JSON을 보내고 success가 true일 때만 성공이다", async () => {
    reply = json(200, { success: true });
    expect(await signOut()).toBe(true);
    expectPost("/api/auth/sign-out", {});
    reply = json(200, { success: false });
    expect(await signOut()).toBe(false);
    reply = json(500, {});
    expect(await signOut()).toBe(false);
  });

  it("네트워크 오류는 호출한 화면이 처리하도록 던진다", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    await expect(signInUsername("a", "b")).rejects.toThrow("Failed to fetch");
    await expect(signOut()).rejects.toThrow("Failed to fetch");
  });
});
