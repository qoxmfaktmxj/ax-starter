export async function jsonPost<T>(
  url: string,
  body: unknown,
): Promise<{ status: number; data: T }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const data = await response.json().catch(() => null);
  if (data === null)
    return {
      status: response.ok ? 500 : response.status,
      data: { message: "서버 응답을 읽지 못했습니다" } as T,
    };
  return { status: response.status, data };
}
