"use client";
import { useLanguage } from "../../../../packages/ui/i18n/LanguageProvider";

import { useRef, useState } from "react";
import type { EducationDraftSummary } from "../../../../packages/contracts/education-requests";
import type { HomeMode } from "../../../../packages/contracts/home";
import type { OrganizationOverview } from "../../../../packages/contracts/organization";
import type { DataScope, Permission } from "../../../../packages/core/authz";
import {
  ActionButton,
  WorkspaceShell,
} from "../../../../packages/ui/workspace/Workspace";
import { WorkspaceIcon } from "../../../../packages/ui/workspace/WorkspaceIcon";
import { availableShortcuts, groupwareMenu } from "./navigation";
import { signOutWorkspace } from "../leaveWorkspace";
import { scopeLabel } from "../useWorkspaceUser";
import "./home.css";

export default function WorkspaceHome({
  system,
  pendingApprovals,
  failed,
  initialMode,
  dataScope,
  permissions,
  latestDraft,
  organization,
}: {
  system?: "hr" | "erp";
  failed: { education: boolean; organization: boolean; approvals: boolean };
  pendingApprovals: { id: string; receipt: string; title: string }[];
  initialMode: HomeMode;
  dataScope: DataScope;
  permissions: Permission[];
  latestDraft: EducationDraftSummary | null;
  organization: OrganizationOverview["self"];
}) {
  const { t, dateFormat } = useLanguage();
  const [mode, setMode] = useState(initialMode);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const inFlight = useRef<Promise<void> | null>(null);
  const available = availableShortcuts(permissions);
  const canWriteDraft = permissions.includes("education.draft");
  const canReadOrganization = permissions.includes("emp.read");

  const systems = [
    {
      key: "hr",
      label: "HR 시스템",
    },
    {
      key: "erp",
      label: "ERP 시스템",
    },
  ] as const;
  const systemLinks = system
    ? available.filter((item) => item.group === system.toUpperCase())
    : available;
  const workLinks =
    available.length > 1
      ? available.filter((item) => item.href !== "/mail")
      : available;
  const title =
    systems.find((item) => item.key === system)?.label ?? "그룹웨어";

  async function saveMode(next: HomeMode) {
    setSaveError("");
    setSaving(true);
    try {
      const response = await fetch("/api/home/mode", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: next }),
        keepalive: true,
      });
      if (response.status === 401) {
        window.location.assign("/login");
        return;
      }
      if (!response.ok) throw new Error();
      setMode(next);
    } catch {
      setSaveError(
        "홈 모드 저장을 확인하지 못했습니다. 원하는 모드를 다시 선택해 주세요.",
      );
    } finally {
      setSaving(false);
      inFlight.current = null;
    }
  }

  function selectMode(next: HomeMode) {
    if (inFlight.current || (mode === next && !saveError)) return;
    inFlight.current = saveMode(next);
  }

  async function signOut() {
    await inFlight.current;
    await signOutWorkspace();
  }

  const retry = (
    <div role="alert" className="homeLoadError">
      <p>{t("조회하지 못했습니다. 다시 조회하세요.")}</p>
      <ActionButton onClick={() => window.location.reload()}>
        {t("다시 조회")}
      </ActionButton>
    </div>
  );
  return (
    <WorkspaceShell
      homeCurrent={!system}
      scopeLabel={scopeLabel(dataScope)}
      onSignOut={signOut}
      currentLabel={title}
      menu={groupwareMenu(available)}
    >
      <section className="workspaceMain homeWorkspace">
        <header className="workspaceHeader homeHeader">
          <h1>{t(title)}</h1>
          {!system && (
            <div
              className="homeModes"
              role="group"
              aria-label={t("홈 모드")}
              aria-busy={saving}
            >
              {(["portal", "work"] as const).map((value) => (
                <ActionButton
                  key={value}
                  type="button"
                  aria-pressed={mode === value}
                  aria-disabled={saving || undefined}
                  onClick={() => selectMode(value)}
                >
                  {value === "portal" ? t("포털") : t("내 업무")}
                </ActionButton>
              ))}
            </div>
          )}
          {saving && (
            <span className="homeMeta" role="status">
              {t("홈 모드 저장 중")}
            </span>
          )}
        </header>
        {saveError && (
          <p className="homeError" role="alert">
            {t(saveError)}
          </p>
        )}
        {!system && (
          <nav className="homeSystems" aria-label={t("업무 시스템")}>
            {systems
              .filter((group) =>
                available.some(
                  (item) => item.group === group.key.toUpperCase(),
                ),
              )
              .map((group) => (
                <a key={group.key} href={"/?system=" + group.key}>
                  {t(group.label)}
                </a>
              ))}
            {permissions.includes("mail.use") && (
              <a href="/mail">{t("메일")}</a>
            )}
          </nav>
        )}
        <div className="homeColumns">
          {system || mode === "portal" ? (
            <section
              className="homePanel homePortal"
              aria-labelledby="home-shortcuts"
            >
              <h2 id="home-shortcuts">{t("업무 바로가기")}</h2>
              {systemLinks.length ? (
                <ul className="homeShortcuts">
                  {systemLinks.map(({ label, icon, href, detail }) => (
                    <li key={href}>
                      <a href={href} aria-label={t(label)}>
                        <WorkspaceIcon name={icon} />
                        <span>
                          <strong>{t(label)}</strong>
                          <small>{t(detail)}</small>
                        </span>
                        <span className="homeArrow" aria-hidden="true" />
                      </a>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>{t("접근할 수 있는 업무가 없습니다.")}</p>
              )}
              {system === "hr" &&
                (canWriteDraft || permissions.includes("org.manage")) && (
                  <nav
                    className="homeTaskLinks"
                    aria-label={t("인사 업무 바로가기")}
                  >
                    {canWriteDraft && (
                      <a href="/my-requests?new=1">{t("새 교육 신청")}</a>
                    )}
                    {canReadOrganization &&
                      permissions.includes("org.manage") && (
                        <>
                          <a href="/organization?section=accounts">
                            {t("계정 연결")}
                          </a>
                          <a href="/organization?section=managers">
                            {t("조직 책임자 지정")}
                          </a>
                        </>
                      )}
                  </nav>
                )}
            </section>
          ) : canWriteDraft ? (
            <section
              className="homePanel homeDraft"
              aria-labelledby="home-draft"
            >
              <h2 id="home-draft">{t("교육 신청")}</h2>
              {failed.education ? (
                retry
              ) : latestDraft ? (
                <div className="homeDraftBody">
                  <p className="homeDraftTitle">
                    {latestDraft.course?.name ?? t("과정 미선택")}
                  </p>
                  <p className="homeMeta">
                    {t("최근 저장")}{" "}
                    <time dateTime={latestDraft.updatedAt}>
                      {dateFormat.format(new Date(latestDraft.updatedAt))}
                    </time>
                  </p>
                </div>
              ) : (
                <p className="homeMeta">{t("작성 중인 신청이 없습니다")}</p>
              )}
              {!failed.education && (
                <div className="homeDraftActions">
                  <a
                    className="homePrimary"
                    href={
                      latestDraft
                        ? `/my-requests?draft=${encodeURIComponent(latestDraft.id)}`
                        : "/my-requests?new=1"
                    }
                  >
                    <WorkspaceIcon name="edit" />
                    {latestDraft ? t("이어서 작성") : t("새 교육 신청")}
                  </a>
                  <a className="homeTextLink" href="/my-requests">
                    {t("내 신청함 전체")}
                  </a>
                </div>
              )}
            </section>
          ) : (
            !permissions.includes("approval.decide") &&
            (available.length ? (
              <section className="homePanel">
                <h2>{t("내 업무")}</h2>
                {workLinks.map((item) => (
                  <a key={item.href} className="homeTextLink" href={item.href}>
                    {item.href === "/mail"
                      ? t("받은편지함 열기")
                      : t(item.label)}
                  </a>
                ))}
              </section>
            ) : (
              <p>{t("접근할 수 있는 업무가 없습니다.")}</p>
            ))
          )}
          {!system &&
            mode === "work" &&
            permissions.includes("approval.decide") && (
              <section className="homePanel" aria-labelledby="home-approval">
                <h2 id="home-approval">{t("내 결재함")}</h2>
                {failed.approvals ? (
                  retry
                ) : pendingApprovals.length ? (
                  <ul className="homeShortcuts">
                    {pendingApprovals.map(({ id, receipt, title }) => (
                      <li key={id}>
                        <a href={`/approvals?box=pending&id=${id}`}>
                          <WorkspaceIcon name="inbox" />
                          <span>
                            <strong>{title}</strong>
                            <small>{receipt}</small>
                          </span>
                          <span className="homeArrow" aria-hidden="true" />
                        </a>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="homeMeta">
                    {t("현재 처리할 결재가 없습니다.")}
                  </p>
                )}
                <a className="homeTextLink" href="/approvals">
                  {t("처리할 건 열기")}
                </a>
              </section>
            )}
          {canReadOrganization && system !== "erp" && (
            <section
              className="homePanel homeAffiliation"
              aria-labelledby="home-affiliation"
            >
              <h2 id="home-affiliation">{t("내 소속")}</h2>
              {failed.organization ? (
                retry
              ) : organization.organization ? (
                <dl>
                  <div>
                    <dt>{t("소속 조직")}</dt>
                    <dd>{organization.organization.name}</dd>
                  </div>
                  <div>
                    <dt>{t("조직 책임자")}</dt>
                    <dd>{organization.manager?.name ?? t("공석")}</dd>
                  </div>
                </dl>
              ) : (
                <p className="homeMeta">
                  {t("계정에 연결된 소속이 없습니다.")}
                </p>
              )}
              <a className="homeTextLink" href="/my-profile">
                {t("내 인사정보")}
              </a>
            </section>
          )}
        </div>
      </section>
    </WorkspaceShell>
  );
}
