import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  Client,
  db,
  expectUpstream,
  lastRecordedSignIn,
  type ApiResponse,
} from "./harness";

// AX_RECORD_SIDE=rust면 Caddy를 거치지 않고 api:8081로 보낸다. Caddy가 붙이는 X-Forwarded-For를
// 같은 값(이 컨테이너 주소)으로 붙여 레이트리밋 버킷과 session.ip_address가 Caddy 경유와 같게 한다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const ownAddress = Object.values(networkInterfaces())
  .flat()
  .find((net) => net?.family === "IPv4" && !net.internal)?.address;

const REVIEW = { "x-ax-desktop-review": "1" };
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const CLIENT_ID = "isu-workspace";

function fixturePassword() {
  const value = process.env.LOCAL_FIXTURE_PASSWORD;
  if (!value) throw new Error("LOCAL_FIXTURE_PASSWORD is required");
  return value;
}

function client() {
  return rust ? api.via("rust") : api.anonymous();
}

// sign-in/username, sign-in/social은 IP마다 60초 30회다. Caddy를 거치면 이 컨테이너 IP 버킷을
// 뒤이어 도는 e2e(같은 IP의 새 test 컨테이너)와 함께 쓰므로, 끝에서 마지막 로그인 뒤 60초가 지나기를 기다린다.
// 로그인 응답 상태를 그대로 단언하므로, 앞 파일들이 harness로 보낸 마지막 sign-in 뒤 61초가 지나
// 빈 버킷에서 시작한다.
beforeAll(async () => {
  await delay(Math.max(0, lastRecordedSignIn() + 61_000 - Date.now()));
}, 75_000);
let lastSignIn = 0;
afterAll(async () => {
  if (!rust && lastSignIn)
    await delay(Math.max(0, lastSignIn + 61_000 - Date.now()));
}, 70_000);

async function call(
  c: Client,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  const sent =
    rust && ownAddress
      ? { "x-forwarded-for": ownAddress, ...headers }
      : headers;
  if (path.startsWith("/api/auth/sign-in/")) lastSignIn = Date.now();
  const res = await c.request(method, path, body, sent);
  expectUpstream(res, path);
  return res;
}

const cookies = (res: ApiResponse) => [res.headers["set-cookie"] ?? []].flat();
const cookie = (res: ApiResponse, name: string) =>
  cookies(res).find((line) => line.startsWith(`${name}=`));

async function passwordLogin(username: string, rememberMe?: boolean) {
  const c = client();
  const res = await call(c, "POST", "/api/auth/sign-in/username", {
    username,
    password: fixturePassword(),
    ...(rememberMe === undefined ? {} : { rememberMe }),
  });
  expect(res.status).toBe(200);
  return c;
}

// IdP 화면에서 subject를 제출하고 받은 콜백 주소를 그대로 부른다.
async function submitToIdp(url: string, subject: string) {
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: subject, claims: "" }),
  });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location") ?? "");
  expect(location.origin + location.pathname).toBe(
    "http://portal:8080/api/auth/callback/local-oidc",
  );
  return location.pathname + location.search;
}

async function oidcLogin(subject: string) {
  const c = client();
  const start = await call(c, "POST", "/api/auth/sign-in/social", {
    provider: "local-oidc",
    callbackURL: "/desktop-link",
  });
  expect(start.status).toBe(200);
  const callback = await submitToIdp(
    (start.body as { url: string }).url,
    subject,
  );
  const done = await call(c, "GET", callback);
  expect(done.status).toBe(302);
  expect(done.headers.location).toBe("/desktop-link");
  return c;
}

async function deviceCode(c = client()) {
  const res = await call(c, "POST", "/api/auth/device/code", {
    client_id: CLIENT_ID,
  });
  expect(res.status).toBe(200);
  return res.body as { device_code: string; user_code: string };
}

const poll = (c: Client, code: string, headers: Record<string, string> = {}) =>
  call(
    c,
    "POST",
    "/api/auth/device/token",
    { grant_type: GRANT, device_code: code, client_id: CLIENT_ID },
    headers,
  );

