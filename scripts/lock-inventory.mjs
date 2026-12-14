// TS advisory lock 목록과 Rust `lock::` 호출을 대조한다. 모듈을 Rust로 옮길 때마다 실행한다.
// 사용법: node scripts/lock-inventory.mjs [--root <저장소 경로>]   (--root는 tests/unit/lock-inventory.test.ts가 가상 저장소에 쓴다)
//
// 1. TS: packages/server, apps 아래 .ts 파일(시험 제외)에서 `pg_advisory*` 호출을 모두 찾아 파일:줄, 종류, 키 식을 출력한다.
//    키 식이 변수(SHA-256 키)면 같은 파일의 `const <변수> = createHash("sha256").update(`...`)` 템플릿을 키 식으로 쓴다.
//    `pg_advisory_unlock`은 같은 파일의 잠금을 푸는 짝이라 잠금 수에 넣지 않는다.
// 2. Rust: crates/*/src 아래 .rs 파일에서 주석(`//`, `///`, `/* */`)을 지운 뒤 `lock::<함수>(...)` 호출을 찾아 인자 식과 함께 출력한다.
//    잠금을 잡는 호출(`lock::xact_*`, `lock::session*`, 이름에 unlock이 없는 것)만 대응으로 센다.
//    `lock::sha256_key(...)`는 키 계산일 뿐이라 대응이 아니다. 다만 잠금 호출 인자에 있는 변수가 같은 파일의
//    `let <변수> = lock::sha256_key(<식>)`로 만들어졌으면 그 식도 잠금 호출의 인자로 본다.
// 3. 대조 규칙: TS 잠금마다 "바늘" 문자열을 정한다. 키 식의 문자열 상수 중 가장 긴 것(예: `work-calendar:`,
//    `org.master.hierarchy`, `:employee.batch:`, `export:`)이고, 상수가 없는 actor 잠금은 `actor_id`다(아래 OVERRIDES).
//    Rust 잠금 호출의 인자 식에 그 바늘이 들어 있으면 대응이 있다고 본다. 키 계열 단위 대조라
//    같은 키를 여러 TS 위치에서 잡아도(org.master.hierarchy 2곳) Rust 호출 하나로 충족된다.
//    알려진 한계: 키 계열 단위라 actor 잠금은 커널 `write::authorized_write`의 호출 하나로 한 번 충족된다.
//    `authorized_write`를 거치지 않고 쓰기 트랜잭션을 직접 여는 모듈(예: mail/service.ts:86은 `db.transaction` 안에서
//    `approvalActor(tx, ctx, true)`로 actor 잠금을 잡는다)이 Rust에서 그 잠금을 빠뜨려도 이 스크립트는 잡지 못한다.
//    검토자가 모듈마다 확인한다.
// 4. 실패 조건: TS 잠금을 쓰는 모듈의 API 경로(ROUTES) 중 하나라도 tests/api/upstreams.json에서 "rust"이고
//    (경로가 같거나 한쪽이 다른 쪽의 하위 경로), Rust 대응이 없으면 종료 코드 1이다.
//    ROUTES에 없는 새 TS 잠금은 파일의 모듈 디렉터리 `/api/<모듈>`을 경로로 쓰고 경고를 출력한다.
//    actor 잠금(approvals/service.ts approvalActor)은 모든 쓰기 모듈이 공통 커널로 쓰므로 rust 경로가 하나라도 있으면 검사한다.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const rootArg = process.argv.indexOf("--root");
const root =
  rootArg > 0
    ? `${resolve(process.argv[rootArg + 1])}${sep}`
    : fileURLToPath(new URL("..", import.meta.url));

// TS 잠금 파일 -> 그 잠금에 닿는 모듈의 API 경로(잠금 helper를 부르는 모듈 포함, 2026-12-14 기준 호출 관계).
const ROUTES = {
  "packages/server/approvals/service.ts": ["*"],
  // lockWorkCalendar: attendance/{calendar,national-holidays,schedule,work}, leave/service
  "packages/server/attendance/schedule.ts": ["/api/attendance", "/api/leave"],
  "packages/server/benefits/service.ts": ["/api/benefits"],
  "packages/server/employees/service.ts": ["/api/employees"],
  // 출력 worker(Phase 9). 출력 요청 경로와 함께 옮긴다.
  "packages/server/exports/processor.ts": ["/api/exports"],
  // lockFinanceMonth/assertFinancePostingOpen: assets, finance, manufacturing valuation, payroll, sales tax-invoices
  "packages/server/finance/posting-period.ts": [
    "/api/assets",
    "/api/finance",
    "/api/manufacturing",
    "/api/payroll",
    "/api/sales",
  ],
  "packages/server/maintenance/service.ts": ["/api/maintenance"],
  // lockInventory: finance/settlements, manufacturing/*, purchasing/returns, sales/returns
  "packages/server/manufacturing/service.ts": [
    "/api/finance",
    "/api/manufacturing",
    "/api/purchase-returns",
    "/api/sales",
  ],
  "packages/server/org-master/corporations.ts": ["/api/org-master"],
  "packages/server/org-master/reorganization.ts": ["/api/org-master"],
  "packages/server/org-master/service.ts": ["/api/org-master"],
  "packages/server/recruiting/service.ts": ["/api/recruiting"],
};

