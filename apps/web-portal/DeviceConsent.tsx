import type { ComponentProps } from "react";
import { DesktopConsent } from "../web/app/desktop-link/DesktopConsent";
import { useRemote } from "../web/app/approvals/client";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";

export default function DeviceConsent() {
  const { t } = useLanguage();
  const reviewer = useRemote<ComponentProps<typeof DesktopConsent>["reviewer"]>(
    "/api/desktop-reviewer",
  );
  if (reviewer.error) return <p role="alert">{t(reviewer.error)}</p>;
  if (!reviewer.data)
    return <p role="status">{t("권한을 확인하고 있습니다.")}</p>;
  return <DesktopConsent reviewer={reviewer.data} />;
}
