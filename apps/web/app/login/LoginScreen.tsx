"use client";
import { useLanguage } from "../../../../packages/ui/i18n/LanguageProvider";

import { useEffect, useState, type FormEvent } from "react";
import { DeviceSignIn } from "./DeviceSignIn";
import { LanguageSelect } from "@/packages/ui/i18n/LanguageProvider";

import { authClient } from "../../auth-client";
import "./login.css";

const INVALID_CREDENTIALS = "아이디 또는 비밀번호가 올바르지 않습니다.";
const TOO_MANY_ATTEMPTS = "로그인 시도가 많습니다. 잠시 후 다시 시도해 주세요.";
const UNREACHABLE =
  "로그인 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.";

export default function LoginScreen({
  desktop = false,
}: { desktop?: boolean } = {}) {
  const { t } = useLanguage();
  const [device, setDevice] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(true);
  }, []);
  const [pending, setPending] = useState<"password" | "sso" | null>(null);
  const [error, setError] = useState("");
  async function signInWithPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending("password");
    setError("");
    try {
      const result = await authClient.signIn.username({
        username: String(form.get("username") ?? ""),
        password: String(form.get("password") ?? ""),
      });
      if (result.error) {
        setError(
          result.error.status === 429 ? TOO_MANY_ATTEMPTS : INVALID_CREDENTIALS,
        );
        setPending(null);
        return;
      }
      window.location.replace("/");
    } catch {
      setError(UNREACHABLE);
      setPending(null);
    }
  }

  async function signInWithSso() {
    setPending("sso");
    setError("");
    try {
      const result = await authClient.signIn.social({
        provider: "local-oidc",
        callbackURL: "/",
      });
      if (result.error)
        setError("SSO 로그인을 시작하지 못했습니다. 다시 시도해 주세요.");
    } catch {
      setError("SSO 로그인에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.");
    } finally {
      setPending(null);
    }
  }

  return (
    <main className="loginPage">
      <div className="loginArtwork">
        <img
          loading="eager"
          src="/isu-symbol.svg"
          width="378"
          height="204"
          alt={t("이수그룹")}
        />
        <span aria-hidden="true" className="loginBand" />
      </div>
      <div className="loginCardColumn">
        <section className="loginPanel" aria-labelledby="loginTitle">
          <p className="loginEyebrow">{t("ISU 그룹웨어")}</p>
          <h1 id="loginTitle">{t("로그인")}</h1>
          {device ? (
            <DeviceSignIn onCancel={() => setDevice(false)} />
          ) : (
            <>
              <form
                method="post"
                className="loginForm"
                onSubmit={signInWithPassword}
              >
                <label className="loginField">
                  <span>{t("아이디")}</span>
                  <input
                    name="username"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                  />
                </label>
                <label className="loginField">
                  <span>{t("비밀번호")}</span>
                  <input
                    name="password"
                    type="password"
                    autoComplete="current-password"
                    required
                  />
                </label>
                <button
                  className="loginButton"
                  type="submit"
                  disabled={!ready || pending !== null}
                >
                  {pending === "password" ? t("로그인 중...") : t("로그인")}
                </button>
              </form>
              <button
                className="loginSso"
                type="button"
                onClick={desktop ? () => setDevice(true) : signInWithSso}
                disabled={!ready || pending !== null}
              >
                {pending === "sso" ? t("SSO 연결 중...") : t("SSO로 로그인")}
              </button>
            </>
          )}
          <LanguageSelect />
          <p className="loginNotice">
            {t(
              "로컬 테스트 계정 전용입니다. 실제 사내 인증과 연결되지 않습니다.",
            )}
          </p>
          {error ? (
            <p className="loginError" role="alert">
              {t(error)}
            </p>
          ) : null}
        </section>
      </div>
    </main>
  );
}
