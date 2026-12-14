// TS seed(scripts/seed.ts, seed-business.ts)와 Rust `ax-server seed [--business]`가 같은 행을 만드는지 비교한다.
// 사용법: AX_SERVER_BIN=<ax-server 실행 파일> node scripts/seed-diff.mjs
// 환경: AX_DIFF_ADMIN_URL(기본 postgres://ax:ax@127.0.0.1:54316/postgres, 로컬 호스트만 허용),
//       AX_DIFF_PROFILE(기본 test), LOCAL_FIXTURE_PASSWORD(없으면 compose 시험 값).
// 비교 제외: 비밀번호 해시(salt가 무작위, 각 해시가 fixture 비밀번호로 검증되는지만 확인),
// 시각 열(값 대신 null 여부), 무작위 uuid 열(값 대신 null 여부). 비밀번호와 해시는 출력하지 않는다.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { verifyPassword } from "better-auth/crypto";
import pg from "pg";

const rustBin = process.env.AX_SERVER_BIN;
if (!rustBin) {
  console.error("AX_SERVER_BIN에 ax-server 실행 파일 경로를 지정하세요.");
  process.exit(2);
}
const adminUrl = new URL(
  process.env.AX_DIFF_ADMIN_URL ?? "postgres://ax:ax@127.0.0.1:54316/postgres",
);
if (!["127.0.0.1", "localhost", "[::1]"].includes(adminUrl.hostname)) {
  console.error("격리 검사는 로컬 호스트 PostgreSQL에서만 실행합니다.");
  process.exit(2);
}
const profile = process.env.AX_DIFF_PROFILE ?? "test";
const fixturePassword =
  process.env.LOCAL_FIXTURE_PASSWORD ?? "local-fixture-pass-2026";

// 값이 매번 달라지는 uuid 열(기본값 gen_random_uuid()로 생성되거나 그것을 가리키는 열).
const randomUuidColumns = new Set([
  "approval_policy_versions.id",
  "approval_policy_steps.version_id",
  "approval_policies.version_id",
  "purchase_items.id",
  "purchase_suppliers.id",
  "finance_accounts.id",
  "payroll_profiles.id",
]);

const suffix = randomBytes(4).toString("hex");
const created = [];
const dbUrl = (name) => {
  const url = new URL(adminUrl);
  url.pathname = "/" + name;
  return url.toString();
};
const admin = new pg.Client({ connectionString: adminUrl.toString() });

function run(command, args, databaseUrl) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      APP_PROFILE: profile,
      LOCAL_FIXTURE_PASSWORD: fixturePassword,
    },
  });
  return result.status ?? 1;
}
const rust = (databaseUrl, ...args) => run(rustBin, args, databaseUrl);
const ts = (databaseUrl, script) =>
  run(process.execPath, ["--import", "tsx", script], databaseUrl);

async function freshDb(tag) {
  const name = `ax_seeddiff_${suffix}_${tag}`;
  await admin.query(`CREATE DATABASE ${name}`);
  created.push(name);
  const url = dbUrl(name);
  if (rust(url, "migrate") !== 0) throw new Error(`${tag}: migrate 실패`);
  return url;
}

async function withClient(url, fn) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

// 테이블별 행 수와 정규화한 행 목록.
async function snapshot(url) {
  return withClient(url, async (client) => {
    const tables = (
      await client.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
      )
    ).rows.map((row) => row.table_name);
    const result = {};
    for (const table of tables) {
      const types = new Map(
        (
          await client.query(
            `SELECT column_name, data_type FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = $1`,
            [table],
          )
        ).rows.map((row) => [row.column_name, row.data_type]),
      );
      const rows = (
        await client.query(`SELECT to_jsonb(t) AS j FROM "${table}" t`)
      ).rows.map(({ j }) => {
        const out = {};
        for (const [column, value] of Object.entries(j)) {
          if (table === "account" && column === "password") continue;
          const loose =
            String(types.get(column)).startsWith("timestamp") ||
            randomUuidColumns.has(`${table}.${column}`);
          out[column] = loose ? value === null : value;
        }
        return JSON.stringify(out);
      });
      result[table] = rows.sort();
    }
    return result;
  });
}

async function credentialHashes(url) {
  return withClient(
    url,
    async (client) =>
      (
        await client.query(
          `SELECT id, password FROM account WHERE provider_id = 'credential' ORDER BY id`,
        )
      ).rows,
  );
}

