import "server-only";
import type { WorkspaceHome } from "@/packages/contracts/home";
import { loadApi } from "../loadApi";

// HR, ERP 시스템 홈(includeApprovals = false)은 결재 미리보기를 쓰지 않는다(TS workspaceHome과 같은 빈 영역).
export async function loadWorkspaceHome(includeApprovals: boolean) {
  const home = await loadApi<WorkspaceHome>("/api/home");
  if (!home || includeApprovals) return home;
  return {
    ...home,
    pendingApprovals: [],
    failed: { ...home.failed, approvals: false },
  };
}
