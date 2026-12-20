// caddy adapt 결과에서 /api 경로 처리 순서를 검사한다.
// 1. /api/internal/* 404 handle이 /api/* handle보다 앞에 있다.
// 2. /api/* 안의 reverse_proxy는 api:8081(rust) 하나뿐이다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

// compose.override.yaml portal과 같은 이미지
const image =
  "caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d";
const caddyfile = resolve(process.argv[2] ?? "deploy/caddy/Caddyfile");
const config = JSON.parse(
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--mount",
      `type=bind,source=${caddyfile},target=/etc/caddy/Caddyfile,readonly`,
      image,
      "caddy",
      "adapt",
      "--config",
      "/etc/caddy/Caddyfile",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ),
);
const routes = config.apps.http.servers.srv0.routes;
const position = (path) =>
  routes.findIndex((route) =>
    route.match?.some((matcher) => matcher.path?.includes(path)),
  );

// 경로 handle 안의 handler를 처리 순서대로 펼친다. match는 handler를 감싼 route의 조건이다.
function handlers(route, match = route.match) {
  return route.handle.flatMap((handler) =>
    handler.handler === "subroute"
      ? handler.routes.flatMap((inner) => handlers(inner, inner.match))
      : [{ ...handler, match }],
  );
}

const internal = position("/api/internal/*");
const api = position("/api/*");
assert.ok(internal >= 0, "/api/internal/* handle이 없습니다");
assert.ok(api >= 0, "/api/* handle이 없습니다");
assert.ok(
  internal < api,
  "/api/internal/* 404 handle이 /api/* handle보다 앞에 있어야 합니다",
);
assert.deepEqual(
  handlers(routes[internal]).map(({ handler, status_code }) => ({
    handler,
    status_code,
  })),
  [{ handler: "static_response", status_code: 404 }],
  "/api/internal/*는 404만 응답해야 합니다",
);

const upstream = (handler) =>
  Object.entries(handler.headers?.response?.set ?? {}).find(
    ([name]) => name.toLowerCase() === "x-ax-upstream",
  )?.[1]?.[0];
const proxies = handlers(routes[api]).filter(
  (handler) => handler.handler === "reverse_proxy",
);
// Task 10.1부터 /api/*는 조건 없이 ax-server 하나로 보낸다.
assert.deepEqual(
  proxies.map((proxy) => [
    upstream(proxy),
    proxy.upstreams[0].dial,
    proxy.match,
  ]),
  [["rust", "api:8081", undefined]],
  "/api/*는 api:8081 하나로만 보내야 합니다",
);
console.log("caddy-order PASS /api/* -> api:8081");
