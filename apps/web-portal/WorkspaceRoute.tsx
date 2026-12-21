import { useLayoutEffect, type ReactNode } from "react";
import { useBlocker, useLocation, useNavigate } from "react-router-dom";
import { DirtyDialog } from "@/packages/ui/DirtyDialog";
import { WorkspaceHost } from "@/packages/ui/workspace/Workspace";
import { WorkspacePending } from "@/packages/ui/workspace/WorkspaceAccess";
import { signOutWorkspace, hasUnsavedWork } from "../web/app/leaveWorkspace";
import {
  WorkspaceUserContext,
  useWorkspaceSession,
} from "../web/app/useWorkspaceUser";

// 같은 문서의 앵커 이동과 채팅방 전환은 본문의 편집 상태를 유지한다.
export function workspacePageKey({
  pathname,
  search,
}: {
  pathname: string;
  search: string;
}) {
  return pathname === "/chat" ? pathname : pathname + search;
}

export function WorkspaceRoute({ children }: { children: ReactNode }) {
  const session = useWorkspaceSession();
  if (!session.me && !session.authError) return <WorkspacePending />;
  return (
    <WorkspaceUserContext.Provider value={session}>
      {children}
    </WorkspaceUserContext.Provider>
  );
}

export function PortalWorkspace({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const blocker = useBlocker(
    ({ historyAction, currentLocation, nextLocation }) => {
      if (workspacePageKey(currentLocation) === workspacePageKey(nextLocation))
        return false;
      if (historyAction !== "POP" && nextLocation.state?.approved) return false;
      return hasUnsavedWork();
    },
  );
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [location.pathname]);
  return (
    <WorkspaceHost
      currentHref={location.pathname + location.search}
      navigate={(href) => void navigate(href)}
      signOut={signOutWorkspace}
    >
      {children}
      {blocker.state === "blocked" && (
        <DirtyDialog
          open
          count={1}
          onContinue={blocker.reset}
          onDiscard={blocker.proceed}
        />
      )}
    </WorkspaceHost>
  );
}