describe("비밀번호 로그인", () => {
  it("username 로그인은 7일 세션 쿠키를 발급하고 DB에 서명 없는 토큰을 저장한다", async () => {
    const c = client();
    const res = await call(c, "POST", "/api/auth/sign-in/username", {
      username: "hr-admin",
      password: fixturePassword(),
    });
    expect(res.status).toBe(200);
    const body = res.body as {
      redirect: boolean;
      token: string;
      user: { id: string; username: string };
    };
    expect(body.redirect).toBe(false);
    expect(body.user).toMatchObject({
      id: "password-hr-admin",
      username: "hr-admin",
    });
    const session = cookie(res, "better-auth.session_token") ?? "";
    expect(session).toMatch(
      /^better-auth\.session_token=[A-Za-z0-9]{32}\.[A-Za-z0-9%]+; Max-Age=604800; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    expect(decodeURIComponent(session.split(";")[0] ?? "")).toContain(
      `=${body.token}.`,
    );
    const { rows } = await db.query(
      `select user_id, extract(epoch from expires_at - (now() at time zone 'utc')) as left
       from session where token = $1`,
      [body.token],
    );
    expect(rows[0].user_id).toBe("password-hr-admin");
    expect(Number(rows[0].left)).toBeGreaterThan(7 * 86400 - 60);
  });

  it("rememberMe=false는 Max-Age 없는 쿠키와 dont_remember 쿠키, 1일 세션이다", async () => {
    const c = client();
    const res = await call(c, "POST", "/api/auth/sign-in/username", {
      username: "hr-admin",
      password: fixturePassword(),
      rememberMe: false,
    });
    expect(res.status).toBe(200);
    expect(cookie(res, "better-auth.session_token")).toMatch(
      /; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    expect(cookie(res, "better-auth.session_token")).not.toContain("Max-Age");
    expect(cookie(res, "better-auth.dont_remember")).toMatch(
      /^better-auth\.dont_remember=true\.[A-Za-z0-9%]+; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    const { rows } = await db.query(
      `select extract(epoch from expires_at - (now() at time zone 'utc')) as left
       from session where token = $1`,
      [(res.body as { token: string }).token],
    );
    expect(Number(rows[0].left)).toBeGreaterThan(86400 - 60);
    expect(Number(rows[0].left)).toBeLessThanOrEqual(86400);
  });

  it("틀린 비밀번호, 대문자 아이디, 빠진 필드, 깨진 JSON을 Better Auth와 같이 거절한다", async () => {
    const c = client();
    const wrong = await call(c, "POST", "/api/auth/sign-in/username", {
      username: "hr-admin",
      password: "wrong-password-0000",
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({
      message: "Invalid username or password",
      code: "INVALID_USERNAME_OR_PASSWORD",
    });
    const unknown = await call(c, "POST", "/api/auth/sign-in/username", {
      username: "no-such-user",
      password: "wrong-password-0000",
    });
    expect(unknown.status).toBe(401);
    const upper = await call(c, "POST", "/api/auth/sign-in/username", {
      username: "HR-admin",
      password: "wrong-password-0000",
    });
    expect(upper.status).toBe(422);
    expect(upper.body).toEqual({
      message: "Username is invalid",
      code: "INVALID_USERNAME",
    });
    const missing = await call(c, "POST", "/api/auth/sign-in/username", {
      username: "hr-admin",
    });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({
      message:
        "[body.password] Invalid input: expected string, received undefined",
      code: "VALIDATION_ERROR",
    });
    const broken = await call(
      c,
      "POST",
      "/api/auth/sign-in/username",
      undefined,
      {
        "content-type": "application/json",
      },
    );
    expect(broken.status).toBe(400);
  });

  it("seed 계정 이메일과 비밀번호로 sign-in/email이 성공하고 틀린 비밀번호는 401이다", async () => {
    const c = client();
    const res = await call(c, "POST", "/api/auth/sign-in/email", {
      email: "hr-admin@password.example.invalid",
      password: fixturePassword(),
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      redirect: false,
      user: {
        id: "password-hr-admin",
        email: "hr-admin@password.example.invalid",
      },
    });
    expect(cookie(res, "better-auth.session_token")).toMatch(
      /; Max-Age=604800; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    const wrong = await call(client(), "POST", "/api/auth/sign-in/email", {
      email: "hr-admin@password.example.invalid",
      password: "wrong-password-0000",
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({
      message: "Invalid email or password",
      code: "INVALID_EMAIL_OR_PASSWORD",
    });
  });

  it("sign-up/email은 거부하고 사용자를 만들지 않는다", async () => {
    const email = "api-signup@example.invalid";
    const res = await call(client(), "POST", "/api/auth/sign-up/email", {
      email,
      password: "api-signup-pass-0000",
      name: "signup",
      username: "api-signup",
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      message: "Email and password sign up is not enabled",
      code: "EMAIL_PASSWORD_SIGN_UP_DISABLED",
    });
    const { rowCount } = await db.query(
      `select 1 from "user" where email = $1`,
      [email],
    );
    expect(rowCount).toBe(0);
  });

  it("get-session은 세션과 사용자를, sign-out은 삭제 쿠키를 주고 이후 get-session은 null이다", async () => {
    const c = await passwordLogin("org-manager");
    const session = await call(c, "GET", "/api/auth/get-session");
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({
      session: { userId: "password-org-manager" },
      user: { id: "password-org-manager", username: "org-manager" },
    });
    const out = await call(c, "POST", "/api/auth/sign-out", {});
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ success: true });
    expect(cookies(out)).toEqual([
      "better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
      "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
      "better-auth.dont_remember=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
    ]);
    const after = await call(c, "GET", "/api/auth/get-session");
    expect(after.status).toBe(200);
    expect(after.body).toBeNull();
  });

  it("남은 session_data 쿠키는 get-session에서 지운다", async () => {
    const c = await passwordLogin("org-manager");
    c.jar.set("better-auth.session_data", "stale");
    c.jar.set("better-auth.session_data.0", "stale");
    const res = await call(c, "GET", "/api/auth/get-session");
    expect(res.status).toBe(200);
    expect(cookies(res)).toEqual([
      "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
      "better-auth.session_data.0=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
    ]);
  });

  it("만료 세션의 get-session은 삭제 쿠키와 null을 주고 행을 지운다", async () => {
    const c = await passwordLogin("org-manager");
    const token = decodeURIComponent(
      c.jar.get("better-auth.session_token") ?? "",
    ).split(".")[0];
    await db.query(
      `update session set expires_at = (now() at time zone 'utc') - interval '1 minute' where token = $1`,
      [token],
    );
    const res = await call(c, "GET", "/api/auth/get-session");
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(cookies(res)).toHaveLength(3);
    const { rowCount } = await db.query(
      `select 1 from session where token = $1`,
      [token],
    );
    expect(rowCount).toBe(0);
  });

  it("없는 /api/auth 경로는 본문 없는 404, 잘못된 Bearer는 유효한 쿠키가 있어도 401이다", async () => {
    const missing = await call(client(), "GET", "/api/auth/no-such-endpoint");
    expect(missing.status).toBe(404);
    expect(missing.body).toBeNull();
    const c = await passwordLogin("org-manager");
    const res = await call(c, "GET", "/api/auth/get-session", undefined, {
      authorization: "Bearer not-a-desktop-session",
    });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: "유효한 데스크톱 세션이 필요합니다." });
  });

  it("쿠키가 있는 POST는 Origin이 APP_ORIGIN이어야 한다", async () => {
    const c = await passwordLogin("org-manager");
    const res = await call(
      c,
      "POST",
      "/api/auth/sign-out",
      {},
      {
        origin: "http://evil.example",
      },
    );
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      message: "Invalid origin",
      code: "INVALID_ORIGIN",
    });
  });
});

describe("OIDC 로그인", () => {
  it("sign-in/social은 PKCE, nonce, state를 담은 IdP 주소와 서명 state 쿠키를 준다", async () => {
    const c = client();
    const res = await call(c, "POST", "/api/auth/sign-in/social", {
      provider: "local-oidc",
      callbackURL: "/",
    });
    expect(res.status).toBe(200);
    const body = res.body as { url: string; redirect: boolean };
    expect(body.redirect).toBe(true);
    expect(res.headers.location).toBe(body.url);
    const url = new URL(body.url);
    expect(url.origin + url.pathname).toBe(
      "http://test-oidc:8080/default/authorize",
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: "ax-starter",
      scope: "openid profile email",
      redirect_uri: "http://portal:8080/api/auth/callback/local-oidc",
      code_challenge_method: "S256",
    });
    const state = url.searchParams.get("state") ?? "";
    expect(cookie(res, "better-auth.state")).toMatch(
      new RegExp(
        `^better-auth\\.state=${state}\\.[A-Za-z0-9%]+; Max-Age=300; Path=/; HttpOnly; SameSite=Lax$`,
      ),
    );
    const { rows } = await db.query(
      `select value from verification where identifier = $1`,
      [`auth-state:${state}`],
    );
    const saved = JSON.parse(rows[0].value);
    expect(saved.callbackURL).toBe("/");
    expect(saved.codeVerifier).toHaveLength(128);
    expect(saved.idTokenNonce).toBe(url.searchParams.get("nonce"));
  });

  it("fixture IdP 왕복 후 세션이 생기고 업무 계정과 연결된다", async () => {
    const c = client();
    const start = await call(c, "POST", "/api/auth/sign-in/social", {
      provider: "local-oidc",
      callbackURL: "/",
    });
    const callback = await submitToIdp(
      (start.body as { url: string }).url,
      "hr-admin",
    );
    const done = await call(c, "GET", callback);
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe("/");
    expect(cookie(done, "better-auth.state")).toBe(
      "better-auth.state=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
    );
    expect(cookie(done, "better-auth.session_token")).toMatch(
      /; Max-Age=604800; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    const session = await call(c, "GET", "/api/auth/get-session");
    expect(session.status).toBe(200);
    const { rows } = await db.query(
      `select a.account_id, u.email from account a join "user" u on u.id = a.user_id
       where a.user_id = $1 and a.provider_id = 'local-oidc'`,
      [(session.body as { user: { id: string } }).user.id],
    );
    expect(rows[0].account_id).toBe("hr-admin");
    expect(rows[0].email).toMatch(/^fixture-[0-9a-f]{24}@example\.invalid$/);
  });

  it("외부 출처 callbackURL은 403이다", async () => {
    const res = await call(client(), "POST", "/api/auth/sign-in/social", {
      provider: "local-oidc",
      callbackURL: "https://evil.example/",
    });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      message: "Invalid callbackURL",
      code: "INVALID_CALLBACK_URL",
    });
  });

  it("IdP 오류는 errorCallbackURL로 리디렉션하고 state는 다시 쓸 수 없다", async () => {
    const c = client();
    const start = await call(c, "POST", "/api/auth/sign-in/social", {
      provider: "local-oidc",
      callbackURL: "/",
      errorCallbackURL: "/login",
    });
    const state = new URL((start.body as { url: string }).url).searchParams.get(
      "state",
    );
    const path = `/api/auth/callback/local-oidc?error=access_denied&error_description=denied&state=${state}`;
    const res = await call(c, "GET", path);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "/login?error=access_denied&error_description=denied",
    );
    const again = await call(c, "GET", path);
    expect(again.status).toBe(302);
    expect(again.headers.location).toBe(
      "http://portal:8080/api/auth/error?error=state_mismatch",
    );
    const page = await call(c, "GET", "/api/auth/error?error=state_mismatch");
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe("/?error=state_mismatch");
    expect(page.body).toBeNull();
  });

  // 웹 앱은 errorCallbackURL을 주지 않으므로 OIDC 실패는 기본 주소 /api/auth/error에 닿는다.
  // production Better Auth는 오류 화면 대신 /?error=..로 보낸다.
  it("errorCallbackURL이 없으면 IdP 오류는 /api/auth/error를 거쳐 /?error=..로 간다", async () => {
    const c = client();
    const start = await call(c, "POST", "/api/auth/sign-in/social", {
      provider: "local-oidc",
      callbackURL: "/",
    });
    const state = new URL((start.body as { url: string }).url).searchParams.get(
      "state",
    );
    const res = await call(
      c,
      "GET",
      `/api/auth/callback/local-oidc?error=access_denied&error_description=denied%20by%20user&state=${state}`,
    );
    expect(res.status).toBe(302);
    const location = new URL(String(res.headers.location));
    expect(location.origin + location.pathname).toBe(
      "http://portal:8080/api/auth/error",
    );
    const page = await call(c, "GET", location.pathname + location.search);
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe(
      "/?error=access_denied&error_description=denied+by+user",
    );
    expect(page.headers["content-type"]).toBeUndefined();
    expect(page.body).toBeNull();
    const unsafe = await call(c, "GET", "/api/auth/error?error=%3Cx%3E");
    expect(unsafe.headers.location).toBe("/?error=UNKNOWN");
  });
});

