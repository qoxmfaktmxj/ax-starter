// Better Auth 1.7.7 호환 시험 벡터를 만든다. Rust ax-auth의 tests/vectors.rs가 읽는다.
// 사용법:
//   node scripts/auth-vectors.mjs          격리 Next 인스턴스에서 벡터를 다시 만든다(Docker 필요).
//   node scripts/auth-vectors.mjs --check  Rust password::hash 결과를 TS verifyPassword로 검사한다(cargo 필요).
// secret과 비밀번호는 이 스크립트가 만든 시험 전용 값이다. 실제 secret이나 fixture 계정 비밀번호를 쓰지 않는다.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import pg from "pg";

const fixturePath = "crates/auth/tests/fixtures/auth-vectors.json";
const betterAuthVersion = JSON.parse(
  readFileSync("node_modules/better-auth/package.json", "utf8"),
).version;

// 해시 벡터용 비밀번호. 한글, NFKC 대상, 128자를 포함한다.
const vectorPasswords = [
  { label: "ascii", password: "vector-ascii-Pass-2026!" },
  { label: "hangul", password: "벡터시험용비밀번호-가나다라" },
  // 전각 문자, 원 숫자, 합자, 단위 기호, 옹스트롬 기호(U+212B)는 NFKC에서 바뀐다.
  // 편집기의 NFC 정규화에 바뀌지 않게 정규화 대상 문자는 코드 포인트로 쓴다.
  {
    label: "nfkc",
    password: "ｖｅｃｔｏｒ①ﬁ㎏" + String.fromCodePoint(0x212b),
  },
  // 첫가끝 자모(NFD)는 NFKC에서 완성형 한글로 합쳐진다.
  {
    label: "nfd-hangul",
    password: String.fromCodePoint(
      0x1100,
      0x1161,
      0x11a8,
      0x1112,
      0x1161,
      0x11ab,
    ),
  },
  { label: "max-128", password: "vector-128-" + "x".repeat(117) },
];

// better-call은 better-auth의 의존성이다. better-auth가 쓰는 판을 그대로 불러온다.
const betterCall = await import(
  pathToFileURL(
    createRequire(fileURLToPath(import.meta.resolve("better-auth"))).resolve(
      "better-call",
    ),
  ).href
);

// better-call serializeSignedCookie가 만드는 쿠키 값(URL 인코딩된 상태).
async function signedRaw(value, secret) {
  const cookie = await betterCall.serializeSignedCookie("k", value, secret);
  return cookie.slice("k=".length);
}

// better-call getSignedCookie 결과. 서명이 틀리면 false, 형식이 틀리면 null이고 둘 다 null로 남긴다.
async function verifiedValue(raw, secret) {
  const ctx = await betterCall.createInternalContext(
    { headers: new Headers({ cookie: `k=${raw}` }) },
    { options: {}, path: "/" },
  );
  return (await ctx.getSignedCookie("k", secret)) || null;
}

// 쿠키 서명과 검증의 경계 사례. 기대값은 better-call이 직접 계산한다.
async function cookieCases(secret, otherSecret) {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const signValues = ["plain-token", "a b/~*'()!+=,%", "한글값", "a.b", ""];
  const sign = [];
  for (const value of signValues)
    sign.push({ value, raw: await signedRaw(value, secret) });

  const base = "vector-base-token";
  const baseRaw = await signedRaw(base, secret);
  const signature = decodeURIComponent(baseRaw).slice(base.length + 1);
  // 마지막 문자의 하위 2비트는 atob가 무시한다.
  const trailing =
    signature.slice(0, 42) +
    alphabet[alphabet.indexOf(signature[42]) ^ 1] +
    "=";
  const flipped =
    signature.slice(0, 5) +
    alphabet[(alphabet.indexOf(signature[5]) + 1) % 64] +
    signature.slice(6);
  const unencoded = async (value) =>
    decodeURIComponent(await signedRaw(value, secret));
  const raws = [
    ...sign.map((entry) => [`signed:${entry.value}`, entry.raw]),
    ["decoded", decodeURIComponent(baseRaw)],
    ["tampered-value", "X" + baseRaw.slice(1)],
    ["tampered-signature", `${base}.${encodeURIComponent(flipped)}`],
    ["trailing-bits", `${base}.${encodeURIComponent(trailing)}`],
    ["other-secret", await signedRaw(base, otherSecret)],
    ["no-dot", base],
    [
      "short-signature",
      `${base}.${encodeURIComponent(signature.slice(0, 43))}`,
    ],
    ["empty-value", `.${encodeURIComponent(signature)}`],
    ["bad-percent", await unencoded("ab%zz")],
    ["bad-utf8-percent", await unencoded("ab%C3")],
    ["bad-percent-signature", `${baseRaw}%zz`],
  ];
  const verify = [];
  for (const [label, raw] of raws)
    verify.push({ label, raw, value: await verifiedValue(raw, secret) });
  return { sign, verify };
}

