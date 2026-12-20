"use client";

// 화면이 쓰는 인증 호출. better-auth 클라이언트 없이 /api/auth/*에 같은 요청을 보낸다.
// 네트워크 오류는 그대로 던져 화면이 연결 실패 문구를 고르게 한다.
export type AuthResult = { ok: boolean; status: number };

function post(path: string, body: unknown): Promise<Response> {
  // 로그인의 401은 비밀번호 오류라서 requestJson처럼 /login으로 보내지 않고 상태를 그대로 돌려준다.
  // eslint-disable-next-line no-restricted-globals
  return fetch(`/api/auth${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function signInUsername(
  username: string,
  password: string,
  rememberMe?: boolean,
): Promise<AuthResult> {
  const res = await post("/sign-in/username", {
    username,
    password,
    ...(rememberMe === undefined ? {} : { rememberMe }),
  });
  return { ok: res.ok, status: res.status };
}

// 상대 주소 또는 http(s) 주소로만 이동한다.
function navigable(url: string) {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return url.startsWith("/") && !url.startsWith("//");
  }
}

// fixture SSO(local-oidc) 로그인을 시작하고 IdP 주소로 이동한다.
export async function signInSocial(callbackURL: string): Promise<AuthResult> {
  const res = await post("/sign-in/social", {
    provider: "local-oidc",
    callbackURL,
  });
  if (!res.ok) return { ok: false, status: res.status };
  const data = (await res.json()) as { url?: unknown; redirect?: unknown };
  if (data.redirect !== true || typeof data.url !== "string")
    return { ok: false, status: res.status };
  if (!navigable(data.url)) return { ok: false, status: res.status };
  window.location.href = data.url;
  return { ok: true, status: res.status };
}

export async function signOut(): Promise<boolean> {
  const res = await post("/sign-out", {});
  if (!res.ok) return false;
  const data = (await res.json().catch(() => null)) as {
    success?: unknown;
  } | null;
  return data?.success === true;
}
