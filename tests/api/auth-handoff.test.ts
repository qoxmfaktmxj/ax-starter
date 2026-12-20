import { describe, expect, it } from "vitest";
import { api, type Client, db, type ApiResponse } from "./harness";

// 한쪽이 만든 세션, OIDC state, 기기 코드를 다른 요청이 그대로 이어받는지 확인한다. 전환 기간에는
// next와 rust 양방향이었고, Task 10.4에서 Next를 지운 뒤에는 rust 단독이다. 사례마다 다른
// X-Forwarded-For로 레이트리밋 버킷을 나누려고 Caddy를 거치지 않고 api.via("rust")로 직접 보낸다.
// X-Forwarded-For는 사례마다 다른 값을 써서 양쪽 레이트리밋 버킷이 겹치지 않게 한다.

const REVIEW = { "x-ax-desktop-review": "1" };
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const CLIENT_ID = "isu-workspace";
const DAY = 86_400_000;
type Side = "rust";
const directions: [Side, Side][] = [["rust", "rust"]];

function fixturePassword() {
  const value = process.env.LOCAL_FIXTURE_PASSWORD;
  if (!value) throw new Error("LOCAL_FIXTURE_PASSWORD is required");
  return value;
}

let ipSeq = 0;
// 한 사례가 쓰는 두 쪽 클라이언트. 쿠키 저장소를 함께 쓴다.
function pair(a: Side, b: Side) {
  const ip = `10.77.${Math.floor(++ipSeq / 200)}.${ipSeq % 200}`;
  const first = api.via(a);
  const second = api.via(b, first);
  const wrap =
    (c: Client) =>
    (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) =>
      c.request(method, path, body, { "x-forwarded-for": ip, ...headers });
  return { a: wrap(first), b: wrap(second), jar: first.jar };
}
type Call = ReturnType<typeof pair>["a"];

const cookies = (res: ApiResponse) => [res.headers["set-cookie"] ?? []].flat();
const sessionToken = (jar: Map<string, string>) =>
  decodeURIComponent(jar.get("better-auth.session_token") ?? "").split(".")[0];

// DB 값을 UTC 벽시계 그대로 ISO로 읽는다. Rust는 이 형식으로 내보내야 한다.
async function storedExpiry(token: string) {
  const { rows } = await db.query(
    `select to_char(expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as iso
       from session where token = $1`,
    [token],
  );
  return rows[0]?.iso as string | undefined;
}

async function setExpiry(token: string, interval: string) {
  await db.query(
    `update session set expires_at = (now() at time zone 'utc') + $2::interval where token = $1`,
    [token, interval],
  );
}

async function passwordLogin(
  call: Call,
  rememberMe?: boolean,
  username = "hr-admin",
) {
  const res = await call("POST", "/api/auth/sign-in/username", {
    username,
    password: fixturePassword(),
    ...(rememberMe === undefined ? {} : { rememberMe }),
  });
  expect(res.status).toBe(200);
}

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

// sign-in/social은 start 쪽, 콜백은 finish 쪽에서 처리한다.
async function oidcLogin(start: Call, finish: Call, subject: string) {
  const begun = await start("POST", "/api/auth/sign-in/social", {
    provider: "local-oidc",
    callbackURL: "/desktop-link",
  });
  expect(begun.status).toBe(200);
  const callback = await submitToIdp(
    (begun.body as { url: string }).url,
    subject,
  );
  const done = await finish("GET", callback);
  expect(done.status).toBe(302);
  expect(done.headers.location).toBe("/desktop-link");
  expect(cookies(done)[0]).toBe(
    "better-auth.state=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
  );
}

async function deviceCode(call: Call) {
  const res = await call("POST", "/api/auth/device/code", {
    client_id: CLIENT_ID,
  });
  expect(res.status).toBe(200);
  return res.body as { device_code: string; user_code: string };
}

const poll = (call: Call, code: string, headers: Record<string, string> = {}) =>
  call(
    "POST",
    "/api/auth/device/token",
    { grant_type: GRANT, device_code: code, client_id: CLIENT_ID },
    headers,
  );

