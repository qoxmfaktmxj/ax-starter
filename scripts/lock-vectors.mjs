// SHA-256 advisory lock 키 벡터를 만든다. Rust 커널(crates/kernel/tests/write.rs)의 `lock::sha256_key` 시험이 읽는다.
// 사용법: node scripts/lock-vectors.mjs
// TS는 두 곳에서 문자열의 SHA-256 앞 8바이트를 signed big-endian 정수로 읽어 잠금 키로 쓴다.
//   employees/service.ts: createHash("sha256").update(`${actor}:employee.batch:${request.requestId}`).digest().readBigInt64BE(0)
//   exports/processor.ts: createHash("sha256").update(`export:${jobId}`).digest().readBigInt64BE(0)
// 이 스크립트는 두 파일에서 그 식을 읽어 템플릿 문자열을 꺼내고, 같은 식(TS 코드와 같은 createHash 호출)으로 키를 계산한다.
// 문자열 잠금 `pg_advisory_xact_lock(hashtextextended('<상수>', 0))`는 키를 DB가 계산하므로 입력 문자열만 기록한다
// (form "hashtextextended", key 없음). Rust는 같은 문자열을 `lock::xact_text`에 넘기고, 각 모듈 시험이 이 값과 대조한다.
// 문자열을 파라미터로 넘기는 `hashtextextended(${"<접두사>" + <변수>}, 0)`(recruiting/service.ts,
// attendance/schedule.ts)은 식 원문을
// template에, 가상 값으로 채운 문자열을 input에 기록한다. Rust는 같은 접두사의 `format!`을 `lock::xact_text`에 넘긴다.
// bigint 잠금 `pg_advisory_xact_lock(${<변수>})`(employees/service.ts)는 SHA-256 키를 BigInt 파라미터로 넘긴다.
// 그 변수가 위 SHA-256 식의 결과인지 확인하고 form "bigint"로 기록한다(template은 TS 템플릿 원문). Rust는
// `lock::xact_key(tx, lock::sha256_key(..))`로 같은 잠금을 잡는다(커널 write.rs, ax-org lock_keys.rs가 대조한다).
// TS 식이 바뀌어 템플릿을 찾지 못하거나 모르는 변수가 나오면 실패한다.
// DB, 네트워크, 비밀값을 쓰지 않는다. 모든 값은 가상 값이다.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = `${root}crates/kernel/tests/fixtures/lock-vectors.json`;

// TS와 같은 키 계산.
const key = (input) =>
  createHash("sha256").update(input).digest().readBigInt64BE(0);

// `createHash("sha256").update(`<템플릿>`).digest().readBigInt64BE(0)` 식의 템플릿을 꺼낸다.
function template(file) {
  const source = readFileSync(`${root}${file}`, "utf8");
  const found = [
    ...source.matchAll(
      /createHash\("sha256"\)\s*\.update\(`([^`]*)`\)\s*\.digest\(\)\s*\.readBigInt64BE\(0\)/g,
    ),
  ];
  if (found.length !== 1)
    throw new Error(`${file}: 잠금 키 식 ${found.length}개(1개여야 함)`);
  return found[0][1];
}

// `hashtextextended('<상수>', 0)` 식의 상수를 꺼낸다. 파일에 정확히 하나여야 한다.
function textKey(file) {
  const source = readFileSync(`${root}${file}`, "utf8");
  const found = [...source.matchAll(/hashtextextended\('([^']*)',\s*0\)/g)];
  if (found.length !== 1)
    throw new Error(`${file}: 문자열 잠금 식 ${found.length}개(1개여야 함)`);
  return found[0][1];
}

// `hashtextextended(${"<접두사>" + <변수>}, 0)` 식의 원문과 접두사, 변수를 꺼낸다. 파일에 정확히 하나여야 한다.
function dynamicTextKey(file) {
  const source = readFileSync(`${root}${file}`, "utf8");
  const found = [
    ...source.matchAll(
      /hashtextextended\(\$\{("([^"]*)" \+ ([\w.]+))\},\s*0\)/g,
    ),
  ];
  if (found.length !== 1)
    throw new Error(
      `${file}: 파라미터 문자열 잠금 식 ${found.length}개(1개여야 함)`,
    );
  const [, template, prefix, variable] = found[0];
  return { template, prefix, variable };
}

// `pg_advisory_xact_lock(${<변수>})`의 변수가 `const <변수> = createHash("sha256")...` SHA-256 키인지 확인하고
// 그 템플릿을 돌려준다. 파일에 정확히 하나여야 한다.
function bigintKey(file) {
  const source = readFileSync(`${root}${file}`, "utf8");
  const found = [...source.matchAll(/pg_advisory_xact_lock\(\$\{(\w+)\}\)/g)];
  if (found.length !== 1)
    throw new Error(`${file}: bigint 잠금 식 ${found.length}개(1개여야 함)`);
  const variable = found[0][1];
  const declared = new RegExp(
    `const ${variable} = createHash\\("sha256"\\)\\s*\\.update\\(\`([^\`]*)\`\\)\\s*\\.digest\\(\\)\\s*\\.readBigInt64BE\\(0\\)`,
  ).exec(source);
  if (!declared) throw new Error(`${file}: ${variable}가 SHA-256 키가 아니다`);
  return declared[1];
}

// 템플릿의 `${식}`을 값으로 바꾼다. 모르는 식은 실패한다.
function fill(text, values) {
  return text.replace(/\$\{([^}]+)\}/g, (_, expr) => {
    if (!(expr in values)) throw new Error(`모르는 템플릿 변수: ${expr}`);
    return values[expr];
  });
}

