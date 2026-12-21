"use client";
import { Link } from "react-router-dom";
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
import { HomeInbox } from "./HomeInbox";
import "./home.css";

export default function WorkspaceHome({
  system,
  pendingApprovals,
  failed,
  initialMode,
  dataScope,
  salaryRead,
  permissions,
  latestDraft,
  organization,
}: {
  system?: "hr" | "erp";
  failed: { education: boolean; organization: boolean; approvals: boolean };
  pendingApprovals: { id: string; receipt: string; title: string }[];
  initialMode: HomeMode;
  dataScope: DataScope;
  salaryRead: boolean;
  permissions: Permission[];
  latestDraft: EducationDraftSummary | null;
  organization: OrganizationOverview["self"];
}) {
  const { t, dateFormat } = useLanguage();
  const [mode, setMode] = useState(initialMode);
  const [mobilePane, setMobilePane] = useState<"mail" | "work">("mail");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const inFlight = useRef<Promise<void> | null>(null);
  const available = availableShortcuts(permissions, { dataScope, salaryRead });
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
  const workLinks = available.filter((item) => item.href !== "/mail");
  const mainLinks = workLinks.filter((item) =>
    ["/employees", "/my-requests", "/purchasing"].includes(item.href),
  );
  const canMail = permissions.includes("mail.use");
  const canApprove = permissions.includes("approval.decide");
  const canSwitch = !system && canMail && workLinks.length > 0;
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
        </header>
        {saveError && (
          <p className="homeError" role="alert">
            {t(saveError)}
          </p>
        )}
        {canSwitch && (
          <fieldset className="homePaneSwitch" aria-label={t("업무 화면 전환")}>
            {(["mail", "work"] as const).map((pane) => (
              <label key={pane}>
                <input
                  type="radio"
                  name="home-pane"
                  value={pane}
                  checked={mobilePane === pane}
                  onChange={() => setMobilePane(pane)}
                />
                {t(pane === "mail" ? "메일" : "내 업무")}
              </label>
            ))}
          </fieldset>
        )}
        <div
          className="homeBody"
          data-mobile-pane={canSwitch ? mobilePane : undefined}
        >
          {!system && (canMail || canApprove || canWriteDraft) && (
            <div className="homeOverview">
              {canMail && <HomeInbox />}
              {(canApprove || canWriteDraft) && (
                <div className="homeWorkQueue">
                  {canApprove && (
                    <section
                      className="homePanel"
                      aria-labelledby="home-approval"
                    >
                      <h2 id="home-approval">{t("내 결재함")}</h2>
                      {failed.approvals ? (
                        retry
                      ) : pendingApprovals.length ? (
                        <ul className="homeShortcuts">
                          {pendingApprovals.map(({ id, receipt, title }) => (
                            <li key={id}>
                              <Link to={`/approvals?box=pending&id=${id}`}>
                                <WorkspaceIcon name="inbox" />
                                <span>
                                  <strong>{title}</strong>
                                  <small>{receipt}</small>
                                </span>
                                <span
                                  className="homeArrow"
                                  aria-hidden="true"
                                />
                              </Link>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="homeMeta">
                          {t("현재 처리할 결재가 없습니다.")}
                        </p>
                      )}
                      <Link className="homeTextLink" to="/approvals">
                        {t("처리할 건 열기")}
                      </Link>
                    </section>
                  )}
                  {canWriteDraft && (
                    <section
                      className="homePanel homeDraft"
                      aria-labelledby="home-draft"
                    >
                      <h2 id="home-draft">{t("작성 중인 신청")}</h2>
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
                              {dateFormat.format(
                                new Date(latestDraft.updatedAt),
                              )}
                            </time>
                          </p>
                        </div>
                      ) : (
                        <p className="homeMeta">
                          {t("작성 중인 신청이 없습니다")}
                        </p>
                      )}
                      {!failed.education && (
                        <div className="homeDraftActions">
                          <Link
                            className="homeTextLink"
                            to={
                              latestDraft
                                ? `/my-requests?draft=${encodeURIComponent(latestDraft.id)}`
                                : "/my-requests?new=1"
                            }
                          >
                            <WorkspaceIcon name="edit" />
                            {latestDraft ? t("이어서 작성") : t("새 교육 신청")}
                          </Link>
                          <Link className="homeTextLink" to="/my-requests">
                            {t("내 신청함 전체")}
                          </Link>
                        </div>
                      )}
                    </section>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="homeSecondary">
            {!system && (
              <nav className="homeSystems" aria-label={t("업무 시스템")}>
                {systems
                  .filter((group) =>
                    available.some(
                      (item) => item.group === group.key.toUpperCase(),
                    ),
                  )
                  .map((group) => (
                    <Link key={group.key} to={"/?system=" + group.key}>
                      {t(group.label)}
                    </Link>
                  ))}
                {permissions.includes("mail.use") && (
                  <Link to="/mail">{t("메일")}</Link>
                )}
              </nav>
            )}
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
                    {value === "portal"
                      ? t("전체 바로가기")
                      : t("주요 바로가기")}
                  </ActionButton>
                ))}
              </div>
            )}
            {saving && (
              <span className="homeMeta" role="status">
                {t("홈 모드 저장 중")}
              </span>
            )}

            <div className="homeColumns">
              {(system || mode === "portal") && (
                <section
                  className="homePanel homePortal"
                  aria-labelledby="home-shortcuts"
                >
                  <h2 id="home-shortcuts">{t("업무 바로가기")}</h2>
                  {systemLinks.length ? (
                    <ul className="homeShortcuts">
                      {systemLinks.map(({ label, icon, href, detail }) => (
                        <li key={href}>
                          <Link to={href} aria-label={t(label)}>
                            <WorkspaceIcon name={icon} />
                            <span>
                              <strong>{t(label)}</strong>
                              <small>{t(detail)}</small>
                            </span>
                            <span className="homeArrow" aria-hidden="true" />
                          </Link>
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
                          <Link to="/my-requests?new=1">
                            {t("새 교육 신청")}
                          </Link>
                        )}
                        {canReadOrganization &&
                          permissions.includes("org.manage") && (
                            <>
                              <Link to="/organization?section=accounts">
                                {t("계정 연결")}
                              </Link>
                              <Link to="/organization?section=managers">
                                {t("조직 책임자 지정")}
                              </Link>
                            </>
                          )}
                      </nav>
                    )}
                </section>
              )}
              {!system && mode === "work" && workLinks.length > 0 && (
                <nav className="homeQuickLinks" aria-label={t("업무 바로가기")}>
                  <h2>{t("업무 바로가기")}</h2>
                  {(mainLinks.length ? mainLinks : workLinks.slice(0, 4)).map(
                    (item) => (
                      <Link key={item.href} to={item.href}>
                        {t(item.label)}
                      </Link>
                    ),
                  )}
                </nav>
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
                  <Link className="homeTextLink" to="/my-profile">
                    {t("내 인사정보")}
                  </Link>
                </section>
              )}
              {!system && available.length === 0 && mode === "work" && (
                <p>{t("접근할 수 있는 업무가 없습니다.")}</p>
              )}
            </div>
          </div>
        </div>
      </section>
    </WorkspaceShell>
  );
}