// 문자열 상수가 없는 키의 바늘.
const OVERRIDES = { "packages/server/approvals/service.ts": "actor_id" };

function files(dir, ext, skip = () => false) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path, ext, skip));
    else if (path.endsWith(ext) && !skip(path)) out.push(path);
  }
  return out;
}
const rel = (path) => relative(root, path).split(sep).join("/");

// ---------- TS ----------
const tsFiles = [
  ...files(join(root, "packages"), ".ts"),
  ...files(join(root, "apps"), ".ts"),
].filter((path) => !/\.test\.ts$|[\\/]tests?[\\/]/.test(path));

const tsLocks = [];
for (const path of tsFiles) {
  const source = readFileSync(path, "utf8");
  const lines = source.split("\n");
  lines.forEach((line, index) => {
    const call = line.match(/pg_(?:try_)?advisory_\w+/);
    if (!call) return;
    const file = rel(path);
    const kind = call[0];
    let key;
    const text = line.match(/hashtextextended\((.*?),\s*0\)/);
    if (text) key = { form: "hashtextextended", expr: text[1] };
    else {
      // 변수 키: `pg_advisory_xact_lock(${advisoryKey})` 또는 `[key.toString()]`
      const variable =
        line.match(/\$\{(\w+)\}/)?.[1] ??
        lines
          .slice(index, index + 3)
          .join(" ")
          .match(/\[(\w+)\.toString\(\)\]/)?.[1];
      const derivation = variable
        ? source.match(
            new RegExp(
              `const ${variable} = createHash\\("sha256"\\)\\s*\\.update\\((\`[^\`]*\`)\\)\\s*\\.digest\\(\\)\\s*\\.readBigInt64BE\\(0\\)`,
            ),
          )
        : null;
      key = derivation
        ? { form: "sha256", expr: derivation[1] }
        : { form: "unknown", expr: variable ?? line.trim() };
    }
    tsLocks.push({ file, line: index + 1, kind, key });
  });
}

function needle(lock) {
  if (OVERRIDES[lock.file]) return OVERRIDES[lock.file];
  const literals = [
    ...lock.key.expr.matchAll(/'([^']*)'|"([^"]*)"/g),
    // 템플릿 문자열의 ${...} 밖 상수
    ...(lock.key.expr.startsWith("`")
      ? lock.key.expr
          .slice(1, -1)
          .split(/\$\{[^}]*\}/)
          .map((part) => [null, part])
      : []),
  ]
    .map((m) => m[1] ?? m[2] ?? "")
    .filter(Boolean);
  return literals.sort((a, b) => b.length - a.length)[0];
}

// ---------- Rust ----------

