// next 기준선과 rust 기록을 같은 순서로 비교한다. 사용법: node scripts/api-diff.mjs <모듈>
// 기록은 tests/api/harness.ts가 output/api-record/<next|rust>/<모듈>.jsonl에 남긴다.
import { createHash } from "node:crypto";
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
  // IdP가 발급한 인가 코드. 응답에 없으므로 양쪽 모두 unissued로 바뀐다.
  code: /^[A-Za-z0-9_-]{16,}$/,
};
// 최상위 본문 키와 그 값의 종류. approve/deny 요청은 user_code를 userCode로 보낸다.
const bodyKinds = {
  device_code: "device_code",
  user_code: "user_code",
  userCode: "user_code",
};
// 세션 토큰이 들어 있는 응답 본문 위치.
const sessionTokenPath = {
  "/api/auth/sign-in/username": ["token"],
  "/api/auth/sign-in/email": ["token"],
  "/api/auth/device/token": ["access_token"],
  "/api/auth/get-session": ["session", "token"],
};
const sessionId = /^[A-Za-z0-9]{32}$/;
// device/token expires_in은 세션 생성과 응답 사이 밀리초에 따라 604799 또는 604800이다.
const deviceTokenExpiresIn = [604799, 604800];
const previewPath = "/api/attendance/calendar/national-holidays";
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const isoTime =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/g;
const inboxKey = /^[1-9]\d{0,19}:[1-9]\d{0,9}$/;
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
  const versions = new Map();
  return records.map((rec, index) => {
    const where = (path) => `${side} #${index} ${rec.path} ${path}`;
    const inAuth = rec.path.split("?")[0].startsWith("/api/auth/");
    // 받은편지함 id(uidValidity:uid)는 메일 서버 상태라 실행마다 다르다(Task 3.5).
    const inMail = /^\/api\/mail(\/|$)/.test(rec.path.split("?")[0]);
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
      (inMail && inboxKey.test(value) ? "<inbox-key>" : value)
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
        if (inAuth && top && Object.hasOwn(bodyKinds, key))
          return auth(bodyKinds[key], value, mode, path);
      }
      return walk(value, path, mode, false);
    };

    const pathname = rec.path.split("?")[0];
    const body = structuredClone(rec.body);
    const requestBody = structuredClone(rec.requestBody);
    // 공휴일 미리보기 version은 실행마다 새로 만든 조직, 달력 id가 든 rows의 해시다(Task 5.1).
    // 그 쪽 rows로 TS previewVersion(sha256(JSON.stringify))을 다시 계산해 같은지 확인한 뒤 발급 순번으로 바꾸고,
    // 요청 본문이 발급된 값을 되돌려 보낸 경우만 같은 순번으로 바꾼다. 발급되지 않은 값은 그대로 비교한다.
    if (pathname === previewPath) {
      if (
        rec.method === "GET" &&
        body &&
        typeof body.version === "string" &&
        Array.isArray(body.rows)
      ) {
        const { datasetVersion, year, rows } = body;
        const again = createHash("sha256")
          .update(JSON.stringify({ datasetVersion, year, rows }))
          .digest("hex");
        if (again !== body.version)
          failures.push(`${where("body.version")}: rows 해시와 다르다`);
        if (!versions.has(body.version))
          versions.set(body.version, versions.size + 1);
        body.version = `<preview-version#${versions.get(body.version)}>`;
      }
      if (
        requestBody &&
        typeof requestBody.version === "string" &&
        versions.has(requestBody.version)
      )
        requestBody.version = `<preview-version#${versions.get(requestBody.version)}>`;
    }
    const tokenPath = sessionTokenPath[pathname];
    const holder = tokenPath
      ?.slice(0, -1)
      .reduce((v, k) => (v && typeof v === "object" ? v[k] : undefined), body);
    const tokenKey = tokenPath?.at(-1);
    if (
      holder &&
      typeof holder === "object" &&
      typeof holder[tokenKey] === "string"
    ) {
      // 세션 토큰은 그 실행의 DB session.token과 같은지 확인한 뒤 바꾼다.
      if (rec.sessionTokenInDb !== true)
        failures.push(
          `${where(tokenPath.join("."))}: DB session.token과 다르다`,
        );
      holder[tokenKey] = "<session-token>";
      if (tokenPath.length > 1 && "id" in holder) {
        if (!sessionId.test(String(holder.id)))
          failures.push(`${where("session.id")}: 형식이 다르다`);
        holder.id = "<session-id>";
      }
    }
    if (
      pathname === "/api/auth/device/token" &&
      body &&
      typeof body.expires_in === "number"
    ) {
      if (!deviceTokenExpiresIn.includes(body.expires_in))
        failures.push(`${where("expires_in")}: 범위 밖 ${body.expires_in}`);
      body.expires_in = "<expires-in>";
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
      race: rec.requestHeaders?.["x-ax-test-race"],
      method: rec.method,
      path: text(rec.path, "path", "use"),
      requestBody: walk(requestBody, "requestBody", "use", true),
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
// 같은 경합 묶음(연속한 같은 x-ax-test-race 요청)은 완료 순서가 실행마다 다르므로 정렬해 비교한다.
function orderRaces(records) {
  const out = [];
  for (let i = 0; i < records.length; ) {
    let j = i + 1;
    if (records[i].race)
      while (j < records.length && records[j].race === records[i].race) j++;
    out.push(
      ...records
        .slice(i, j)
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    );
    i = j;
  }
  return out;
}
const next = orderRaces(normalizeSide(nextRecords, "next"));
const rust = orderRaces(normalizeSide(rustRecords, "rust"));
for (let i = 0; i < Math.min(next.length, rust.length); i++) {
  const { method, path } = nextRecords[i];
  const label = `#${i} ${method} ${path}`;
  diff(next[i], rust[i], label);
  // 다른 서버에서 발급한 version도 받아야 하므로 해시 입력인 행은 키 순서까지 비교한다.
  if (
    method === "GET" &&
    path.split("?")[0] === previewPath &&
    JSON.stringify(next[i].body?.rows) !== JSON.stringify(rust[i].body?.rows)
  )
    failures.push(`${label} body.rows: 정규화한 행의 직렬화 결과가 다르다`);
}

if (failures.length) {
  console.error(`${module}: 차이 ${failures.length}건`);
  for (const f of failures) console.error(`- ${f}`);
  process.exit(1);
}
console.log(`${module}: next와 rust 기록 ${next.length}건 일치`);
