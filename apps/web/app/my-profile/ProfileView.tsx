"use client";

import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { WorkspaceShell } from "@/packages/ui/workspace/Workspace";
import { EmployeeStatusBadge } from "@/packages/ui/workspace/EmployeeStatusBadge";
import { availableShortcuts, groupwareMenu } from "../home/navigation";
import { signOutWorkspace } from "../leaveWorkspace";
import { scopeLabel } from "../useWorkspaceUser";
import type { MyProfile } from "@/packages/contracts/my-profile";
import { AttendancePanel } from "./AttendancePanel";
import "./profile.css";

export function ProfileView({ data }: { data: MyProfile | null }) {
  const { t } = useLanguage();
  const profile = data?.profile;
  return (
    <WorkspaceShell
      menu={
        data
          ? groupwareMenu(
              availableShortcuts(data.permissions, data),
              "/my-profile",
            )
          : []
      }
      currentLabel="내 인사정보"
      scopeLabel={data ? scopeLabel(data.dataScope) : "제한"}
      onSignOut={signOutWorkspace}
    >
      <section className="workspaceMain">
        <header className="workspaceHeader">
          <h1>{t("내 인사정보")}</h1>
        </header>
        {data?.permissions.includes("attendance.self") && (
          <AttendancePanel
            teamAllowed={data.permissions.includes("attendance.team")}
          />
        )}
        {!data?.permissions.includes("emp.read") ? (
          data?.permissions.includes("attendance.self") ? null : (
            <p role="alert">{t("인사 정보를 조회할 권한이 없습니다")}</p>
          )
        ) : !profile ? (
          <p role="status">{t("계정에 연결된 사원이 없습니다.")}</p>
        ) : (
          <section aria-label={t("기본 정보")}>
            <h2>{t("기본 정보")}</h2>
            <dl className="profileFacts">
              <div>
                <dt>{t("사번")}</dt>
                <dd>{profile.employeeNo}</dd>
              </div>
              <div>
                <dt>{t("이름")}</dt>
                <dd>{profile.name}</dd>
              </div>
              <div>
                <dt>{t("재직 상태")}</dt>
                <dd>
                  <EmployeeStatusBadge status={profile.status} />
                </dd>
              </div>
              <div>
                <dt>{t("소속 조직")}</dt>
                <dd>{profile.organization ?? t("미지정")}</dd>
              </div>
              <div>
                <dt>{t("부서 소속 법인")}</dt>
                <dd>{profile.corporation ?? t("법인 미배정")}</dd>
              </div>
              <div>
                <dt>{t("조직 책임자")}</dt>
                <dd>{profile.manager ?? t("공석")}</dd>
              </div>
            </dl>
          </section>
        )}
      </section>
    </WorkspaceShell>
  );
}
