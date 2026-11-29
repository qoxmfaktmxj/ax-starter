"use client";

import { useState, type FormEvent } from "react";
import { authClient } from "../../auth-client";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import "./desktop-link.css";
import type { loadReviewer } from "./loadReviewer";

export function DesktopConsent({
  reviewer,
}: {
  reviewer: Awaited<ReturnType<typeof loadReviewer>>;
}) {
  const { language } = useLanguage();
  const label = (ko: string, en: string) => (language === "en" ? en : ko);
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"enter" | "review" | "approved" | "denied">(
    "enter",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const normalized = code.replace(/[\s-]/g, "").toUpperCase();

  async function signIn() {
    setBusy(true);
    setError("");
    try {
      const result = await authClient.signIn.social({
        provider: "local-oidc",
        callbackURL: "/desktop-link",
      });
      if (result.error) throw new Error();
    } catch {
      setError(
        label(
          "SSO 로그인을 시작하지 못했습니다.",
          "Could not start SSO sign-in.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  async function check(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      const response = await fetch(
        "/api/auth/device?user_code=" + encodeURIComponent(normalized),
        { headers: { "X-AX-Desktop-Review": "1" }, cache: "no-store" },
      );
      if (!response.ok) throw new Error();
      const record = await response.json();
      if (record.client_id !== "isu-workspace" || record.status !== "pending")
        throw new Error();
      setStep("review");
    } catch {
      setError(
        label(
          "기기 코드를 확인하세요. 만료됐다면 앱에서 다시 시작하세요.",
          "Check the code. If it expired, start again in the app.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  async function decide(approve: boolean) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      const response = await fetch(
        "/api/auth/device/" + (approve ? "approve" : "deny"),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-AX-Desktop-Review": "1",
          },
          body: JSON.stringify({ userCode: normalized }),
        },
      );
      if (!response.ok) throw new Error();
      setStep(approve ? "approved" : "denied");
    } catch {
      setError(
        label(
          "처리 결과를 확인하지 못했습니다. 앱에서 연결 상태를 확인하세요.",
          "Could not confirm the result. Check the connection in your app.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="desktopConsent">
      <h1>{label("Windows 앱 연결", "Connect the Windows app")}</h1>
      {reviewer.status === "sign-in" && (
        <>
          <p>
            {label(
              "기기를 연결할 업무 계정으로 SSO 로그인하세요.",
              "Sign in with SSO to the workspace account you want to connect.",
            )}
          </p>
          <ActionButton primary disabled={busy} onClick={signIn}>
            {label("SSO로 로그인", "Sign in with SSO")}
          </ActionButton>
        </>
      )}
      {reviewer.status === "forbidden" && (
        <p role="alert">
          {label(
            "이 SSO 계정으로 업무에 접근할 수 없습니다.",
            "This SSO account cannot access the workspace.",
          )}
        </p>
      )}
      {reviewer.status === "ready" && step === "enter" && (
        <form onSubmit={check}>
          <p>
            {label(
              "내 Windows 앱에 표시된 기기 코드를 입력하세요.",
              "Enter the device code shown in your Windows app.",
            )}
          </p>
          <TextField
            label={label("기기 코드", "Device code")}
            value={code}
            autoComplete="off"
            spellCheck={false}
            required
            maxLength={16}
            onChange={(e) => setCode(e.target.value)}
          />
          <ActionButton
            type="submit"
            primary
            disabled={busy || !/^[A-Z0-9]{8}$/.test(normalized)}
          >
            {label("코드 확인", "Verify code")}
          </ActionButton>
        </form>
      )}
      {reviewer.status === "ready" && step === "review" && (
        <>
          <p>
            {label(
              "다음 기기가 현재 계정으로 업무를 조회하고 저장하도록 허용할까요?",
              "Allow this device to view and update work using your account?",
            )}
          </p>
          <dl>
            <dt>{label("앱", "App")}</dt>
            <dd>ISU Workspace</dd>
            <dt>{label("업무 계정", "Workspace account")}</dt>
            <dd>{reviewer.account}</dd>
            <dt>{label("기기 코드", "Device code")}</dt>
            <dd>{normalized}</dd>
          </dl>
          <div className="desktopConsentActions">
            <ActionButton disabled={busy} onClick={() => decide(false)}>
              {label("거부", "Deny")}
            </ActionButton>
            <ActionButton primary disabled={busy} onClick={() => decide(true)}>
              {label("기기 연결 승인", "Approve device")}
            </ActionButton>
          </div>
        </>
      )}
      {step === "approved" && (
        <p role="status">
          {label(
            "연결을 승인했습니다. Windows 앱으로 돌아가세요.",
            "Device approved. Return to your Windows app.",
          )}
        </p>
      )}
      {step === "denied" && (
        <p role="status">
          {label("기기 연결을 거부했습니다.", "Device connection denied.")}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
