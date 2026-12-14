// next 기준선과 rust 기록을 같은 순서로 비교한다. 사용법: node scripts/api-diff.mjs <모듈>
// 기록은 tests/api/harness.ts가 output/api-record/<next|rust>/<모듈>.jsonl에 남긴다.
import { readFileSync } from "node:fs";

const module = process.argv[2];
if (!module) {
  console.error("사용법: node scripts/api-diff.mjs <모듈>");
  process.exit(2);
}
const root = process.env.AX_RECORD_ROOT ?? "output/api-record";
const failures = [];

// 매번 새로 발급되는 인증 값. 형식을 검사한 뒤 같은 흐름 안의 등장 순서로 번호를 붙인다.
const authFormats = {
  device_code: /^[A-Za-z0-9]{32,}$/,
  user_code: /^[A-Za-z0-9-]{6,16}$/,
  state: /^[A-Za-z0-9_-]{16,}$/,
  nonce: /^[A-Za-z0-9_-]{16,}$/,
  code_challenge: /^[A-Za-z0-9_-]{43}$/,
};
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const isoTime =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
const authQuery = new RegExp(
  `([?&](?:${Object.keys(authFormats).join("|")})=)([^&#\\s"]+)`,
  "g",
);
const comparedHeaders = [
  "set-cookie",
  "content-type",
  "content-disposition",
  "location",
];

function load(side) {
  const text = readFileSync(`${root}/${side}/${module}.jsonl`, "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function normalizer(side, index) {
  const seen = new Map();
  const where = (path) => `${side} #${index} ${path}`;
  const auth = (kind, value, path) => {
    if (!authFormats[kind].test(value))
      failures.push(`${where(path)}: ${kind} 형식이 다르다`);
    const key = `${kind}:${value}`;
    if (!seen.has(key)) seen.set(key, seen.size + 1);
    return `<${kind}#${seen.get(key)}>`;
  };
  const text = (value, path) =>
    value
      .replace(
        authQuery,
        (_, head, v) => head + auth(head.slice(1, -1), v, path),
      )
      .replace(uuid, "<uuid>")
      .replace(isoTime, "<time>");
  const walk = (value, path) => {
    if (Array.isArray(value))
      return value.map((v, i) => walk(v, `${path}[${i}]`));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [
          k,
          walkKey(k, v, `${path}.${k}`),
        ]),
      );
    return typeof value === "string" ? text(value, path) : value;
  };
  const walkKey = (key, value, path) => {
    if (typeof value === "string") {
      if (key === "correlationId") return "<correlationId>";
      if (key in authFormats) return auth(key, value, path);
    }
    return walk(value, path);
  };
  return { walk, text, where };
}

function normalizeCookie(line) {
  return line
    .replace(/^([^=;]+)=[^;]*/, "$1=<cookie>")
    .replace(/Expires=[^;]+/i, "Expires=<time>");
}

function normalize(rec, side, index) {
  const n = normalizer(side, index);
  const body = rec.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    // 세션 토큰은 그 실행의 DB session.token과 같은지 확인한 뒤 바꾼다.
    const tokens = ["token", "access_token"].filter(
      (k) => typeof body[k] === "string",
    );
    if (tokens.length && rec.sessionTokenInDb !== true)
      failures.push(
        `${n.where(rec.path)}: ${tokens.join(", ")}이 DB session.token과 다르다`,
      );
  }
  const sessionBody =
    body && typeof body === "object" && !Array.isArray(body)
      ? Object.fromEntries(
          Object.entries(body).map(([k, v]) => [
            k,
            (k === "token" || k === "access_token") && typeof v === "string"
              ? "<session-token>"
              : v,
          ]),
        )
      : body;
  const headers = {};
  for (const name of comparedHeaders) {
    const value = rec.headers[name];
    if (value === undefined) continue;
    headers[name] =
      name === "set-cookie"
        ? [value].flat().map((line) => n.text(normalizeCookie(line), name))
        : n.text(String(value), name);
  }
  return {
    method: rec.method,
    path: n.text(rec.path, "path"),
    requestBody: n.walk(rec.requestBody, "requestBody"),
    status: rec.status,
    headers,
    body: n.walk(sessionBody, "body"),
  };
}

function diff(a, b, path) {
  if (JSON.stringify(a) === JSON.stringify(b)) return;
  const object = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (object(a) && object(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(key in a)) failures.push(`${path}.${key}: rust에만 있다`);
      else if (!(key in b)) failures.push(`${path}.${key}: next에만 있다`);
      else diff(a[key], b[key], `${path}.${key}`);
    }
  } else if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    a.forEach((v, i) => diff(v, b[i], `${path}[${i}]`));
  } else {
    failures.push(
      `${path}: next=${JSON.stringify(a)} rust=${JSON.stringify(b)}`,
    );
  }
}

const next = load("next");
const rust = load("rust");
if (next.length !== rust.length)
  failures.push(`요청 수가 다르다 next=${next.length} rust=${rust.length}`);
for (let i = 0; i < Math.min(next.length, rust.length); i++) {
  const label = `#${i} ${next[i].method} ${next[i].path}`;
  diff(normalize(next[i], "next", i), normalize(rust[i], "rust", i), label);
}

if (failures.length) {
  console.error(`${module}: 차이 ${failures.length}건`);
  for (const f of failures) console.error(`- ${f}`);
  process.exit(1);
}
console.log(`${module}: next와 rust 기록 ${next.length}건 일치`);
