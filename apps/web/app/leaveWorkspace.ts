"use client";

import { authClient } from "../auth-client";

// 사용자가 승인한 페이지 이동에서만 브라우저의 중복 경고를 건너뛴다.
let leaving = false;
export function isLeavingWorkspace() {
  return leaving;
}

export function leaveWorkspace(href: string) {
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
    const result = await authClient.signOut();
    if (result.error || !result.data?.success) throw new Error("signout");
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