describe("기기 연결", () => {
  it("코드 발급, 리뷰 헤더, 선점, 승인 권한, 폴링 상태, 동시 교환을 Better Auth와 같이 처리한다", async () => {
    const first = await deviceCode();
    expect(first.device_code).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(first.user_code).toMatch(/^[A-Z2-9]{8}$/);
    const query = `/api/auth/device?user_code=${first.user_code}`;

    const noHeader = await call(client(), "GET", query);
    expect(noHeader.status).toBe(403);
    expect(noHeader.body).toEqual({
      message: "브라우저 기기 연결 화면에서 확인하세요.",
    });

    const owner = await oidcLogin("hr-admin");
    const other = await oidcLogin("org-manager");
    const claimed = await call(owner, "GET", query, undefined, REVIEW);
    expect(claimed.status).toBe(200);
    expect(claimed.body).toMatchObject({
      user_code: first.user_code,
      status: "pending",
      client_id: CLIENT_ID,
    });
    const viewed = await call(other, "GET", query, undefined, REVIEW);
    expect(viewed.status).toBe(200);
    expect(viewed.body).toEqual({
      user_code: first.user_code,
      status: "pending",
    });
    const stolen = await call(
      other,
      "POST",
      "/api/auth/device/approve",
      {
        userCode: first.user_code,
      },
      REVIEW,
    );
    expect(stolen.status).toBe(403);
    expect(stolen.body).toEqual({
      error: "access_denied",
      error_description:
        "You are not authorized to approve this device authorization",
    });

    const password = await passwordLogin("hr-admin");
    const passwordApprove = await call(
      password,
      "POST",
      "/api/auth/device/approve",
      {
        userCode: first.user_code,
      },
      REVIEW,
    );
    expect(passwordApprove.status).toBe(401);
    expect(passwordApprove.body).toEqual({
      message: "활성 SSO 업무 계정이 필요합니다.",
    });
    const inactive = await oidcLogin("inactive-user");
    const inactiveApprove = await call(
      inactive,
      "POST",
      "/api/auth/device/approve",
      {
        userCode: first.user_code,
      },
      REVIEW,
    );
    expect(inactiveApprove.status).toBe(403);
    expect(inactiveApprove.body).toEqual({
      message: "활성 SSO 업무 계정이 필요합니다.",
    });

    const desktop = client();
    const pending = await poll(desktop, first.device_code);
    expect(pending.status).toBe(400);
    expect(pending.body).toEqual({
      error: "authorization_pending",
      error_description: "Authorization pending",
    });
    const tooSoon = await poll(desktop, first.device_code);
    expect(tooSoon.status).toBe(400);
    expect(tooSoon.body).toEqual({
      error: "slow_down",
      error_description: "Polling too frequently",
    });

    const approved = await call(
      owner,
      "POST",
      "/api/auth/device/approve",
      {
        userCode: first.user_code,
      },
      REVIEW,
    );
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ success: true });

    // 마지막 폴링 시각을 지워 간격 제한 없이 두 요청이 동시에 교환을 시도하게 한다.
    await db.query(
      `update device_code set last_polled_at = null where device_code = $1`,
      [first.device_code],
    );
    const race = { "x-ax-test-race": "device-token" };
    const results = await Promise.all([
      poll(client(), first.device_code, race),
      poll(client(), first.device_code, race),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 400]);
    const winner = results.find((r) => r.status === 200)?.body as {
      access_token: string;
      token_type: string;
      expires_in: number;
      scope: string;
    };
    expect(winner.token_type).toBe("Bearer");
    expect(winner.scope).toBe("");
    expect(winner.expires_in).toBeGreaterThanOrEqual(604799);
    const loser = results.find((r) => r.status === 400)?.body as {
      error: string;
    };
    expect(["invalid_grant", "slow_down"]).toContain(loser.error);
    const { rows } = await db.query(
      `select desktop_authorized, user_id from session where token = $1`,
      [winner.access_token],
    );
    expect(rows[0].desktop_authorized).toBe(true);

    const bearer = await call(
      client(),
      "GET",
      "/api/auth/get-session",
      undefined,
      {
        authorization: `Bearer ${winner.access_token}`,
      },
    );
    expect(bearer.status).toBe(200);
    expect(bearer.body).toMatchObject({ session: { userId: rows[0].user_id } });
    expect(bearer.body).not.toHaveProperty("session.token");
  });

  it("거절 후 access_denied, 만료 후 expired_token, 같은 출처 쿠키 교환은 {authorized:true}와 쿠키다", async () => {
    const owner = await oidcLogin("hr-admin");

    const denied = await deviceCode();
    await call(
      owner,
      "GET",
      `/api/auth/device?user_code=${denied.user_code}`,
      undefined,
      REVIEW,
    );
    const deny = await call(
      owner,
      "POST",
      "/api/auth/device/deny",
      {
        userCode: denied.user_code,
      },
      REVIEW,
    );
    expect(deny.status).toBe(200);
    expect(deny.body).toEqual({ success: true });
    const accessDenied = await poll(client(), denied.device_code);
    expect(accessDenied.status).toBe(400);
    expect(accessDenied.body).toEqual({
      error: "access_denied",
      error_description: "Access denied",
    });
    const gone = await poll(client(), denied.device_code);
    expect(gone.status).toBe(400);
    expect(gone.body).toEqual({
      error: "invalid_grant",
      error_description: "Invalid device code",
    });

    const expired = await deviceCode();
    await db.query(
      `update device_code set expires_at = (now() at time zone 'utc') - interval '1 minute' where device_code = $1`,
      [expired.device_code],
    );
    const expiredToken = await poll(client(), expired.device_code);
    expect(expiredToken.status).toBe(400);
    expect(expiredToken.body).toEqual({
      error: "expired_token",
      error_description: "Device code has expired",
    });

    const linked = await deviceCode();
    await call(
      owner,
      "GET",
      `/api/auth/device?user_code=${linked.user_code}`,
      undefined,
      REVIEW,
    );
    const approve = await call(
      owner,
      "POST",
      "/api/auth/device/approve",
      {
        userCode: linked.user_code,
      },
      REVIEW,
    );
    expect(approve.status).toBe(200);
    const app = client();
    const res = await poll(app, linked.device_code, {
      "x-ax-device-cookie": "1",
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ authorized: true });
    expect(cookie(res, "better-auth.session_token")).toMatch(
      /; Max-Age=604800; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    const token = decodeURIComponent(
      app.jar.get("better-auth.session_token") ?? "",
    ).split(".")[0];
    const session = await call(app, "GET", "/api/auth/get-session");
    expect(session.body).toHaveProperty("session.userId");
    expect(session.body).not.toHaveProperty("session.token");
    const { rows } = await db.query(
      `select desktop_authorized from session where token = $1`,
      [token],
    );
    expect(rows[0].desktop_authorized).toBe(true);
  });
});
