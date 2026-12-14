// Better Auth 1.7.7 레이트리밋 규칙표를 만든다. Rust ax-auth의 tests/rate_limit.rs가 읽는다.
// 사용법:
//   pnpm exec tsx scripts/ratelimit-vectors.mjs
// 프로젝트 설정(packages/server/auth/auth.ts의 rateLimit, 플러그인)을 그대로 불러와 메모리 어댑터로
// 바꾼 인스턴스를 만들고, 경로마다 429가 나올 때까지 요청해 실제 window와 max를 잰다.
// 요청은 PUT이라 라우트에 닿지 않고 404로 끝난다. 레이트리밋은 라우팅 전에 모든 요청에 적용된다.
// DB, 외부 네트워크, 실제 secret을 쓰지 않는다.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const out = fileURLToPath(
  new URL(
    "../crates/auth/tests/fixtures/ratelimit-vectors.json",
    import.meta.url,
  ),
);

process.env.APP_PROFILE = "test";
process.env.DATABASE_URL = "postgres://unused:unused@127.0.0.1:1/unused";
// OIDC discovery는 닿지 않는 로컬 주소로 보내 외부 요청을 만들지 않는다.
process.env.OIDC_ISSUER = "http://127.0.0.1:1/default";
process.env.BETTER_AUTH_SECRET =
  "ratelimit-vectors-test-only-secret-0123456789";

const { auth } = await import("../packages/server/auth/auth.ts");
const { betterAuth } = await import("better-auth");
const { memoryAdapter } = await import("better-auth/adapters/memory");

const probeAuth = betterAuth({
  ...auth.options,
  database: memoryAdapter({}),
  logger: { level: "error" },
});

const paths = [
  "/sign-in/username",
  "/sign-in/username/",
  "/sign-in/email",
  "/sign-in/social",
  "/sign-up/email",
  "/sign-out",
  "/get-session",
  "/callback/local-oidc",
  "/device/code",
  "/device",
  "/device/token",
  "/device/approve",
  "/device/deny",
  "/change-password",
  "/change-email",
  "/forget-password",
  "/forget-password/x",
  "/request-password-reset",
  "/send-verification-email",
  "/ok",
  "/unknown",
];

let response;
const probes = [];
for (const [index, path] of paths.entries()) {
  const ip = `198.51.100.${index + 1}`;
  let found;
  for (let n = 1; n <= 1000 && !found; n++) {
    const res = await probeAuth.handler(
      new Request(`${auth.options.baseURL}/api/auth${path}`, {
        method: "PUT",
        headers: { "x-forwarded-for": ip },
      }),
    );
    if (res.status !== 429) continue;
    found = {
      path,
      window: Number(res.headers.get("x-retry-after")),
      max: n - 1,
    };
    response ??= {
      status: res.status,
      contentType: res.headers.get("content-type"),
      body: await res.text(),
    };
  }
  if (!found) throw new Error(`${path}: 1000번 요청까지 429가 없다`);
  probes.push(found);
}

const { window, max, customRules } = auth.options.rateLimit;
const vectors = {
  note: "scripts/ratelimit-vectors.mjs가 Better Auth 레이트리밋을 직접 호출해 만든 값이다.",
  betterAuthVersion: (await probeAuth.$context).version,
  config: { window, max, customRules },
  pluginRules: auth.options.plugins
    .filter((plugin) => plugin.rateLimit)
    .map((plugin) => ({
      id: plugin.id,
      rules: plugin.rateLimit.map(({ window, max }) => ({ window, max })),
    })),
  response,
  probes,
};
writeFileSync(out, JSON.stringify(vectors, null, 2) + "\n");
console.log(`${probes.length}개 경로를 ${out}에 썼다`);
