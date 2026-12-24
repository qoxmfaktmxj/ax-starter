"use client";

import { useRef, useState, type RefObject } from "react";
import { ConfirmDialog } from "@/packages/ui/ConfirmDialog";
import { DirtyDialog } from "@/packages/ui/DirtyDialog";
import {
  useLeaveWarning,
  leaveWorkspace,
  signOutWorkspace,
} from "./leaveWorkspace";

type Transition = () => void | Promise<void>;

export function useDiscardGuard(
  dirty: boolean,
  busy: boolean,
  returnFocusRef: RefObject<HTMLElement | null>,
  onUncertainExpired?: () => void,
) {
  const [open, setOpen] = useState(false);
  const [expired, setExpired] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<Transition | null>(null);
  const flight = useRef(false);
  useLeaveWarning(() => dirty || busy);
  async function run(action: Transition) {
    if (flight.current) return;
    flight.current = true;
    setLeaving(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "요청을 처리하지 못했습니다. 다시 시도하세요.",
      );
    } finally {
      flight.current = false;
      setLeaving(false);
    }
  }
  function request(action: Transition) {
    if (busy || flight.current || pending.current) return;
    if (!dirty) {
      void run(action);
      return;
    }
    pending.current = action;
    setOpen(true);
  }
  function cancel() {
    pending.current = null;
    setOpen(false);
  }
  function discard() {
    const action = pending.current;
    cancel();
    if (action) void run(action);
  }
  return {
    request,
    navigate: (href: string) => request(() => leaveWorkspace(href)),
    signOut: () =>
      request(() => signOutWorkspace(dirty ? onUncertainExpired : undefined)),
    leaving,
    error,
    /** 저장 요청이 401을 받았을 때 부른다. 입력을 화면에 남긴 채 로그인할지 묻는다. */
    unauthorized: () => setExpired(true),
    dialog: (
      <>
        <DirtyDialog
          open={open}
          count={1}
          returnFocusRef={returnFocusRef}
          onDiscard={discard}
          onContinue={cancel}
        />
        <ConfirmDialog
          open={expired}
          title="세션이 만료되었습니다. 작성한 내용을 복사한 후 로그인하세요."
          confirmLabel="입력 버리고 로그인"
          cancelLabel="계속 편집"
          returnFocusRef={returnFocusRef}
          onConfirm={() => leaveWorkspace("/login")}
          onCancel={() => setExpired(false)}
        />
      </>
    ),
  };
}
