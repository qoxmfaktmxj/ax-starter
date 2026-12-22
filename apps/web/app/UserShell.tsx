"use client";
import type { ComponentProps } from "react";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { WorkspaceShell } from "@/packages/ui/workspace/Workspace";
import { availableShortcuts, groupwareMenu } from "./home/navigation";
import { scopeLabel, type WorkspaceUser } from "./useWorkspaceUser";

// 로그인한 사용자의 권한으로 메뉴와 조회 범위를 채운 업무 셸.
// 이탈 보호와 본문은 화면이 정한다. 둘 다 기본값이면 PageShell을 쓴다.
export function UserShell({
  me,
  currentHref,
  scope,
  onNavigate,
  ...shell
}: {
  me:
    | (Pick<WorkspaceUser, "permissions" | "dataScope"> &
        Partial<Pick<WorkspaceUser, "fields">>)
    | null;
  currentHref: string;
  scope?: string;
} & Pick<
  ComponentProps<typeof WorkspaceShell>,
  "currentLabel" | "onNavigate" | "onSignOut" | "children"
>) {
  return (
    <WorkspaceShell
      {...shell}
      scopeLabel={scope ?? (me ? scopeLabel(me.dataScope) : "제한")}
      onHome={onNavigate && (() => onNavigate("/"))}
      onNavigate={onNavigate}
      menu={
        me
          ? groupwareMenu(availableShortcuts(me.permissions, me), currentHref)
          : []
      }
    />
  );
}

// 계정 정보를 받기 전이나 받지 못했을 때 본문 대신 보여준다.
export function AccountStatus({ error }: { error: string }) {
  const { t } = useLanguage();
  return (
    <p role={error ? "alert" : "status"}>
      {t(error || "업무 계정을 확인하고 있습니다.")}
    </p>
  );
}
