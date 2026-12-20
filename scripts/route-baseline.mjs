// apps/web/app/api의 경로와 메서드를 tests/api/route-baseline.json으로 펼친다.
// Next 소스를 지운 뒤에는 이 파일이 경로 기준표다(Task 10.1).
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = "apps/web/app/api";
// Task 10.4에서 Next API 소스를 지웠으므로 기준표는 고정이다. 새 경로는 JSON에 직접 더한다.
if (!existsSync(root)) {
  console.error(
    "apps/web/app/api가 없습니다. tests/api/route-baseline.json은 Task 10.4 이후 고정 기준표입니다.",
  );
  process.exit(1);
}
// 인증 catch-all은 Task 1.3 목록으로 펼친다.
const auth = [
  ["/api/auth/sign-in/username", ["POST"]],
  ["/api/auth/sign-in/email", ["POST"]],
  ["/api/auth/sign-up/email", ["POST"]],
  ["/api/auth/sign-in/social", ["POST"]],
  ["/api/auth/callback/local-oidc", ["GET"]],
  ["/api/auth/sign-out", ["POST"]],
  ["/api/auth/get-session", ["GET"]],
  ["/api/auth/device/code", ["POST"]],
  ["/api/auth/device", ["GET"]],
  ["/api/auth/device/approve", ["POST"]],
  ["/api/auth/device/deny", ["POST"]],
  ["/api/auth/device/token", ["POST"]],
  ["/api/auth/error", ["GET"]],
];

function* walk(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* walk(path);
    else if (item.name === "route.ts") yield path;
  }
}

const routes = [];
for (const file of walk(root)) {
  const dir = relative(root, join(file, "..")).replaceAll("\\", "/");
  const path = ("/api/" + dir).replace(/\[(\w+)\]/g, "{$1}");
  if (path === "/api/auth/[...all]") {
    for (const [p, methods] of auth)
      routes.push({ path: p, methods, kind: "auth" });
    continue;
  }
  const source = readFileSync(file, "utf8");
  const methods = [
    ...source.matchAll(
      /export (?:async function|const) (GET|POST|PUT|PATCH|DELETE)\b/g,
    ),
  ]
    .map((m) => m[1])
    .sort();
  if (!methods.length) throw Error(file + ": 메서드를 찾지 못했습니다.");
  const kind = path.startsWith("/api/internal/") ? "internal" : "api";
  routes.push({ path, methods, kind });
}
// 채팅 WS는 Next가 아니라 Node Worker 게이트웨이였고 Task 3.6부터 ax-server가 처리한다.
routes.push({ path: "/api/chat/live", methods: ["GET"], kind: "ws" });
routes.sort((a, b) => a.path.localeCompare(b.path));
writeFileSync(
  "tests/api/route-baseline.json",
  JSON.stringify(routes, null, 2) + "\n",
);
console.log(`route-baseline ${routes.length}개 경로`);