const employeeBatch = template("packages/server/employees/service.ts");
const exportJob = template("packages/server/exports/processor.ts");

const actorId = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";
const cases = [
  {
    name: "employee.batch",
    source: "packages/server/employees/service.ts",
    input: fill(employeeBatch, {
      actor: actorId,
      "request.requestId": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    }),
  },
  {
    // TS는 요청 ID를 원문 그대로 쓴다(대문자 유지).
    name: "employee.batch uppercase requestId",
    source: "packages/server/employees/service.ts",
    input: fill(employeeBatch, {
      actor: actorId,
      "request.requestId": "A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D",
    }),
  },
  {
    name: "export",
    source: "packages/server/exports/processor.ts",
    input: fill(exportJob, { jobId: "7c9e6679-7425-40de-944b-e07fc1f90ae7" }),
  },
  { name: "empty", source: "raw", input: "" },
  { name: "korean", source: "raw", input: "사원 일괄 편집:가상-요청" },
  { name: "ascii", source: "raw", input: "abc" },
];

const textCases = [
  "packages/server/org-master/service.ts",
  "packages/server/org-master/corporations.ts",
  "packages/server/org-master/reorganization.ts",
].map((source) => {
  const input = textKey(source);
  return { name: input, source, form: "hashtextextended", input };
});

const recruitingSource = "packages/server/recruiting/service.ts";
const recruiting = dynamicTextKey(recruitingSource);
const recruitingValues = { "candidate.email": "applicant@example.test" };
if (!(recruiting.variable in recruitingValues))
  throw new Error(`모르는 템플릿 변수: ${recruiting.variable}`);
textCases.push({
  name: "recruiting hire",
  source: recruitingSource,
  form: "hashtextextended",
  template: recruiting.template,
  input: recruiting.prefix + recruitingValues[recruiting.variable],
});

const calendarSource = "packages/server/attendance/schedule.ts";
const calendar = dynamicTextKey(calendarSource);
const calendarValues = { orgId: "0a0b0c0d-0e0f-4a1b-8c2d-3e4f5a6b7c8d" };
if (!(calendar.variable in calendarValues))
  throw new Error(`모르는 템플릿 변수: ${calendar.variable}`);
textCases.push({
  name: "work-calendar org",
  source: calendarSource,
  form: "hashtextextended",
  template: calendar.template,
  input: calendar.prefix + calendarValues[calendar.variable],
});

const inventorySource = "packages/server/manufacturing/service.ts";
const inventory = dynamicTextKey(inventorySource);
if (inventory.variable !== "orgId")
  throw new Error("재고 잠금 식을 확인하세요");
textCases.push({
  name: "inventory org",
  source: inventorySource,
  form: "hashtextextended",
  template: inventory.template,
  input: inventory.prefix + calendarValues.orgId,
});

const maintenanceSource = "packages/server/maintenance/service.ts";
const maintenance = dynamicTextKey(maintenanceSource);
if (maintenance.variable !== "orgId")
  throw new Error("설비 조직 잠금 식을 확인하세요");
textCases.push({
  name: "maintenance org",
  source: maintenanceSource,
  form: "hashtextextended",
  template: maintenance.template,
  input: maintenance.prefix + calendarValues.orgId,
});

const financeSource = "packages/server/finance/posting-period.ts";
const finance = dynamicTextKey(financeSource);
if (finance.variable !== "month")
  throw new Error("회계 월 잠금 식을 확인하세요");
textCases.push({
  name: "finance period",
  source: financeSource,
  form: "hashtextextended",
  template: finance.template,
  input: finance.prefix + "2089-06",
});

const benefitSource = "packages/server/benefits/service.ts";
const budget = [
  ...readFileSync(root + benefitSource, "utf8").matchAll(
    /hashtextextended\(\$\{("benefits\.budget\/"[^}]+)\},\s*0\)/g,
  ),
];
if (budget.length !== 1) throw new Error("복리후생 예산 잠금 식을 확인하세요");
const budgetParts = budget[0][1].split(/\s*\+\s*/);
const budgetValues = new Map([
  ["employeeId", actorId],
  ["policy.id", "0f0e0d0c-0b0a-4908-8706-050403020100"],
  ["period", "2026-12"],
]);
textCases.push({
  name: "benefits budget",
  source: benefitSource,
  form: "hashtextextended",
  template: budget[0][1],
  input: budgetParts
    .map((part) => budgetValues.get(part) ?? JSON.parse(part))
    .join(""),
});

const bigintSource = "packages/server/employees/service.ts";
const bigintTemplate = bigintKey(bigintSource);
cases.push({
  name: "employee.batch bigint",
  source: bigintSource,
  form: "bigint",
  template: bigintTemplate,
  input: fill(bigintTemplate, {
    actor: actorId,
    "request.requestId": "0f0e0d0c-0b0a-4908-8706-050403020100",
  }),
});

const vectors = cases.map((c) => ({ ...c, key: key(c.input).toString() }));
// 부호 양쪽이 모두 있어야 signed 해석을 검사한다.
if (
  !vectors.some((v) => v.key.startsWith("-")) ||
  !vectors.some((v) => !v.key.startsWith("-"))
)
  throw new Error("음수와 양수 키가 모두 있어야 합니다");

const all = [...vectors, ...textCases];
writeFileSync(output, `${JSON.stringify(all, null, 2)}\n`);
for (const v of all)
  console.log(`${v.name}\t${JSON.stringify(v.input)}\t${v.key ?? v.form}`);
console.log(`${all.length}개 벡터 -> ${output}`);
