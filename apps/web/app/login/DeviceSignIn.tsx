"use client";
import { useEffect, useState } from "react";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";

type Challenge = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
};
export function DeviceSignIn({ onCancel }: { onCancel: () => void }) {
  const { t } = useLanguage();
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const headers = {
      "Content-Type": "application/json",
      "X-AX-Device-Cookie": "1",
    };
    const post = (route: string, body: object) =>
      fetch("/api/auth/device/" + route, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
        cache: "no-store",
      });
    async function start() {
      const res = await post("code", { client_id: "isu-workspace" });
      if (!res.ok) throw Error();
      const challenge: Challenge = await res.json();
      if (
        challenge.verification_uri !== location.origin + "/desktop-link" ||
        !challenge.user_code ||
        !challenge.device_code ||
        !(challenge.interval > 0 && challenge.expires_in > 0)
      )
        throw Error();
      setCode(challenge.user_code);
      const end = Date.now() + challenge.expires_in * 1000;
      let wait = challenge.interval * 1000;
      async function poll() {
        if (Date.now() >= end) {
          setError("기기 코드가 만료되었습니다.");
          return;
        }
        try {
          const token = await post("token", {
            client_id: "isu-workspace",
            device_code: challenge.device_code,
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          });
          const data = await token.json();
          if (token.ok && data.authorized === true) {
            location.replace("/");
            return;
          }
          if (data.error === "slow_down") wait += 5000;
          else if (data.error !== "authorization_pending") {
            setError("기기 연결을 완료하지 못했습니다.");
            return;
          }
          timer = setTimeout(() => void poll(), wait);
        } catch {
          if (!controller.signal.aborted)
            setError("기기 연결을 완료하지 못했습니다.");
        }
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void poll(), wait);
    }
    void start().catch(() => {
      if (!controller.signal.aborted)
        setError("기기 연결을 시작하지 못했습니다.");
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  return (
    <section aria-label={t("기기 연결")}>
      {error ? (
        <p role="alert">{t(error)}</p>
      ) : code ? (
        <>
          <p>{t("기본 브라우저에서 SSO 로그인 후 기기 코드를 입력하세요.")}</p>
          <p>
            <strong aria-label={t("기기 코드")}>{code}</strong>
          </p>
          <a href="/desktop-link" target="_blank" rel="noopener noreferrer">
            {t("기본 브라우저 열기")}
          </a>
        </>
      ) : (
        <p role="status">{t("기기 코드 발급 중")}</p>
      )}
      <ActionButton onClick={onCancel}>{t("취소")}</ActionButton>
    </section>
  );
}
