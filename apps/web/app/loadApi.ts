import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

// 서버 컴포넌트 로더가 요청한 사람의 세션으로 업무 API(ax-server)를 부른다.
// 401은 로그인으로 보내고 403은 null이며, 그 밖의 실패는 오류 화면으로 넘긴다.
// AX_API_ORIGIN이 비어 있으면 기본 주소를 쓴다.
const apiOrigin =
  process.env.AX_API_ORIGIN ||
  (process.env.NODE_ENV === "development"
    ? "http://127.0.0.1:3391"
    : "http://api:8081");

export async function loadApi<T>(path: string): Promise<T | null> {
  const incoming = await headers();
  const forwarded = new Headers();
  for (const name of ["cookie", "authorization"]) {
    const value = incoming.get(name);
    if (value) forwarded.set(name, value);
  }
  const response = await fetch(new URL(path, apiOrigin), {
    headers: forwarded,
    cache: "no-store",
  });
  if (response.status === 401) redirect("/login");
  if (response.status === 403) return null;
  if (!response.ok) throw new Error(`${path} 응답 ${response.status}`);
  return (await response.json()) as T;
}
