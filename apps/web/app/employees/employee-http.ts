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

// 상세와 첨부, 출력 확인 중에는 로그인 화면으로 자동 이동해 편집 중인 입력을 잃지 않는다.
export function keepEmployeeInput(): never {
  throw new Error("로그인이 필요합니다");
}
