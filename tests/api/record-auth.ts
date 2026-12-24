// 파일에 기록하기 전과 예전 기록을 비교할 때 같은 형식 검사를 쓴다.
export const authFormats: Record<string, RegExp> = {
  device_code: /^[A-Za-z0-9]{32,}$/,
  user_code: /^[A-Za-z0-9-]{6,16}$/,
  state: /^[A-Za-z0-9_-]{16,}$/,
  nonce: /^[A-Za-z0-9_-]{16,}$/,
  code_challenge: /^[A-Za-z0-9_-]{43}$/,
  code: /^[A-Za-z0-9_-]{16,}$/,
};
export const authQuery = new RegExp(
  `([?&](?:${Object.keys(authFormats).join("|")})=)([^&#\\s"]+)`,
  "g",
);
const bodyKinds: Record<string, string> = {
  device_code: "device_code",
  user_code: "user_code",
  userCode: "user_code",
};

export function authBodyKind(key: string, path: string, request: boolean) {
  if (
    request &&
    path.startsWith("/api/auth/callback/") &&
    (key === "code" || key === "state")
  )
    return key;
  return Object.hasOwn(bodyKinds, key) ? bodyKinds[key] : undefined;
}

// 응답과 뒤 요청에 같은 대체 번호를 쓴다. 형식이 틀린 발급값은 비교에서도 실패하게 둔다.
const aliases = new Map<string, number>();
function alias(kind: string, value: string) {
  const key = kind + ":" + value;
  if (!aliases.has(key)) aliases.set(key, aliases.size + 1);
  const id = String(aliases.get(key));
  return authFormats[kind].test(value)
    ? id.padStart(value.length, "0")
    : "!" + id;
}

export function serializeRecord(record: Record<string, unknown>) {
  const path = String(record.path);
  const auth = path.startsWith("/api/auth/");
  return JSON.stringify(record, function (key, value) {
    if (key === "set-cookie")
      return [value]
        .flat()
        .map((line) => line.replace(/^([^=;]+)=[^;]*/, "$1=<cookie>"));
    if (typeof value !== "string") return value;
    if (/^(authorization|cookie)$/i.test(key)) return "<redacted>";
    if (!auth) return value;
    if (/^(password|token|(access|refresh|id)_?token|nonce|raw)$/i.test(key))
      return "<redacted>";
    const kind = authBodyKind(key, path, this === record.requestBody);
    if (kind) return alias(kind, value);
    return value
      .replace(authQuery, (_, head, v) => head + alias(head.slice(1, -1), v))
      .replace(/([?&]id_token_hint=)[^&#\s"]+/g, "$1<redacted>");
  });
}
