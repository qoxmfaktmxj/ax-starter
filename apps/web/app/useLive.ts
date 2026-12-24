"use client";

import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { requestJson, useRemote } from "@/packages/ui/request";
import { useSessionExpiry } from "./NavigationGuard";

/**
 * 다시 읽는 동안 마지막 결과를 남겨 둔다. seconds를 주면 화면이 보일 때만 그 간격으로 다시 읽는다.
 * data는 지금 주소의 결과, last는 주소가 바뀐 뒤에도 남는 직전 결과다.
 * at은 data를 받은 시각이다. 표의 refreshRevision과 경과 시간 계산에 쓴다.
 */
export function useLive<T>(url: string | null, seconds?: number) {
  const source = useMemo(
    () =>
      url
        ? async (signal: AbortSignal, onUnauthorized: () => void) => ({
            url,
            data: await requestJson<T>(url, { signal }, onUnauthorized),
            at: Date.now(),
          })
        : null,
    [url],
  );
  const remote = useRemote(source, useSessionExpiry());
  const [kept, setKept] = useState(remote.data);
  if (remote.data && remote.data !== kept) setKept(remote.data);
  const refresh = useEffectEvent(() => {
    if (!document.hidden) remote.reload();
  });
  useEffect(() => {
    if (!seconds) return;
    const run = () => refresh();
    const timer = window.setInterval(run, seconds * 1000);
    window.addEventListener("focus", run);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", run);
    };
  }, [seconds]);
  const current = kept?.url === url ? kept : undefined;
  return {
    data: current?.data,
    at: current?.at ?? 0,
    last: kept?.data,
    error: remote.error,
    reload: remote.reload,
  };
}