describe.each(directions)("%s에서 시작해 %s에서 이어받기", (from, to) => {
  it("갱신 대상 세션은 이어받은 쪽이 7일로 늘리고 disableRefresh면 그대로 둔다", async () => {
    const { a, b, jar } = pair(from, to);
    await passwordLogin(a);
    const token = sessionToken(jar);
    // 만료가 6일에서 1분 모자라면 updateAge(1일)가 지나 갱신 대상이다.
    await setExpiry(token, "6 days -1 minute");
    const before = await storedExpiry(token);

    const skipped = await b("GET", "/api/auth/get-session?disableRefresh=true");
    expect(skipped.status).toBe(200);
    expect(cookies(skipped)).toEqual([]);
    expect(await storedExpiry(token)).toBe(before);
    expect(
      (skipped.body as { session: { expiresAt: string } }).session.expiresAt,
    ).toBe(before);

    const refreshed = await b("GET", "/api/auth/get-session");
    expect(refreshed.status).toBe(200);
    const set = cookies(refreshed);
    expect(set).toHaveLength(1);
    expect(set[0]).toMatch(
      /^better-auth\.session_token=[^;]+; Max-Age=604800; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    const after = await storedExpiry(token);
    expect(after).not.toBe(before);
    expect(
      Math.abs(Date.parse(after ?? "") - (Date.now() + 7 * DAY)),
    ).toBeLessThan(60_000);
    expect(
      (refreshed.body as { session: { expiresAt: string } }).session.expiresAt,
    ).toBe(after);
  });

  it("상대가 쓴 expires_at을 시간대 이동 없이 읽는다", async () => {
    const { a, b, jar } = pair(from, to);
    await passwordLogin(a);
    const stored = await storedExpiry(sessionToken(jar));
    // 로그인한 쪽이 쓴 값이 지금부터 7일 뒤(UTC)여야 하고, 이어받은 쪽도 같은 값을 내보낸다.
    expect(
      Math.abs(Date.parse(stored ?? "") - (Date.now() + 7 * DAY)),
    ).toBeLessThan(60_000);
    const res = await b("GET", "/api/auth/get-session");
    expect(
      (res.body as { session: { expiresAt: string } }).session.expiresAt,
    ).toBe(stored);
  });

  it("rememberMe=false 세션은 어느 쪽에서도 갱신하지 않는다", async () => {
    const { a, b, jar } = pair(from, to);
    await passwordLogin(a, false);
    const token = sessionToken(jar);
    await setExpiry(token, "1 minute");
    const before = await storedExpiry(token);
    for (const call of [b, a]) {
      const res = await call("GET", "/api/auth/get-session");
      expect(res.status).toBe(200);
      expect(cookies(res)).toEqual([]);
      expect(await storedExpiry(token)).toBe(before);
    }
  });

  it("비활성 업무 계정의 세션은 이어받은 쪽 /api/me에서 403이다", async () => {
    const { a, b } = pair(from, to);
    await passwordLogin(a, undefined, "inactive-user");
    const res = await b("GET", "/api/me");
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      code: "FORBIDDEN",
      message: "활성화된 업무 계정이 아닙니다",
    });
    expect(cookies(res)).toEqual([]);
  });

  it("갱신 대상 세션으로 /api/me를 부르면 DB expires_at만 늘리고 Set-Cookie가 없다", async () => {
    const { a, b, jar } = pair(from, to);
    await passwordLogin(a);
    const token = sessionToken(jar);
    await setExpiry(token, "6 days -1 minute");
    const before = await storedExpiry(token);

    const res = await b("GET", "/api/me");
    expect(res.status).toBe(200);
    expect(cookies(res)).toEqual([]);
    const after = await storedExpiry(token);
    expect(after).not.toBe(before);
    expect(
      Math.abs(Date.parse(after ?? "") - (Date.now() + 7 * DAY)),
    ).toBeLessThan(60_000);
  });

  it("OIDC state는 시작한 쪽과 다른 쪽에서 콜백을 처리한다", async () => {
    const { a, b } = pair(from, to);
    await oidcLogin(a, b, "hr-admin");
    const session = await a("GET", "/api/auth/get-session");
    expect(session.status).toBe(200);
    expect((session.body as { user: { name: string } }).user.name).toBe(
      "hr-admin",
    );
  });

  it("기기 코드는 발급, 선점, 승인, 교환이 양쪽을 오가도 이어진다", async () => {
    const { a, b } = pair(from, to);
    await oidcLogin(a, a, "hr-admin");
    const { device_code, user_code } = await deviceCode(a);
    const claimed = await b(
      "GET",
      `/api/auth/device?user_code=${user_code}`,
      undefined,
      REVIEW,
    );
    expect(claimed.body).toEqual({
      user_code,
      status: "pending",
      client_id: CLIENT_ID,
      scope: null,
    });
    const approved = await a(
      "POST",
      "/api/auth/device/approve",
      { userCode: user_code },
      REVIEW,
    );
    expect(approved.body).toEqual({ success: true });
    const issued = await poll(b, device_code);
    expect(issued.status).toBe(200);
    const token = (issued.body as { access_token: string }).access_token;
    const bearer = await a("GET", "/api/auth/get-session", undefined, {
      authorization: `Bearer ${token}`,
    });
    expect((bearer.body as { user: { name: string } }).user.name).toBe(
      "hr-admin",
    );
  });

  it("거절과 만료는 경계를 넘어도 같은 응답이다", async () => {
    const { a, b } = pair(from, to);
    await oidcLogin(a, a, "hr-admin");
    const denied = await deviceCode(a);
    await b(
      "GET",
      `/api/auth/device?user_code=${denied.user_code}`,
      undefined,
      REVIEW,
    );
    const deny = await a(
      "POST",
      "/api/auth/device/deny",
      { userCode: denied.user_code },
      REVIEW,
    );
    expect(deny.body).toEqual({ success: true });
    const refused = await poll(b, denied.device_code);
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({
      error: "access_denied",
      error_description: "Access denied",
    });

    const expired = await deviceCode(b);
    await db.query(
      `update device_code set expires_at = expires_at - interval '10 minutes' where device_code = $1`,
      [expired.device_code],
    );
    const view = await a(
      "GET",
      `/api/auth/device?user_code=${expired.user_code}`,
      undefined,
      REVIEW,
    );
    expect(view.status).toBe(400);
    expect(view.body).toEqual({
      error: "expired_token",
      error_description: "User code has expired",
    });
    const late = await poll(a, expired.device_code);
    expect(late.status).toBe(400);
    expect(late.body).toEqual({
      error: "expired_token",
      error_description: "Device code has expired",
    });
  });
});
