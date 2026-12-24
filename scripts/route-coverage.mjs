// tests/api/route-baseline.json과 ax-server의 경로, 메서드를 양방향으로 대조한다.
// api/ws: packages/api-client/openapi.json(pnpm api:check가 ax-server와 일치를 보장).
// auth: ax-auth는 /api/auth/* 하나로 받아 표로 나누므로 crates/auth/src/routes/mod.rs의 route 표와 비교한다.
// internal: Caddy가 404로 막는 경로라 대상이 아니다.
import { readFileSync } from "node:fs";

const baseline = JSON.parse(
  readFileSync("tests/api/route-baseline.json", "utf8"),
);
const openapi = JSON.parse(
  readFileSync("packages/api-client/openapi.json", "utf8"),
);
const table = readFileSync("crates/auth/src/routes/mod.rs", "utf8");
const actual = new Set();
for (const [, path, guard] of table.matchAll(
  /"(\/[\w/-]+)" if ([\w |]+) => Endpoint::/g,
)) {
  if (/\bget\b/.test(guard)) actual.add(`GET /api/auth${path}`);
  // get-session은 POST를 명시적으로 405로 거부한다.
  if (/\bpost\b/.test(guard) && path !== "/get-session")
    actual.add(`POST /api/auth${path}`);
}
// /callback/{id}는 GET, POST를 받는다(route 표의 기본 분기).
if (/strip_prefix\("\/callback\/"\)/.test(table)) {
  actual.add("GET /api/auth/callback/local-oidc");
  actual.add("POST /api/auth/callback/local-oidc");
}
for (const [path, operations] of Object.entries(openapi.paths)) {
  for (const key of Object.keys(operations)) {
    if (!/^(get|post|put|patch|delete|head|options|trace)$/.test(key)) continue;
    actual.add(`${key.toUpperCase()} ${path}`);
  }
}
const expected = new Set();
for (const { path, methods, kind } of baseline) {
  if (kind === "internal") continue;
  for (const method of methods) expected.add(`${method} ${path}`);
}
const missing = [...expected].filter((key) => !actual.has(key));
const unlisted = [...actual].filter((key) => !expected.has(key));
if (missing.length)
  console.error("ax-server에 없는 경로:\n" + missing.join("\n"));
if (unlisted.length)
  console.error("기준표에 없는 경로:\n" + unlisted.join("\n"));
if (missing.length || unlisted.length) process.exit(1);
console.log(`route-coverage ${baseline.length}개 경로 누락 0`);
