import { usePendingShell } from "./Workspace";
import { readMenuLayout } from "../appearance";
import { useLanguage } from "../i18n/LanguageProvider";
import "./workspace.css";
import "./workspace-access.css";

const shield = "M24 4 40 10v11c0 11-6 18-16 23C14 39 8 32 8 21V10Z";

export function AccessProgress() {
  const { t } = useLanguage();
  return (
    <div className="accessProgress" role="status">
      <svg viewBox="0 0 48 48" width="52" height="52" aria-hidden="true">
        <path d={shield} className="accessShield" />
        <path d={shield} className="accessTrace" pathLength="100" />
        <rect x="18" y="21" width="12" height="10" rx="2" />
        <path d="M20 21v-3a4 4 0 0 1 8 0v3" />
      </svg>
      {t("권한을 확인하고 있습니다.")}
    </div>
  );
}

export function WorkspacePending() {
  const inside = usePendingShell();
  return inside ? (
    <div className="workspacePending">
      <AccessProgress />
    </div>
  ) : (
    <WorkspaceAccess />
  );
}

export function WorkspaceAccess({ error }: { error?: string }) {
  const { t } = useLanguage();
  const layout = readMenuLayout();
  const tools = <div className="workspaceTopbar" aria-hidden="true" />;
  return (
    <div className="workspaceShell workspaceAccess" data-menu={layout}>
      <div className="workspaceRail" aria-hidden="true">
        <div className="workspaceIdentity">
          <span className="workspaceBrand">
            <img src="/isu-symbol.svg" width={50} height={27} alt="" />
          </span>
          {layout === "top" && tools}
        </div>
        {!error && (
          <div className="workspaceDesktopNav">
            <div className="workspaceNavigation">
              {[1, 2, 3, 4, 5].map((index) => (
                <span key={index} />
              ))}
            </div>
          </div>
        )}
      </div>
      {layout === "side" && tools}
      <main className="workspaceContent">
        {error ? (
          <div>
            <p role="alert">{t(error)}</p>
            <a href="/login">{t("로그인으로 이동")}</a>
          </div>
        ) : (
          <AccessProgress />
        )}
      </main>
    </div>
  );
}
