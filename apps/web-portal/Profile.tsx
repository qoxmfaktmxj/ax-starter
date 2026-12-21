import type { ComponentProps } from "react";
import { ProfileView } from "../web/app/my-profile/ProfileView";
import { useRemote } from "@/packages/ui/request";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { WorkspacePending } from "@/packages/ui/workspace/WorkspaceAccess";

export default function Profile() {
  const { t } = useLanguage();
  const profile = useRemote<ComponentProps<typeof ProfileView>["data"]>(
    "/api/my-profile/view",
  );
  if (profile.status === 403) return <ProfileView data={null} />;
  if (profile.error) return <p role="alert">{t(profile.error)}</p>;
  if (!profile.data) return <WorkspacePending />;
  return <ProfileView data={profile.data} />;
}