// 해시 값을 출력하지 않고 비교하기 위한 요약.
const digest = (rows) =>
  createHash("sha256")
    .update(rows.map((row) => `${row.id}:${row.password}`).join("\n"))
    .digest("hex");

async function allVerify(url) {
  const rows = await credentialHashes(url);
  if (!rows.length) return false;
  for (const row of rows) {
    if (
      !(await verifyPassword({ hash: row.password, password: fixturePassword }))
    )
      return false;
  }
  return true;
}

let differences = 0;
const report = (label, ok, detail = "") => {
  if (!ok) differences += 1;
  console.log(`${ok ? "OK  " : "DIFF"} ${label}${detail ? " " + detail : ""}`);
};

function compare(label, a, b) {
  let tablesDiff = 0;
  let rowsTotal = 0;
  for (const table of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const left = a[table] ?? [];
    const right = b[table] ?? [];
    rowsTotal += left.length;
    const same =
      left.length === right.length && left.every((row, i) => row === right[i]);
    if (!same) {
      tablesDiff += 1;
      differences += 1;
      console.log(
        `DIFF ${label} ${table}: ts=${left.length}행 rust=${right.length}행`,
      );
      const rightSet = new Set(right);
      const sample = left.filter((row) => !rightSet.has(row)).slice(0, 2);
      for (const row of sample) console.log(`     ts에만: ${row}`);
      const leftSet = new Set(left);
      for (const row of right.filter((r) => !leftSet.has(r)).slice(0, 2))
        console.log(`     rust에만: ${row}`);
    }
  }
  console.log(
    `${tablesDiff ? "DIFF" : "OK  "} ${label}: 테이블 ${Object.keys(a).length}개, 총 ${rowsTotal}행, 다른 테이블 ${tablesDiff}개`,
  );
}

try {
  await admin.connect();

  // A. 빈 DB에 seed. TS seed는 업무 fixture까지 포함한다.
  const tsA = await freshDb("ts_a");
  const rsA = await freshDb("rs_a");
  report("A TS seed 종료 코드 0", ts(tsA, "scripts/seed.ts") === 0);
  report("A Rust seed 종료 코드 0", rust(rsA, "seed") === 0);
  compare("A seed", await snapshot(tsA), await snapshot(rsA));
  report("A TS 해시가 fixture 비밀번호로 검증", await allVerify(tsA));
  report("A Rust 해시가 fixture 비밀번호로 검증", await allVerify(rsA));

  // B. seed 뒤 업무 fixture(--business). 기존 계정과 비밀번호는 바뀌지 않아야 한다.
  const tsB = await freshDb("ts_b");
  const rsB = await freshDb("rs_b");
  ts(tsB, "scripts/seed.ts");
  rust(rsB, "seed");
  const tsBefore = digest(await credentialHashes(tsB));
  const rsBefore = digest(await credentialHashes(rsB));
  report(
    "B TS seed:business 종료 코드 0",
    ts(tsB, "scripts/seed-business.ts") === 0,
  );
  report(
    "B Rust seed --business 종료 코드 0",
    rust(rsB, "seed", "--business") === 0,
  );
  report(
    "B TS 계정/비밀번호 불변",
    digest(await credentialHashes(tsB)) === tsBefore,
  );
  report(
    "B Rust 계정/비밀번호 불변",
    digest(await credentialHashes(rsB)) === rsBefore,
  );
  compare("B seed + business", await snapshot(tsB), await snapshot(rsB));
  report("B Rust 해시가 fixture 비밀번호로 검증", await allVerify(rsB));

  // C. 기본 시드 없는 DB의 --business는 둘 다 실패하고 아무 행도 만들지 않는다.
  const tsC = await freshDb("ts_c");
  const rsC = await freshDb("rs_c");
  report("C TS seed:business 실패", ts(tsC, "scripts/seed-business.ts") !== 0);
  report("C Rust seed --business 실패", rust(rsC, "seed", "--business") !== 0);
  compare(
    "C 기본 시드 없는 business",
    await snapshot(tsC),
    await snapshot(rsC),
  );

  console.log(`프로필 ${profile}, 차이 ${differences}건`);
} finally {
  for (const name of created) {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  }
  await admin.end();
}
process.exit(differences ? 1 : 0);
