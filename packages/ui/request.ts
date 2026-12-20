// 화면이 서버를 부르는 한 곳. 401이면 로그인으로 보내고, 실패 응답의 message를 오류로 던진다.
"use client";
import { useEffect, useEffectEvent, useState } from "react";
export class RequestFailure extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly approvalId?: string,
  ) {
    super(message);
  }
}
export async function requestJson<T>(
  url: string,
  options: RequestInit = {},
  onUnauthorized?: () => void,
): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (response.status === 401 && !options.signal?.aborted) {
    if (onUnauthorized) onUnauthorized();
    else window.location.replace("/login");
  }
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw new RequestFailure(
      problem.message ?? "요청을 처리하지 못했습니다.",
      response.status,
      problem.approvalId,
    );
  }
  return response.json();
}
export function postJson<T>(
  url: string,
  data: unknown,
  onUnauthorized?: () => void,
) {
  return requestJson<T>(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    },
    onUnauthorized,
  );
}
type ReadSource<T> =
  | string
  | ((signal: AbortSignal, onUnauthorized: () => void) => Promise<T>);
export function useRemote<T>(
  source: ReadSource<T> | null,
  onUnauthorized?: () => void,
) {
  const unauthorized = useEffectEvent(() => {
    if (onUnauthorized) onUnauthorized();
    else window.location.replace("/login");
  });
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{
    source: ReadSource<T>;
    version: number;
    data?: T;
    error?: string;
    status?: number;
  }>();
  const current =
    result?.source === source && result?.version === version
      ? result
      : undefined;
  useEffect(() => {
    if (!source) return;
    const c = new AbortController();
    const request =
      typeof source === "string"
        ? requestJson<T>(source, { signal: c.signal }, unauthorized)
        : source(c.signal, unauthorized);
    request
      .then((data) => {
        if (!c.signal.aborted) setResult({ source, version, data });
      })
      .catch((err: Error) => {
        if (!c.signal.aborted)
          setResult({
            source,
            version,
            error: err.message,
            status: err instanceof RequestFailure ? err.status : undefined,
          });
      });
    return () => c.abort();
  }, [source, version]);
  return {
    data: current?.data,
    error: current?.error,
    status: current?.status,
    reload: () => setVersion((v) => v + 1),
  };
}
