import type { ComponentProps } from "react";
import { ProfileView } from "../web/app/my-profile/ProfileView";
import { useRemote } from "../web/app/approvals/client";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";

export default function Profile() {
  const { t } = useLanguage();
  const profile = useRemote<ComponentProps<typeof ProfileView>["data"]>(
    "/api/my-profile/view",
  );
  if (profile.status === 403) return <ProfileView data={null} />;
  if (profile.error) return <p role="alert">{t(profile.error)}</p>;
  if (!profile.data)
    return <p role="status">{t("권한을 확인하고 있습니다.")}</p>;
  return <ProfileView data={profile.data} />;
}
