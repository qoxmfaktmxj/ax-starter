// apps/web/app의 화면(page.tsx) 경로가 모두 포털 라우트 표(apps/web-portal/main.tsx)에 있는지 검사한다(Task 10.2).
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const root = "apps/web/app";
function* pages(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) {
      if (item.name !== "api" && item.name !== ".next") yield* pages(path);
    } else if (item.name === "page.tsx")
      yield "/" + relative(root, dir).replaceAll("\\", "/");
  }
}

const portal = new Set(
  [
    ...readFileSync("apps/web-portal/main.tsx", "utf8").matchAll(
      /^\s*"(\/[\w-]*)": lazy\(/gm,
    ),
  ].map((m) => m[1]),
);
// Caddy는 @portal path 목록에 있는 경로만 포털 진입 HTML로 응답한다.
const caddy = new Set(
  readFileSync("deploy/caddy/Caddyfile", "utf8")
    .match(/@portal path (.+)/)[1]
    .trim()
    .split(/\s+/),
);
const expected = [...pages(root)];
const missing = [
  ...expected.filter((p) => !portal.has(p)),
  ...[...portal]
    .filter((p) => !caddy.has(p))
    .map((p) => p + " (Caddy @portal)"),
];
if (missing.length) {
  console.error("포털 라우트 표에 없는 화면:\n" + missing.join("\n"));
  process.exit(1);
}
console.log(`portal-routes ${expected.length}개 화면 누락 0`);
