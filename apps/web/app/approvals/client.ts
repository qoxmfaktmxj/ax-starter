"use client";
import { useEffect, useState } from "react";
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
): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (response.status === 401) window.location.assign("/login");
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
export function postJson<T>(url: string, data: unknown) {
  return requestJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}
export function useRemote<T>(path: string | null) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    data?: T;
    error?: string;
  }>();
  const key = path + "#" + version;
  useEffect(() => {
    if (!path) return;
    const c = new AbortController();
    requestJson<T>(path, { signal: c.signal })
      .then((data) => {
        if (!c.signal.aborted) setResult({ key, data });
      })
      .catch((err: Error) => {
        if (!c.signal.aborted) setResult({ key, error: err.message });
      });
    return () => c.abort();
  }, [path, key]);
  return {
    data: result?.key === key ? result.data : undefined,
    error: result?.key === key ? result.error : undefined,
    reload: () => setVersion((v) => v + 1),
  };
}
