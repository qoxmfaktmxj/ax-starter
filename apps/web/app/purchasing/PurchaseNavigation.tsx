"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useEffect,
  useState,
  useRef,
  useCallback,
  type ReactNode,
  type RefObject,
} from "react";
import { DirtyDialog } from "@/packages/ui/DirtyDialog";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { isLeavingWorkspace, leaveWorkspace } from "../leaveWorkspace";

type Action = () => void | Promise<void>;
type Draft = {
  dirty: boolean;
  busy?: boolean;
  uncertain?: boolean;
  recovery?: string;
  save?: () => Promise<boolean>;
};
type DraftRef = RefObject<Draft>;
const Context = createContext<{
  unauthorized: () => void;
  register: (ref: DraftRef) => () => void;
  request: (action: Action) => void;
} | null>(null);

export function usePurchaseNavigation() {
  const value = useContext(Context);
  if (!value) throw new Error("PurchaseNavigation is required");
  return value.request;
}
export function usePurchaseExpiry() {
  const context = useContext(Context);
  if (!context) throw new Error("PurchaseNavigation is required");
  return context.unauthorized;
}
export function usePurchaseDraft(state: Draft) {
  const context = useContext(Context);
  const ref = useRef(state);
  useLayoutEffect(() => {
    ref.current = state;
  });
  const register = context?.register;
  useLayoutEffect(() => register?.(ref), [register]);
}

export function PurchaseNavigation({
  children,
}: {
  children: (
    request: (action: Action) => void,
    lastField: RefObject<HTMLElement | null>,
    notice: ReactNode,
    onUncertainExpired: () => void,
  ) => ReactNode;
}) {
  const { t } = useLanguage();
  const drafts = useRef(new Set<DraftRef>());
  const lastField = useRef<HTMLElement | null>(null);
  const pending = useRef<Action | null>(null);
  const [expired, setExpired] = useState<string | null>(null);
  const expiredOnce = useRef(false);
  const expiryHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (expired !== null) expiryHeading.current?.focus();
  }, [expired]);
  const flight = useRef(false);
  const [phase, show] = useState<"none" | "confirm" | "retry">("none");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const register = useCallback((ref: DraftRef) => {
    drafts.current.add(ref);
    return () => {
      drafts.current.delete(ref);
    };
  }, []);
  const active = () => [...drafts.current].map((ref) => ref.current);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (
        !isLeavingWorkspace() &&
        (expired !== null || active().some((d) => d.dirty || d.busy))
      )
        event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [expired]);
  async function perform(action: Action) {
    if (flight.current) return;
    flight.current = true;
    setWorking(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "요청을 처리하지 못했습니다.");
    } finally {
      flight.current = false;
      setWorking(false);
    }
  }
  function request(action: Action) {
    const states = active();
    if (flight.current || states.some((d) => d.busy)) return;
    setError("");
    if (states.some((d) => d.dirty)) {
      pending.current = action;
      show("confirm");
    } else {
      pending.current = null;
      show("none");
      void perform(action);
    }
  }
  function cancel() {
    if (flight.current) return;
    pending.current = null;
    show("none");
  }
  function proceed() {
    if (!pending.current || flight.current) return;
    const action = pending.current;
    pending.current = null;
    show("none");
    void perform(action);
  }
  async function saveAndProceed() {
    if (flight.current || !pending.current) return;
    const save = active().find((d) => d.save)?.save;
    if (!save) return;
    const action = pending.current;
    flight.current = true;
    setWorking(true);
    show("none");
    setError("");
    try {
      if (await save()) {
        pending.current = null;
        await action();
      } else show("retry");
    } catch (e) {
      setError(e instanceof Error ? e.message : "요청을 처리하지 못했습니다.");
      show("retry");
    } finally {
      flight.current = false;
      setWorking(false);
    }
  }
  function unauthorized() {
    if (expiredOnce.current) return;
    expiredOnce.current = true;
    const states = active();
    if (!states.some((d) => d.dirty || d.busy)) {
      leaveWorkspace("/login");
      return;
    }
    pending.current = null;
    setExpired(
      states.flatMap((d) => (d.recovery ? [d.recovery] : [])).join("\n"),
    );
  }
  if (expired !== null)
    return (
      <main className="workspaceAuth">
        <h1 ref={expiryHeading} tabIndex={-1}>
          {t("세션이 만료되었습니다. 작성한 내용을 복사한 후 로그인하세요.")}
        </h1>
        {expired && (
          <label>
            {t("내용")}
            <textarea readOnly value={expired} />
          </label>
        )}
        <ActionButton onClick={() => leaveWorkspace("/login")}>
          {t("입력 버리고 로그인")}
        </ActionButton>
      </main>
    );
  const dirty = active().filter((d) => d.dirty);
  const notice = (
    <>
      {phase === "retry" && (
        <div
          role="group"
          aria-label={t("저장 후 이동")}
          className="purchaseNavigationNotice"
        >
          <ActionButton disabled={working} onClick={cancel}>
            {t("계속 편집")}
          </ActionButton>
          <ActionButton
            primary
            disabled={working}
            onClick={() => void saveAndProceed()}
          >
            {t("저장 후 이동")}
          </ActionButton>
        </div>
      )}
      {error && (
        <p role="alert" className="purchaseNavigationNotice">
          {t(error)}
        </p>
      )}
    </>
  );
  return (
    <Context.Provider value={{ register, request, unauthorized }}>
      {children(request, lastField, notice, unauthorized)}
      <DirtyDialog
        open={phase === "confirm"}
        count={dirty.length}
        onContinue={cancel}
        onDiscard={proceed}
        returnFocusRef={lastField}
        description={
          dirty.some((d) => d.uncertain)
            ? "입고 처리 결과가 확인되지 않았습니다. 이동 후 입고 장부를 확인하세요."
            : undefined
        }
        onSave={
          dirty.length === 1 && dirty[0].save
            ? () => void saveAndProceed()
            : undefined
        }
      />
    </Context.Provider>
  );
}
