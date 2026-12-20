import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

function configRevision(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
process.env.AX_PORTAL_CONFIG_REV = configRevision("deploy/caddy/Caddyfile");
process.env.AX_GATEWAY_CONFIG_REV = configRevision(
  "deploy/caddy/private.Caddyfile",
);
const compose = [
  "compose",
  "-p",
  process.env.COMPOSE_PROJECT_NAME ||
    (process.env.AX_PORTAL_HOST ? "ax-private-workspace" : "ax-platform-pilot"),
  "-f",
  "compose.yaml",
  "-f",
  "compose.override.yaml",
];
if (process.env.AX_PORTAL_HOST)
  compose.push("-f", "deploy/compose/private-https.yaml");
if (process.env.AX_BUILD_CA_FILE)
  compose.push("-f", "deploy/compose/build-ca.yaml");
compose.push("--profile", "local");
function run(exe, args, capture = false) {
  const result = spawnSync(exe, args, {
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout?.trim();
}
const dc = (...args) => run("docker", [...compose, ...args]);
const task = process.argv[2];
if (task === "stop") {
  dc("stop");
} else if (task === "dev" || task === "start") {
  run(process.execPath, [process.env.npm_execpath, "run", "build"]);
  dc("config", "--quiet");
  dc("build", "web", "migrate", "export-takeover", "seed", "api", "worker");
  dc("up", "-d", "--wait", "db", "oidc", "groupware-mail");
  dc("run", "--rm", "init-files");
  dc("run", "--rm", "migrate");
  const empty = run(
    "docker",
    [
      ...compose,
      "exec",
      "-T",
      "db",
      "psql",
      "-XAt",
      "-U",
      "ax",
      "-d",
      "ax_local",
      "-c",
      "select not exists(select from app_users)",
    ],
    true,
  );
  if (empty === "t") dc("run", "--rm", "seed");
  dc(
    "up",
    "-d",
    "--no-build",
    process.env.AX_PORTAL_HOST ? "gateway" : "portal",
    "worker",
  );
  console.log(
    "AX Workspace  " +
      (process.env.AX_PORTAL_HOST
        ? "https://" + process.env.AX_PORTAL_HOST
        : "http://localhost:3190"),
  );
  if (task === "dev")
    run(process.execPath, [
      process.env.npm_execpath,
      "exec",
      "vite",
      "build",
      "--watch",
      "--config",
      "apps/web-portal/vite.config.ts",
    ]);
} else throw Error("start, dev 또는 stop을 지정하세요.");
