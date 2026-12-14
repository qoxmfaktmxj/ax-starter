import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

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

  it("/api/me permissions는 집합으로 비교하고 다른 배열은 순서를 본다", () => {
    const me = (permissions: string[], other: string[] = ["a", "b"]) =>
      rec({ path: "/api/me", body: { permissions, other } });
    const r = run(
      [me(["emp.read", "audit.read"])],
      [me(["audit.read", "emp.read"])],
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const missing = run([me(["emp.read", "audit.read"])], [me(["emp.read"])]);
    expect(missing.status).toBe(1);
    const otherOrder = run([me(["x"], ["a", "b"])], [me(["x"], ["b", "a"])]);
    expect(otherOrder.status).toBe(1);
    const elsewhere = run(
      [rec({ body: { permissions: ["a", "b"] } })],
      [rec({ body: { permissions: ["b", "a"] } })],
    );
    expect(elsewhere.status).toBe(1);
  });

  it("인증 경로 밖의 state 필드는 값이 다르면 실패한다", () => {
    const r = run(
      [rec({ body: { state: "A".repeat(32) } })],
      [rec({ body: { state: "B".repeat(32) } })],
    );
    expect(r.status).toBe(1);
  });
});