function run(exe, args, options = {}) {
  const result = spawnSync(exe, args, {
    stdio: "inherit",
    encoding: "utf8",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${exe} ${args.join(" ")} 실패(${result.status})`);
  return result.stdout?.trim();
}

async function check() {
  const out = join(
    mkdtempSync(join(tmpdir(), "ax-auth-vectors-")),
    "rust.json",
  );
  try {
    run(
      "cargo",
      [
        "test",
        "-p",
        "ax-auth",
        "--test",
        "vectors",
        "rust_hashes",
        "--",
        "--exact",
      ],
      { env: { ...process.env, AX_AUTH_VECTORS_OUT: out } },
    );
    const rust = JSON.parse(readFileSync(out, "utf8"));
    if (rust.length !== vectorPasswords.length)
      throw new Error(`Rust 해시 개수가 다르다: ${rust.length}`);
    for (const { label, password, hash } of rust) {
      if (!(await verifyPassword({ hash, password })))
        throw new Error(`${label}: TS verifyPassword가 Rust 해시를 거부했다`);
      if (await verifyPassword({ hash, password: password + "x" }))
        throw new Error(`${label}: 다른 비밀번호가 통과했다`);
    }
    console.log(`Rust 해시 ${rust.length}개를 TS verifyPassword로 확인했다`);
  } finally {
    rmSync(join(out, ".."), { recursive: true, force: true });
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseSetCookie(header) {
  const [pair, ...attrs] = header.split(";").map((part) => part.trim());
  const eq = pair.indexOf("=");
  return {
    name: pair.slice(0, eq),
    rawValue: pair.slice(eq + 1),
    attributes: attrs,
  };
}

async function generate() {
  const secret = `vector-test-${randomBytes(32).toString("hex")}`;
  const otherSecret = `vector-other-${randomBytes(32).toString("hex")}`;
  const loginPassword = `vector-login-${randomBytes(8).toString("hex")}`;
  const project = `ax-auth-vectors-${randomBytes(4).toString("hex")}`;
  const work = mkdtempSync(join(tmpdir(), "ax-auth-vectors-"));
  const override = join(work, "ports.yaml");
  writeFileSync(
    override,
    [
      "services:",
      "  test-db:",
      "    ports: ['127.0.0.1::5432']",
      "  test-oidc:",
      "    ports: ['127.0.0.1::8080']",
      "",
    ].join("\n"),
  );
  const compose = [
    "compose",
    "-p",
    project,
    "-f",
    "compose.yaml",
    "-f",
    override,
    "--profile",
    "test",
  ];
  const dc = (...args) => run("docker", [...compose, ...args]);
  const port = (service, inner) =>
    run("docker", [...compose, "port", service, inner], {
      stdio: ["ignore", "pipe", "inherit"],
    })
      .split(":")
      .pop();
  // next dev는 next-env.d.ts를 바꾸고 AGENTS.md를 만든다. 끝나면 되돌린다.
  const nextEnvPath = "apps/web/next-env.d.ts";
  const nextEnv = readFileSync(nextEnvPath, "utf8");
  const agentsPath = "apps/web/AGENTS.md";
  const hadAgents = existsSync(agentsPath);
  let next;
  try {
    dc("up", "-d", "--wait", "test-db", "test-oidc");
    const databaseUrl = `postgres://ax:ax@127.0.0.1:${port("test-db", "5432")}/ax_e2e`;
    const issuer = `http://127.0.0.1:${port("test-oidc", "8080")}/default`;
    const env = {
      ...process.env,
      APP_PROFILE: "test",
      DATABASE_URL: databaseUrl,
      BETTER_AUTH_SECRET: secret,
      OIDC_ISSUER: issuer,
      OIDC_CLIENT_ID: "ax-starter",
      NEXT_TELEMETRY_DISABLED: "1",
    };
    delete env.BETTER_AUTH_SECRETS;
    delete env.AUTH_SECRET;
    delete env.OIDC_CLIENT_SECRET;
    run(process.execPath, ["--import", "tsx", "scripts/migrate.ts"], { env });

    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      await client.query(
        `insert into "user" (id, name, email, username, display_username)
         values ('vector-user', 'vector-user', 'vector-user@vector.example.invalid', 'vector-user', 'vector-user')`,
      );
      await client.query(
        `insert into account (id, account_id, provider_id, user_id, password, updated_at)
         values ('vector-user-credential', 'vector-user', 'credential', 'vector-user', $1, now())`,
        [await hashPassword(loginPassword)],
      );
    } finally {
      await client.end();
    }

    const webPort = await freePort();
    const origin = `http://127.0.0.1:${webPort}`;
    env.APP_ORIGIN = origin;
    next = spawn(
      process.execPath,
      [
        "node_modules/next/dist/bin/next",
        "dev",
        "apps/web",
        "--port",
        String(webPort),
        "--hostname",
        "127.0.0.1",
      ],
      { env, stdio: ["ignore", "ignore", "inherit"] },
    );
    const deadline = Date.now() + 180_000;
    for (;;) {
      if (next.exitCode !== null) throw new Error("Next가 종료됐다");
      try {
        const res = await fetch(`${origin}/api/auth/get-session`);
        if (res.status === 200) break;
      } catch {
        // 아직 기동 중이다.
      }
      if (Date.now() > deadline) throw new Error("Next 기동 시간 초과");
      await sleep(1000);
    }

    const post = async (path, body) => {
      const res = await fetch(`${origin}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify(body),
        redirect: "manual",
      });
      if (res.status !== 200)
        throw new Error(`${path} 응답 ${res.status}: ${await res.text()}`);
      return { body: await res.json(), cookies: res.headers.getSetCookie() };
    };
    const cookies = [];
    const pick = (kind, setCookies, suffix, value) => {
      const header = setCookies.find((c) =>
        parseSetCookie(c).name.endsWith(suffix),
      );
      if (!header) throw new Error(`${kind}: ${suffix} 쿠키가 없다`);
      cookies.push({
        kind,
        ...parseSetCookie(header),
        value,
        setCookie: header,
      });
    };

    const normal = await post("/sign-in/username", {
      username: "vector-user",
      password: loginPassword,
    });
    pick("session", normal.cookies, ".session_token", normal.body.token);

    const once = await post("/sign-in/username", {
      username: "vector-user",
      password: loginPassword,
      rememberMe: false,
    });
    pick(
      "session-dont-remember",
      once.cookies,
      ".session_token",
      once.body.token,
    );
    pick("dont-remember", once.cookies, ".dont_remember", "true");

    const social = await post("/sign-in/social", {
      provider: "local-oidc",
      callbackURL: "/employees",
    });
    const state = new URL(social.body.url).searchParams.get("state");
    if (!state) throw new Error("OIDC 시작 응답에 state가 없다");
    pick("oidc-state", social.cookies, ".state", state);

    for (const cookie of cookies) {
      if (!decodeURIComponent(cookie.rawValue).startsWith(`${cookie.value}.`))
        throw new Error(`${cookie.kind}: 서명 쿠키 값이 예상 형식이 아니다`);
    }

    const passwords = [];
    for (const { label, password } of vectorPasswords) {
      const hash = await hashPassword(password);
      const normalized = password.normalize("NFKC");
      passwords.push({
        label,
        password,
        length: password.length,
        ...(normalized !== password ? { nfkc: normalized } : {}),
        hash,
      });
    }

    writeFileSync(
      fixturePath,
      JSON.stringify(
        {
          note: "scripts/auth-vectors.mjs가 만든 시험 전용 값이다. secret과 비밀번호는 실제 환경에서 쓰지 않는다.",
          betterAuthVersion,
          secret,
          otherSecret,
          cookies,
          cookieCases: await cookieCases(secret, otherSecret),
          passwords,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(
      `쿠키 ${cookies.length}개, 해시 ${passwords.length}개를 ${fixturePath}에 썼다`,
    );
  } finally {
    if (next && next.exitCode === null) {
      if (process.platform === "win32")
        spawnSync("taskkill", ["/pid", String(next.pid), "/T", "/F"], {
          stdio: "ignore",
        });
      else next.kill("SIGTERM");
    }
    writeFileSync(nextEnvPath, nextEnv);
    if (!hadAgents) rmSync(agentsPath, { force: true });
    spawnSync("docker", [...compose, "down", "--volumes", "--remove-orphans"], {
      stdio: "inherit",
    });
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv.includes("--check")) await check();
else await generate();
