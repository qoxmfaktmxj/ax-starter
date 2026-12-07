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

const products = [
  "세제 원료 LAB",
  "전고체전지 소재 황화리튬",
  "고다층 인쇄회로기판",
  "브라운스톤 주거 건축",
  "효소대체치료제",
  "기업 인사 솔루션",
] as const;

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
  const [passwordError, setPasswordError] = useState("");
  const [ssoError, setSsoError] = useState("");
  const credentialHint =
    passwordError === INVALID_CREDENTIALS ? "login-password-error" : undefined;
  async function signInWithPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending("password");
    setPasswordError("");
    setSsoError("");
    try {
      const result = await authClient.signIn.username({
        username: String(form.get("username") ?? ""),
        password: String(form.get("password") ?? ""),
      });
      if (result.error) {
        setPasswordError(
          result.error.status === 429 ? TOO_MANY_ATTEMPTS : INVALID_CREDENTIALS,
        );
        setPending(null);
        return;
      }
      window.location.replace("/");
    } catch {
      setPasswordError(UNREACHABLE);
      setPending(null);
    }
  }

  async function signInWithSso() {
    setPending("sso");
    setPasswordError("");
    setSsoError("");
    if (desktop) {
      setDevice(true);
      setPending(null);
      return;
    }
    try {
      const result = await authClient.signIn.social({
        provider: "local-oidc",
        callbackURL: "/",
      });
      if (result.error)
        setSsoError("SSO 로그인을 시작하지 못했습니다. 다시 시도해 주세요.");
    } catch {
      setSsoError(
        "SSO 로그인에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.",
      );
    } finally {
      setPending(null);
    }
  }

  return (
    <main className="loginPage">
      <span aria-hidden="true" className="loginBand" />
      <div className="loginLayout">
        <div className="loginArtwork">
          <img
            loading="eager"
            src="/images/isu-signature.svg"
            width="452"
            height="100"
            alt={t("이수그룹") + " - Challenge the Future, Share the Future"}
          />
          <figure className="loginExhibit">
            <img
              src="/images/isu-affiliates.webp"
              width="1983"
              height="793"
              alt={t("여섯 계열사의 대표 사업을 나타내는 소재와 모형")}
            />
            <figcaption>
              {products.map((product) => (
                <span key={product}>{t(product)}</span>
              ))}
            </figcaption>
          </figure>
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
                  onInput={() => {
                    if (credentialHint) setPasswordError("");
                  }}
                >
                  <label className="loginField">
                    <span>{t("아이디")}</span>
                    <input
                      name="username"
                      aria-describedby={credentialHint}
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
                      aria-describedby={credentialHint}
                      type="password"
                      autoComplete="current-password"
                      required
                    />
                  </label>
                  {passwordError && (
                    <p
                      className="loginError"
                      id="login-password-error"
                      role="alert"
                    >
                      {t(passwordError)}
                    </p>
                  )}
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
                  onClick={signInWithSso}
                  disabled={!ready || pending !== null}
                >
                  {pending === "sso" ? t("SSO 연결 중...") : t("SSO로 로그인")}
                </button>
                {ssoError && (
                  <p className="loginError" role="alert">
                    {t(ssoError)}
                  </p>
                )}
              </>
            )}
            <LanguageSelect />
            <p className="loginNotice">
              {t(
                "로컬 테스트 계정 전용입니다. 실제 사내 인증과 연결되지 않습니다.",
              )}
            </p>
          </section>
        </div>
      </div>
    </main>
  );
}
