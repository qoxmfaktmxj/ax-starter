import { useLanguage, formatMessage } from "../i18n/LanguageProvider";
import {
  Children,
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type ButtonHTMLAttributes,
  type FormHTMLAttributes,
} from "react";
import { WorkspaceIcon, type WorkspaceIconName } from "./WorkspaceIcon";
import { AppearanceSettings } from "./AppearanceSettings";
import { BRAND_NAME } from "../../core/brand";
import "./workspace.css";

export type MenuLayout = "side" | "top";
type MenuItem = {
  label: string;
  icon: WorkspaceIconName;
  active?: boolean;
  onSelect: () => void;
};

export function WorkspaceShell({
  layout = "side",
  menu,
  homeCurrent = false,
  onHome,
  scopeLabel,
  search,
  onSignOut,
  children,
}: {
  layout?: MenuLayout;
  menu: MenuItem[];
  homeCurrent?: boolean;
  onHome?: () => void;
  scopeLabel: string;
  search?: ReactNode;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const { t } = useLanguage();
  const inlineUtility = layout === "top" && !search;
  const utility = (
    <>
      {" "}
      <small className="workspaceEnvironment">
        {t("가상 데이터 전용 로컬 환경")}
      </small>
      <div className="workspaceProfile">
        <WorkspaceIcon name="user" />
        <span>
          <small>{t("조회 범위")}</small>
          <strong>{t(scopeLabel)}</strong>
        </span>
      </div>
    </>
  );
  return (
    <main className="workspaceShell" data-menu={layout}>
      <aside className="workspaceRail" aria-label={t("업무 메뉴")}>
        <a
          className="workspaceBrand"
          href="/"
          aria-label={t("홈")}
          aria-current={homeCurrent ? "page" : undefined}
          title={formatMessage(t("{0} 홈"), [BRAND_NAME])}
          onClick={(event) => {
            if (
              onHome &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.shiftKey &&
              !event.altKey
            ) {
              event.preventDefault();
              onHome();
            }
          }}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            width="24"
            height="24"
            fill="currentColor"
          >
            <path d="m2 20 8-16h5L7 20zM12 16l3-6 7 10h-7z" />
          </svg>
          <span>{BRAND_NAME}</span>
        </a>
        <nav aria-label={t("주 메뉴")}>
          {menu.map((item) => (
            <button
              type="button"
              key={item.label}
              className={item.active ? "active" : undefined}
              aria-current={item.active ? "page" : undefined}
              aria-label={t(item.label)}
              title={t(item.label)}
              onClick={item.onSelect}
            >
              <WorkspaceIcon name={item.icon} />
              <span>{t(item.label)}</span>
            </button>
          ))}
          <AppearanceSettings />
        </nav>
        {inlineUtility && utility}
        <button
          type="button"
          className="workspaceSignOut"
          aria-label={t("로그아웃")}
          title={t("로그아웃")}
          onClick={onSignOut}
        >
          <WorkspaceIcon name="exit" />
        </button>
      </aside>
      {!inlineUtility && (
        <header className="workspaceTopbar">
          {search}
          {utility}
        </header>
      )}
      {children}
    </main>
  );
}

export function ActionButton({
  pending = false,
  pendingLabel,
  children,
  disabled,
  primary = false,
  size = "regular",
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  pending?: boolean;
  pendingLabel?: string;
  primary?: boolean;
  size?: "compact" | "regular" | "large";
}) {
  return (
    <button
      {...props}
      type={type}
      data-size={size}
      data-action={primary ? "primary" : "secondary"}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
    >
      {pending && <span className="workSpinner" aria-hidden="true" />}
      {pending && pendingLabel ? pendingLabel : children}
    </button>
  );
}

export function SaveButton({
  count,
  pending,
  ...props
}: Pick<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "disabled" | "onClick" | "onPointerDown"
> & {
  count: number;
  pending?: boolean;
}) {
  const { t } = useLanguage();
  return (
    <ActionButton
      {...props}
      className="workSaveButton"
      primary
      pending={pending}
      pendingLabel={t("저장 중")}
    >
      {t("저장")} {count}
      {t("건")}
    </ActionButton>
  );
}

export function SearchPanel({
  children,
  pending = false,
  disabled,
  onSubmit,
  ...props
}: FormHTMLAttributes<HTMLFormElement> & {
  pending?: boolean;
  disabled?: boolean;
}) {
  const { t } = useLanguage();
  return (
    <form
      {...props}
      className="workspaceFilters"
      aria-busy={pending}
      onSubmit={(event) => {
        if (disabled || pending) {
          event.preventDefault();
          return;
        }
        onSubmit?.(event);
      }}
    >
      {children}
      <ActionButton
        type="submit"
        pending={pending}
        pendingLabel={t("조회 중")}
        disabled={disabled}
      >
        {t("조회")}
      </ActionButton>
    </form>
  );
}

export function GridLayout({ children }: { children: ReactNode }) {
  const panels = Children.toArray(children);
  return (
    <div className="workGridLayout" data-count={panels.length}>
      {panels}
    </div>
  );
}

export function GridPanel({
  title,
  children,
}: {
  title?: string;
  children: ReactNode;
}) {
  const { t } = useLanguage();
  return (
    <section className="workspaceTablePanel" aria-label={title && t(title)}>
      {title && <h2 className="workPanelTitle">{t(title)}</h2>}
      {children}
    </section>
  );
}

export function TextField({
  label,
  hint,
  error,
  id,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  hint?: string;
  error?: string;
}) {
  const { t } = useLanguage();
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const description = error || hint;
  return (
    <div className="workField">
      <label htmlFor={inputId}>
        {t(label)}
        <input
          {...props}
          id={inputId}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={
            description ? inputId + "-help" : props["aria-describedby"]
          }
        />
      </label>
      {description && (
        <small id={inputId + "-help"} role={error ? "alert" : undefined}>
          {t(description)}
        </small>
      )}
    </div>
  );
}
