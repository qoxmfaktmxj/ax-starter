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

// 매번 새로 발급되는 인증 값은 /api/auth/ 경로에서만 바꾼다. 형식을 검사하고,
// 응답에서 발급된 값이 뒤 요청에서 그대로 쓰였는지를 번호로 남긴다.
const authFormats = {
  device_code: /^[A-Za-z0-9]{32,}$/,
  user_code: /^[A-Za-z0-9-]{6,16}$/,
  state: /^[A-Za-z0-9_-]{16,}$/,
  nonce: /^[A-Za-z0-9_-]{16,}$/,
  code_challenge: /^[A-Za-z0-9_-]{43}$/,
};
const bodyKinds = ["device_code", "user_code"];
const sessionTokenKey = {
  "/api/auth/sign-in/username": "token",
  "/api/auth/device/token": "access_token",
};
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const isoTime =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/g;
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

// 한 쪽 기록 전체가 하나의 흐름이다. issued는 응답에서 발급된 값의 번호를 모은다.
function normalizeSide(records, side) {
  const issued = new Map();
  return records.map((rec, index) => {
    const where = (path) => `${side} #${index} ${rec.path} ${path}`;
    const inAuth = rec.path.split("?")[0].startsWith("/api/auth/");
    const auth = (kind, value, mode, path) => {
      const key = `${kind}:${value}`;
      if (mode === "issue") {
        if (!authFormats[kind].test(value))
          failures.push(`${where(path)}: ${kind} 형식이 다르다`);
        if (!issued.has(key)) issued.set(key, issued.size + 1);
      } else if (!issued.has(key)) return `<${kind}:unissued>`;
      return `<${kind}#${issued.get(key)}>`;
    };
    const text = (value, path, mode) =>
      value
        .replace(uuid, (m) =>
          m === m.toLowerCase()
            ? "<uuid:lower>"
            : m === m.toUpperCase()
              ? "<uuid:upper>"
              : "<uuid:mixed>",
        )
        .replace(
          isoTime,
          (_, frac, tz) => `<time:${tz}.${frac ? frac.length - 1 : 0}>`,
        )
        .replace(authQuery, (_, head, v) =>
          inAuth ? head + auth(head.slice(1, -1), v, mode, path) : head + v,
        );
    const walk = (value, path, mode, top) => {
      if (Array.isArray(value))
        return value.map((v, i) => walk(v, `${path}[${i}]`, mode, false));
      if (value && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value).map(([k, v]) => [
            k,
            walkKey(k, v, `${path}.${k}`, mode, top),
          ]),
        );
      return typeof value === "string" ? text(value, path, mode) : value;
    };
    const walkKey = (key, value, path, mode, top) => {
      if (typeof value === "string") {
        if (key === "correlationId") return "<correlationId>";
        if (inAuth && top && bodyKinds.includes(key))
          return auth(key, value, mode, path);
      }
      return walk(value, path, mode, false);
    };

    let body = rec.body;
    const tokenKey = sessionTokenKey[rec.path.split("?")[0]];
    if (
      tokenKey &&
      body &&
      typeof body === "object" &&
      typeof body[tokenKey] === "string"
    ) {
      // 세션 토큰은 그 실행의 DB session.token과 같은지 확인한 뒤 바꾼다.
      if (rec.sessionTokenInDb !== true)
        failures.push(`${where(tokenKey)}: DB session.token과 다르다`);
      body = { ...body, [tokenKey]: "<session-token>" };
    }
    const headers = {};
    for (const name of comparedHeaders) {
      const value = rec.headers[name];
      if (value === undefined) continue;
      headers[name] =
        name === "set-cookie"
          ? [value]
              .flat()
              .map((line) =>
                text(
                  line
                    .replace(/^([^=;]+)=[^;]*/, "$1=<cookie>")
                    .replace(/Expires=[^;]+/i, "Expires=<time>"),
                  name,
                  "issue",
                ),
              )
          : text(String(value), name, "issue");
    }
    return {
      method: rec.method,
      path: text(rec.path, "path", "use"),
      requestBody: walk(rec.requestBody, "requestBody", "use", true),
      status: rec.status,
      headers,
      body: walk(body, "body", "issue", true),
    };
  });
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

const nextRecords = load("next");
const rustRecords = load("rust");
if (nextRecords.length !== rustRecords.length)
  failures.push(
    `요청 수가 다르다 next=${nextRecords.length} rust=${rustRecords.length}`,
  );
const next = normalizeSide(nextRecords, "next");
const rust = normalizeSide(rustRecords, "rust");
for (let i = 0; i < Math.min(next.length, rust.length); i++)
  diff(
    next[i],
    rust[i],
    `#${i} ${nextRecords[i].method} ${nextRecords[i].path}`,
  );

if (failures.length) {
  console.error(`${module}: 차이 ${failures.length}건`);
  for (const f of failures) console.error(`- ${f}`);
  process.exit(1);
}
console.log(`${module}: next와 rust 기록 ${next.length}건 일치`);
