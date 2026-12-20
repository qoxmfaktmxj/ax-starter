// tests/api/route-baseline.json의 경로와 메서드가 ax-server에 모두 있는지 검사한다(Task 10.1).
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
const authMethods = new Map();
for (const [, path, guard] of table.matchAll(
  /"(\/[\w/-]+)" if ([\w |]+) => Endpoint::/g,
)) {
  const methods = [];
  if (/\bget\b/.test(guard)) methods.push("GET");
  if (/\bpost\b/.test(guard)) methods.push("POST");
  authMethods.set("/api/auth" + path, methods);
}
// /callback/{id}는 GET, POST를 받는다(route 표의 기본 분기).
const callback = /strip_prefix\("\/callback\/"\)/.test(table);

const missing = [];
for (const { path, methods, kind } of baseline) {
  if (kind === "internal") continue;
  for (const method of methods) {
    const ok =
      kind === "auth"
        ? (authMethods.get(path)?.includes(method) ??
          (callback &&
            /^\/api\/auth\/callback\/[^/]+$/.test(path) &&
            ["GET", "POST"].includes(method)))
        : Boolean(openapi.paths[path]?.[method.toLowerCase()]);
    if (!ok) missing.push(`${method} ${path} (${kind})`);
  }
}
if (missing.length) {
  console.error("ax-server에 없는 경로:\n" + missing.join("\n"));
  process.exit(1);
}
console.log(`route-coverage ${baseline.length}개 경로 누락 0`);
