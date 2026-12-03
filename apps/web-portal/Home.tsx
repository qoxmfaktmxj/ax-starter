import type { ComponentProps } from "react";
import { useSearchParams } from "react-router-dom";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import WorkspaceHome from "../web/app/home/WorkspaceHome";
import { useRemote } from "../web/app/approvals/client";

export default function Home() {
  const { t } = useLanguage();
  const [params] = useSearchParams();
  const system = params.get("system");
  const home =
    useRemote<Omit<ComponentProps<typeof WorkspaceHome>, "system">>(
      "/api/home",
    );
  if (home.error)
    return (
      <main className="workspaceAuth">
        <p role="alert">
          {t(
            home.status === 403
              ? "업무 계정에 접근할 수 없습니다."
              : home.error,
          )}
        </p>
        <a href="/login">{t("로그인으로 이동")}</a>
      </main>
    );
  if (!home.data) return <p role="status">{t("권한을 확인하고 있습니다.")}</p>;
  return (
    <WorkspaceHome
      {...home.data}
      system={system === "hr" || system === "erp" ? system : undefined}
    />
  );
}
