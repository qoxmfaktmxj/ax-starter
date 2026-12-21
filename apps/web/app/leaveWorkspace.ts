"use client";

import { signOut } from "./auth-client";
import { useLayoutEffect } from "react";

let navigate: ((href: string) => boolean) | undefined;
export function setWorkspaceNavigation(handler: (href: string) => boolean) {
  navigate = handler;
}

const warnings = new Set<() => boolean>();
export function hasUnsavedWork() {
  return [...warnings].some((warn) => warn());
}

// 같은 문서의 뒤로/앞으로 이동과 탭을 닫을 때 같은 편집 상태를 검사한다.
export function useLeaveWarning(shouldWarn: () => boolean) {
  useLayoutEffect(() => {
    warnings.add(shouldWarn);
    function warn(event: BeforeUnloadEvent) {
      if (!leaving && shouldWarn()) {
        event.preventDefault();
        event.returnValue = "";
      }
    }
    window.addEventListener("beforeunload", warn);
    return () => {
      warnings.delete(shouldWarn);
      window.removeEventListener("beforeunload", warn);
    };
  }, [shouldWarn]);
}

// 사용자가 승인한 페이지 이동에서만 브라우저의 중복 경고를 건너뛴다.
let leaving = false;
export function leaveWorkspace(href: string) {
  if (navigate?.(href)) return;
  leaving = true;
  const reset = () => {
    leaving = false;
  };
  window.addEventListener("pageshow", reset, { once: true });
  try {
    window.location.assign(href);
  } catch (error) {
    reset();
    throw error;
  } finally {
    window.setTimeout(() => {
      reset();
      window.removeEventListener("pageshow", reset);
    }, 0);
  }
}

let signOutFlight: Promise<void> | undefined;
export function signOutWorkspace(
  onUncertainExpired?: () => void,
): Promise<void> {
  if (signOutFlight) return signOutFlight;
  signOutFlight = endSession(onUncertainExpired).finally(() => {
    signOutFlight = undefined;
  });
  return signOutFlight;
}
async function endSession(onUncertainExpired?: () => void) {
  try {
    if (!(await signOut())) throw new Error("signout");
  } catch {
    // 응답이 유실됐어도 서버에서는 이미 세션을 종료했을 수 있다.
    const session = await fetch("/api/me", { cache: "no-store" }).catch(
      () => null,
    );
    if (session?.status !== 401)
      throw new Error("로그아웃하지 못했습니다. 다시 시도하세요.");
    if (onUncertainExpired) {
      onUncertainExpired();
      return;
    }
  }
  leaveWorkspace("/login");
}
