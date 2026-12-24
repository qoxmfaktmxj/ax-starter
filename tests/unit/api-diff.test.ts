import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { serializeRecord } from "../api/record-auth";

type Rec = Record<string, unknown>;
const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true })));

const rec = (over: Rec = {}): Rec => ({
  method: "GET",
  path: "/api/x",
  requestBody: null,
  status: 200,
  headers: { "content-type": "application/json" },
  body: { ok: true },
  ...over,
});

function run(next: Rec[], rust: Rec[]) {
  const root = mkdtempSync(join(tmpdir(), "api-diff-"));
  roots.push(root);
  for (const [side, records] of [
    ["next", next],
    ["rust", rust],
  ] as const) {
    mkdirSync(join(root, side));
    writeFileSync(
      join(root, side, "m.jsonl"),
      records.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
  }
  return spawnSync("node", ["scripts/api-diff.mjs", "m"], {
    encoding: "utf8",
    env: { ...process.env, AX_RECORD_ROOT: root },
  });
}

const device = (code: string, user: string) => [
  rec({
    method: "POST",
    path: "/api/auth/device/code",
    body: {
      device_code: code,
      user_code: user,
      verification_uri_complete: `http://portal:8080/device?user_code=${user}`,
    },
  }),
  rec({ path: `/api/auth/device?user_code=${user}` }),
];
const D1 = "A".repeat(40);
const D2 = "B".repeat(40);

describe("api-diff", () => {
  it("인증 값은 파일에 남기지 않고 쿠키 속성과 세션 검증 결과는 남긴다", () => {
    const row = {
      path: "/api/auth/callback/local-oidc?state=secretStateValue&code=secretCodeValue",
      requestHeaders: { Authorization: "Bearer secretBearer" },
      requestBody: { username: "tester", password: "secretPassword" },
      headers: { "set-cookie": ["s=secretCookie; Path=/; HttpOnly"] },
      body: {
        session: { token: "secretSession" },
        access_token: "secretToken",
        url: "/logout?id_token_hint=secretIdToken",
      },
      sessionTokenInDb: false,
    };
    const line = serializeRecord(row);
    expect(line).not.toContain("secret");
    expect(JSON.parse(line)).toMatchObject({
      requestBody: { username: "tester" },
      headers: { "set-cookie": ["s=<cookie>; Path=/; HttpOnly"] },
      sessionTokenInDb: false,
    });
    expect(row.body.session.token).toBe("secretSession");
    const login = rec({
      path: "/api/auth/sign-in/username",
      requestBody: row.requestBody,
    });
    expect(run([login], [JSON.parse(serializeRecord(login))]).status).toBe(0);
  });

  it("기기 코드 원문 없이도 발급 형식과 재사용 여부를 비교한다", () => {
    const masked = (row: Rec) => JSON.parse(serializeRecord(row));
    const original = device(D1, "ABCD2345");
    const records = device(D2, "WXYZ6789").map(masked);
    expect(JSON.stringify(records)).not.toContain(D2);
    expect(JSON.stringify(records)).not.toContain("WXYZ6789");
    expect(run(original, records).status).toBe(0);
    records[1] = masked(rec({ path: "/api/auth/device?user_code=OTHER234" }));
    expect(run(original, records).status).toBe(1);
    const invalid = device("short", "WXYZ6789").map(masked);
    expect(run(original, invalid).stderr).toMatch(/device_code 형식/);
  });

  it("OIDC 콜백 본문만 가리고 state 재사용과 오류 응답 코드는 비교한다", () => {
    const state = "secretStateValue";
    const start = rec({
      path: "/api/auth/sign-in/social",
      body: { url: "/authorize?state=" + state },
    });
    const callback = rec({
      method: "POST",
      path: "/api/auth/callback/local-oidc",
      requestBody: { code: "secretAuthorizationCode", state },
      body: { code: "INVALID_CALLBACK" },
    });
    const line = serializeRecord(callback);
    expect(line).not.toContain("secret");
    const masked = JSON.parse(line);
    expect(masked.body.code).toBe("INVALID_CALLBACK");
    const original = [start, callback];
    const saved = [JSON.parse(serializeRecord(start)), masked];
    expect(run(original, saved).status).toBe(0);
    masked.requestBody.state = "OTHER_STATE_VALUE";
    expect(run(original, saved).stderr).toMatch(/requestBody\.state/);
  });

  it("소셜 로그인에서 중첩된 idToken 인증 값만 가린다", () => {
    const line = serializeRecord({
      method: "POST",
      path: "/api/auth/sign-in/social",
      requestBody: {
        provider: "local-oidc",
        idToken: {
          token: "secretId",
          accessToken: "secretAccess",
          refreshToken: "secretRefresh",
          nonce: "secretNonce",
          expiresAt: 1200,
        },
      },
    });
    expect(line).not.toContain("secret");
    expect(JSON.parse(line).requestBody).toMatchObject({
      provider: "local-oidc",
      idToken: { expiresAt: 1200 },
    });
  });

  it("정규화 대상만 다르면 통과한다", () => {
    const login = (token: string, id: string, at: string, cookie: string) =>
      rec({
        method: "POST",
        path: "/api/auth/sign-in/username",
        headers: {
          "set-cookie": [
            `s=${cookie}; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT`,
          ],
        },
        body: { token, user: { id }, createdAt: at, correlationId: id },
        sessionTokenInDb: true,
      });
    const r = run(
      [
        login(
          "t1",
          "11111111-1111-4111-8111-111111111111",
          "2026-01-01T00:00:00.000Z",
          "a",
        ),
        ...device(D1, "ABCD2345"),
      ],
      [
        login(
          "t2",
          "22222222-2222-4222-8222-222222222222",
          "2027-05-05T01:02:03.999Z",
          "b",
        ),
        ...device(D2, "WXYZ6789"),
      ],
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  const fails = (name: string, next: Rec[], rust: Rec[], text: RegExp) =>
    it(`${name}이면 실패한다`, () => {
      const r = run(next, rust);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(text);
    });

  const holidays = (row: Rec, tamper = false) => {
    const path = "/api/attendance/calendar/national-holidays";
    const input = { datasetVersion: "v1", year: 2027, rows: [row] };
    const version = tamper
      ? "0".repeat(64)
      : createHash("sha256").update(JSON.stringify(input)).digest("hex");
    return [
      rec({ path, body: { ...input, version } }),
      rec({ method: "POST", path, requestBody: { version } }),
    ];
  };
  const orgId = "11111111-1111-4111-8111-111111111111";
  const otherId = "22222222-2222-4222-8222-222222222222";
  const next = holidays({ orgId, name: "신정" });
  const rust = holidays({ orgId: otherId, name: "신정" });
  it("공휴일 조직 ID와 그에 따른 발급 버전은 달라도 된다", () => {
    expect(run(next, rust).status).toBe(0);
  });
  fails(
    "공휴일 행 키 순서만 바꾸고 버전을 다시 계산한 경우",
    next,
    holidays({ name: "신정", orgId: otherId }),
    /rows/,
  );
  fails(
    "공휴일 미리보기 버전 변조",
    next,
    holidays({ orgId, name: "신정" }, true),
    /body\.version/,
  );
  fails(
    "공휴일 반영 요청이 미발급 버전을 사용한 경우",
    next,
    [rust[0], { ...rust[1], requestBody: { version: "x".repeat(64) } }],
    /requestBody\.version/,
  );

  fails(
    "message가 다름",
    [rec({ status: 400, body: { message: "a" } })],
    [rec({ status: 400, body: { message: "b" } })],
    /message/,
  );
  fails(
    "422 issues 문자열이 다름",
    [rec({ status: 422, body: { issues: [{ message: "a" }] } })],
    [rec({ status: 422, body: { issues: [{ message: "b" }] } })],
    /issues/,
  );
  fails(
    "토큰이 DB 값과 다름",
    [
      rec({
        method: "POST",
        path: "/api/auth/sign-in/username",
        body: { token: "t" },
        sessionTokenInDb: true,
      }),
    ],
    [
      rec({
        method: "POST",
        path: "/api/auth/sign-in/username",
        body: { token: "t" },
        sessionTokenInDb: false,
      }),
    ],
    /session\.token/,
  );
  fails(
    "발급한 user_code와 다른 값을 씀",
    device(D1, "ABCD2345"),
    [
      device(D1, "WXYZ6789")[0],
      rec({ path: "/api/auth/device?user_code=OTHER234" }),
    ],
    /user_code/,
  );
  fails(
    "시각 형식이 다름",
    [rec({ body: { at: "2026-01-01T00:00:00.000Z" } })],
    [rec({ body: { at: "2026-01-01T09:00:00+09:00" } })],
    /\.at/,
  );
  fails(
    "UUID 대소문자가 다름",
    [rec({ body: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } })],
    [rec({ body: { id: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" } })],
    /\.id/,
  );
  fails(
    "헤더가 빠짐",
    [
      rec({
        headers: {
          "content-type": "application/json",
          "content-disposition": "attachment",
        },
      }),
    ],
    [rec()],
    /content-disposition/,
  );
  fails("요청 수가 다름", [rec(), rec()], [rec()], /요청 수/);

  const session = (token: string, id: string, inDb = true) =>
    rec({
      path: "/api/auth/get-session",
      body: { session: { token, userId: "u1", id }, user: { id: "u1" } },
      sessionTokenInDb: inDb,
    });
  const S1 = "a".repeat(32);
  const S2 = "b".repeat(32);

  it("토큰을 주지 않는 세션도 id 형식과 사용자 정보를 비교한다", () => {
    const cookieSession = (id: string, userId = "u1") =>
      rec({ path: "/api/auth/get-session", body: { session: { id, userId } } });
    const base = [cookieSession(S1)];
    expect(run(base, [cookieSession(S2)]).status).toBe(0);
    expect(run(base, [cookieSession("short")]).stderr).toMatch(/session\.id/);
    expect(run(base, [cookieSession(S2, "u2")]).status).toBe(1);
  });

  it("인증 응답의 세션 토큰, 세션 id, IdP code, 만료 초는 정규화한다", () => {
    const email = (token: string) =>
      rec({
        method: "POST",
        path: "/api/auth/sign-in/email",
        body: { token },
        sessionTokenInDb: true,
      });
    const callback = (code: string) =>
      rec({ path: `/api/auth/callback/local-oidc?code=${code}&state=x` });
    const token = (expires: number) =>
      rec({
        method: "POST",
        path: "/api/auth/device/token",
        body: { access_token: "t", expires_in: expires },
        sessionTokenInDb: true,
      });
    const r = run(
      [email("t1"), session("t1", S1), callback("c".repeat(43)), token(604799)],
      [email("t2"), session("t2", S2), callback("d".repeat(43)), token(604800)],
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  fails(
    "get-session 토큰이 DB 값과 다름",
    [session("t1", S1)],
    [session("t2", S2, false)],
    /session\.token/,
  );
  fails(
    "세션 id 형식이 다름",
    [session("t1", S1)],
    [session("t2", "short")],
    /session\.id/,
  );
  fails(
    "device/token 만료 초가 범위 밖",
    [
      rec({
        path: "/api/auth/device/token",
        body: { expires_in: 604799 },
      }),
    ],
    [
      rec({
        path: "/api/auth/device/token",
        body: { expires_in: 86400 },
      }),
    ],
    /expires_in/,
  );

  it("approve/deny 요청의 userCode는 발급한 user_code 번호로 비교한다", () => {
    const approve = (user: string) =>
      rec({
        method: "POST",
        path: "/api/auth/device/approve",
        requestBody: { userCode: user },
      });
    const ok = run(
      [...device(D1, "ABCD2345"), approve("ABCD2345")],
      [...device(D2, "WXYZ6789"), approve("WXYZ6789")],
    );
    expect(ok.stderr).toBe("");
    expect(ok.status).toBe(0);
    const bad = run(
      [...device(D1, "ABCD2345"), approve("ABCD2345")],
      [...device(D2, "WXYZ6789"), approve("OTHER234")],
    );
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/userCode/);
  });

  it("같은 경합 묶음은 순서와 무관하게 비교한다", () => {
    const race = (status: number) =>
      rec({
        method: "POST",
        path: "/api/auth/device/token",
        requestHeaders: { "x-ax-test-race": "device-token" },
        status,
        body: { status },
      });
    const r = run([race(200), race(400)], [race(400), race(200)]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const bad = run([race(200), race(400)], [race(400), race(400)]);
    expect(bad.status).toBe(1);
  });

  it("인증 경로 밖의 state 필드는 값이 다르면 실패한다", () => {
    const r = run(
      [rec({ body: { state: "A".repeat(32) } })],
      [rec({ body: { state: "B".repeat(32) } })],
    );
    expect(r.status).toBe(1);
  });
});
