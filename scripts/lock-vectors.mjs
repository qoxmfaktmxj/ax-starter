// SHA-256 advisory lock 키 벡터를 만든다. Rust 커널(crates/kernel/tests/write.rs)의 `lock::sha256_key` 시험이 읽는다.
// 사용법: node scripts/lock-vectors.mjs
// TS는 두 곳에서 문자열의 SHA-256 앞 8바이트를 signed big-endian 정수로 읽어 잠금 키로 쓴다.
//   employees/service.ts: createHash("sha256").update(`${actor}:employee.batch:${request.requestId}`).digest().readBigInt64BE(0)
//   exports/processor.ts: createHash("sha256").update(`export:${jobId}`).digest().readBigInt64BE(0)
// 이 스크립트는 두 파일에서 그 식을 읽어 템플릿 문자열을 꺼내고, 같은 식(TS 코드와 같은 createHash 호출)으로 키를 계산한다.
// 문자열 잠금 `pg_advisory_xact_lock(hashtextextended('<상수>', 0))`는 키를 DB가 계산하므로 입력 문자열만 기록한다
// (form "hashtextextended", key 없음). Rust는 같은 문자열을 `lock::xact_text`에 넘기고, 각 모듈 시험이 이 값과 대조한다.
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