// 주석을 같은 길이의 공백으로 바꾼다(줄 번호 유지). 문자열과 문자 상수 안의 `//`는 그대로 둔다.
function stripRustComments(source) {
  let out = "";
  let i = 0;
  const blank = (text) => text.replace(/[^\n]/g, " ");
  while (i < source.length) {
    const rest = source.slice(i);
    if (rest.startsWith("//")) {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? source.length : end;
      out += blank(source.slice(i, stop));
      i = stop;
    } else if (rest.startsWith("/*")) {
      // Rust 블록 주석은 중첩된다.
      let depth = 0;
      let j = i;
      while (j < source.length) {
        if (source.startsWith("/*", j)) {
          depth += 1;
          j += 2;
        } else if (source.startsWith("*/", j)) {
          depth -= 1;
          j += 2;
          if (depth === 0) break;
        } else j += 1;
      }
      out += blank(source.slice(i, j));
      i = j;
    } else {
      const raw = rest.match(/^r(#*)"/);
      const literal = raw
        ? rest.match(new RegExp(`^r${raw[1]}"[\\s\\S]*?"${raw[1]}`))
        : (rest.match(/^"(?:\\[\s\S]|[^"\\])*"/) ??
          rest.match(/^'(?:\\[\s\S][^']*|[^'\\])'/));
      const text = literal ? literal[0] : source[i];
      out += text;
      i += text.length;
    }
  }
  return out;
}

// 잠금을 잡는 함수: lock::xact_*, lock::session*(unlock 제외).
const acquires = (fn) => /^(xact_|session)/.test(fn) && !fn.includes("unlock");

const rustCalls = [];
for (const path of files(join(root, "crates"), ".rs", (p) =>
  /[\\/]tests[\\/]|[\\/]target[\\/]/.test(p),
)) {
  if (!rel(path).includes("/src/")) continue;
  const source = stripRustComments(readFileSync(path, "utf8"));
  // `let <변수> = lock::sha256_key(<식>)`의 식
  const keys = new Map(
    [
      ...source.matchAll(
        /let\s+(?:mut\s+)?(\w+)(?:\s*:\s*i64)?\s*=\s*(?:[\w:]*::)?lock::sha256_key\(([^;]*)\)\s*;/g,
      ),
    ].map((m) => [m[1], m[2].replace(/\s+/g, " ").trim()]),
  );
  for (const match of source.matchAll(/\block::(\w+)\(/g)) {
    // 괄호 짝까지 인자 식을 읽는다.
    let depth = 1;
    let end = match.index + match[0].length;
    while (end < source.length && depth > 0) {
      if (source[end] === "(") depth += 1;
      if (source[end] === ")") depth -= 1;
      end += 1;
    }
    const args = source
      .slice(match.index + match[0].length, end - 1)
      .replace(/\s+/g, " ")
      .trim();
    const derived = [...keys]
      .filter(([name]) => new RegExp(`\\b${name}\\b`).test(args))
      .map(([, expr]) => expr);
    const line = source.slice(0, match.index).split("\n").length;
    rustCalls.push({
      file: rel(path),
      line,
      fn: match[1],
      args,
      acquires: acquires(match[1]),
      keyText: [args, ...derived].join(" "),
    });
  }
}

// ---------- 대조 ----------
const upstreams = JSON.parse(
  readFileSync(join(root, "tests/api/upstreams.json"), "utf8"),
);
const rustRoutes = Object.entries(upstreams.routes)
  .filter(([, side]) => side === "rust")
  .map(([route]) => route);
const overlaps = (a, b) =>
  a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

let failures = 0;
const acquisitions = tsLocks.filter((l) => !l.kind.includes("unlock"));
console.log(
  `TS advisory lock 호출 ${tsLocks.length}곳(잠금 ${acquisitions.length}, 해제 ${tsLocks.length - acquisitions.length})`,
);
for (const lock of tsLocks) {
  const where = `${lock.file}:${lock.line}`;
  if (lock.kind.includes("unlock")) {
    console.log(`  - ${where} ${lock.kind} (해제, 같은 파일 잠금의 짝)`);
    continue;
  }
  let routes = ROUTES[lock.file];
  if (!routes) {
    routes = [`/api/${lock.file.split("/")[2]}`];
    console.log(`  ! ${where}: ROUTES에 없는 새 잠금, ${routes[0]}로 본다`);
  }
  const mark = needle(lock);
  const matches = mark
    ? rustCalls.filter((call) => call.acquires && call.keyText.includes(mark))
    : [];
  const flipped = routes.includes("*")
    ? rustRoutes.length > 0
    : routes.some((route) => rustRoutes.some((r) => overlaps(route, r)));
  const status = matches.length
    ? `Rust ${matches.map((m) => `${m.file}:${m.line}`).join(", ")}`
    : flipped
      ? "Rust 대응 없음 (실패: 모듈이 rust)"
      : "Rust 대응 없음 (아직 next)";
  if (!matches.length && flipped) failures += 1;
  console.log(
    `  - ${where} ${lock.kind} ${lock.key.form}(${lock.key.expr}) 바늘=${JSON.stringify(mark ?? "")} 경로=${routes.join(",")} -> ${status}`,
  );
}

console.log(
  `Rust lock:: 호출 ${rustCalls.length}곳(잠금 ${rustCalls.filter((c) => c.acquires).length})`,
);
for (const call of rustCalls)
  console.log(
    `  - ${call.file}:${call.line} lock::${call.fn}(${call.args})${call.acquires ? "" : " (키 계산, 대응 아님)"}`,
  );

if (failures) {
  console.error(
    `실패: rust로 넘긴 모듈의 TS 잠금 ${failures}개에 Rust 대응이 없다`,
  );
  process.exit(1);
}
console.log("PASS: rust로 넘긴 모듈의 TS 잠금은 모두 Rust 대응이 있다");
