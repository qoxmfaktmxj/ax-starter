import { useLanguage } from "../i18n/LanguageProvider";
import { ChatUnread } from "./ChatUnread";
import { Dialog } from "@base-ui/react/dialog";
import {
  Children,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent,
  type InputHTMLAttributes,
  type ReactNode,
  type ButtonHTMLAttributes,
  type FormHTMLAttributes,
} from "react";
import { WorkspaceIcon, type WorkspaceIconName } from "./WorkspaceIcon";
import { AppearanceSettings } from "./AppearanceSettings";
import "./workspace.css";

export type MenuLayout = "side" | "top";
export type WorkspaceMenuItem = {
  label: string;
  icon: WorkspaceIconName;
  href: string;
  group?: string;
  active?: boolean;
};

export function WorkspaceShell({
  layout = "side",
  menu,
  homeCurrent = false,
  currentLabel,
  onHome,
  onNavigate,
  scopeLabel,
  search,
  onSignOut,
  children,
}: {
  layout?: MenuLayout;
  menu: WorkspaceMenuItem[];
  homeCurrent?: boolean;
  currentLabel?: string;
  onHome?: () => void;
  onNavigate?: (href: string) => void;
  scopeLabel: string;
  search?: ReactNode;
  onSignOut: () => void | Promise<void>;
  children: ReactNode;
}) {
  const { t } = useLanguage();
  const unreadChat = useContext(ChatUnread);
  const contentId = useId();
  const content = useRef<HTMLElement>(null);
  const rail = useRef<HTMLElement>(null);
  const menuPopup = useRef<HTMLDivElement>(null);
  const returnToTrigger = useRef(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [exitError, setExitError] = useState(false);
  const signOutPending = useRef(false);

  useEffect(() => {
    if (!menuOpen) return;
    const desktop = window.matchMedia("(min-width: 1081px)");
    function closeOnDesktop() {
      if (desktop.matches) setMenuOpen(false);
    }
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, [menuOpen]);

  const groups = new Map<string, WorkspaceMenuItem[]>();
  for (const item of menu) {
    if (!item.group) continue;
    const entries = groups.get(item.group);
    if (entries) entries.push(item);
    else groups.set(item.group, [item]);
  }

  function closeForNavigation() {
    if (menuOpen) {
      // 이어서 열릴 미저장 확인창이 포커스를 받을 수 있게 한다.
      returnToTrigger.current = false;
      setMenuOpen(false);
    }
  }

  function follow(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    closeForNavigation();
    if (href === "/" && onHome) {
      event.preventDefault();
      onHome();
    } else if (onNavigate) {
      event.preventDefault();
      onNavigate(href);
    }
  }

  async function signOut() {
    if (signOutPending.current) return;
    signOutPending.current = true;
    setSigningOut(true);
    setExitError(false);
    closeForNavigation();
    try {
      await onSignOut();
    } catch {
      setExitError(true);
    } finally {
      signOutPending.current = false;
      setSigningOut(false);
    }
  }

  function menuLink(item: WorkspaceMenuItem) {
    return (
      <a
        key={item.href}
        href={item.href}
        aria-current={item.active ? "page" : undefined}
        onClick={(event) => follow(event, item.href)}
      >
        <WorkspaceIcon name={item.icon} />
        <span>{t(item.label)}</span>
        {item.href === "/chat" && unreadChat > 0 && (
          <strong aria-label={t("안 읽은 메시지") + " " + unreadChat}>
            {unreadChat}
          </strong>
        )}
      </a>
    );
  }
  function navigation() {
    return (
      <nav aria-label={t("주 메뉴")} className="workspaceNavigation">
        {Array.from(groups, ([name, entries]) => (
          <div
            className="workspaceMenuGroup"
            key={name}
            role="group"
            aria-label={t(name)}
          >
            <p aria-hidden="true">{t(name)}</p>
            <ul>
              {entries.map((item) => (
                <li key={item.href}>{menuLink(item)}</li>
              ))}
            </ul>
          </div>
        ))}
        <div
          className="workspaceMenuTools"
          role="group"
          aria-label={t("업무 도구")}
        >
          {menu.filter((item) => !item.group).map(menuLink)}
          <AppearanceSettings />
          <button
            type="button"
            disabled={signingOut}
            onClick={() => void signOut()}
          >
            <WorkspaceIcon name="exit" />
            <span>{t("로그아웃")}</span>
          </button>
        </div>
      </nav>
    );
  }

  const utility = (
    <>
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
    <div className="workspaceShell" data-menu={layout}>
      <a
        className="workspaceSkip"
        href={`#${contentId}`}
        onClick={(event) => {
          const heading = content.current?.querySelector("h1");
          if (!heading) return;
          event.preventDefault();
          heading.tabIndex = -1;
          heading.focus();
        }}
      >
        {t("본문 건너뛰기")}
      </a>
      <aside ref={rail} className="workspaceRail" aria-label={t("업무 메뉴")}>
        <div className="workspaceIdentity">
          <a
            className="workspaceBrand"
            href="/"
            aria-label={t("홈")}
            aria-current={homeCurrent ? "page" : undefined}
            onClick={(event) => follow(event, "/")}
          >
            <img src="/isu-symbol.svg" width={50} height={27} alt="" />
          </a>
          <div className="workspaceMobileNav">
            <Dialog.Root
              open={menuOpen}
              onOpenChange={(open) => {
                if (open) returnToTrigger.current = true;
                setMenuOpen(open);
              }}
            >
              <Dialog.Trigger className="workspaceMenuTrigger">
                <WorkspaceIcon name="list" />
                {t("업무 메뉴")}
              </Dialog.Trigger>
              <Dialog.Portal>
                <Dialog.Backdrop className="workspaceMenuBackdrop" />
                <Dialog.Popup
                  ref={menuPopup}
                  className="workspaceMenuPopup"
                  initialFocus={() =>
                    menuPopup.current?.querySelector<HTMLElement>(
                      'a[aria-current="page"]',
                    ) ??
                    menuPopup.current?.querySelector<HTMLElement>("nav a") ??
                    true
                  }
                  finalFocus={() => {
                    if (window.matchMedia("(min-width: 1081px)").matches) {
                      return (
                        rail.current?.querySelector<HTMLElement>(
                          '.workspaceDesktopNav a[aria-current="page"]',
                        ) ??
                        rail.current?.querySelector<HTMLElement>(
                          ".workspaceBrand",
                        )
                      );
                    }
                    return returnToTrigger.current;
                  }}
                >
                  <div className="workspaceMenuTitle">
                    <Dialog.Title>{t("업무 메뉴")}</Dialog.Title>
                    <Dialog.Close>{t("닫기")}</Dialog.Close>
                  </div>
                  {navigation()}
                </Dialog.Popup>
              </Dialog.Portal>
            </Dialog.Root>
            <strong>
              {t(
                currentLabel ??
                  menu.find((item) => item.active)?.label ??
                  "그룹웨어",
              )}
            </strong>
          </div>
          {layout === "top" && <div className="workspaceTopbar">{utility}</div>}
        </div>
        {layout === "top" && search && (
          <div className="workspaceTopbar workspaceSearchBar">{search}</div>
        )}
        <div className="workspaceDesktopNav">{navigation()}</div>
      </aside>
      {layout === "side" && (
        <header className="workspaceTopbar">
          {search}
          {utility}
        </header>
      )}
      <main
        className="workspaceContent"
        id={contentId}
        ref={content}
        tabIndex={-1}
      >
        {exitError && (
          <p role="alert" className="workspaceExitError">
            {t("로그아웃하지 못했습니다. 다시 시도하세요.")}
          </p>
        )}
        {children}
      </main>
    </div>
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
