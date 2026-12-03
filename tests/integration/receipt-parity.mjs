// 격리된 test 프로필에서 같은 DB를 사용하는 두 HTTP 구현을 대조한다.
import assert from "node:assert/strict";

const {
  APP_PROFILE,
  APP_ORIGIN,
  LOCAL_FIXTURE_PASSWORD,
  LEGACY_ORIGIN,
  PORTAL_ORIGIN,
} = process.env;
if (
  APP_PROFILE !== "test" ||
  !APP_ORIGIN ||
  !LOCAL_FIXTURE_PASSWORD ||
  !LEGACY_ORIGIN ||
  !PORTAL_ORIGIN
)
  throw Error("격리 DB와 두 테스트 서버 주소가 필요합니다.");

for (const name of [null, "hr-admin", "purchase-buyer"]) {
  let cookie;
  try {
    if (name) {
      const login = await fetch(
        new URL("/api/auth/sign-in/username", LEGACY_ORIGIN),
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: APP_ORIGIN },
          body: JSON.stringify({
            username: name,
            password: LOCAL_FIXTURE_PASSWORD,
          }),
        },
      );
      assert.equal(login.status, 200);
      cookie = login.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
      assert.ok(cookie);
    }
    for (const query of [
      "",
      "?page=2",
      "?page=0",
      "?page=100001",
      "?page=abc",
    ]) {
      const route = "/api/purchase-receipts" + query;
      const responses = await Promise.all(
        [LEGACY_ORIGIN, PORTAL_ORIGIN].map((origin) =>
          fetch(new URL(route, origin), {
            headers: cookie ? { Cookie: cookie } : {},
          }),
        ),
      );
      const expected = !name
        ? 401
        : ["?page=0", "?page=100001", "?page=abc"].includes(query)
          ? 422
          : name === "hr-admin"
            ? 403
            : 200;
      for (const response of responses) assert.equal(response.status, expected);
      const bodies = await Promise.all(responses.map((r) => r.json()));
      for (const body of bodies) {
        if (expected !== 200) {
          assert.ok(body.correlationId);
          delete body.correlationId;
        }
      }
      assert.deepEqual(bodies[1], bodies[0]);
      if (expected === 200 && !query)
        assert.ok(
          bodies[0].rows.length,
          "입고 시나리오로 실제 테스트 행을 준비하세요.",
        );
      console.log(
        name ?? "미인증",
        route,
        expected,
        expected === 200 ? bodies[0].rows.length : bodies[0].code,
      );
    }
  } finally {
    if (cookie) {
      const logout = await fetch(new URL("/api/auth/sign-out", LEGACY_ORIGIN), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: APP_ORIGIN,
        },
        body: "{}",
      });
      assert.equal(logout.status, 200);
    }
  }
}
