"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { DirtyDialog } from "@/packages/ui/DirtyDialog";
import {
  isLeavingWorkspace,
  leaveWorkspace,
  signOutWorkspace,
} from "./leaveWorkspace";

type Transition = () => void | Promise<void>;

export function useDiscardGuard(
  dirty: boolean,
  busy: boolean,
  returnFocusRef: RefObject<HTMLElement | null>,
  onUncertainExpired: () => void,
) {
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<Transition | null>(null);
  const flight = useRef(false);
  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) {
      if (isLeavingWorkspace()) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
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
    dialog: (
      <DirtyDialog
        open={open}
        count={1}
        returnFocusRef={returnFocusRef}
        onDiscard={discard}
        onContinue={cancel}
      />
    ),
  };
}
