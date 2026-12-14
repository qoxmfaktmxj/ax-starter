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

  it("인증 경로 밖의 state 필드는 값이 다르면 실패한다", () => {
    const r = run(
      [rec({ body: { state: "A".repeat(32) } })],
      [rec({ body: { state: "B".repeat(32) } })],
    );
    expect(r.status).toBe(1);
  });
});
