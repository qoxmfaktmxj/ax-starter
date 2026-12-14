import "server-only";
import type { WorkspaceHome } from "@/packages/contracts/home";
import { loadApi } from "../loadApi";

// HR, ERP 시스템 홈(includeApprovals = false)은 결재 미리보기를 쓰지 않아 결재 목록을 부르지 않는 경로를 쓴다.
export function loadWorkspaceHome(includeApprovals: boolean) {
  return loadApi<WorkspaceHome>(
    includeApprovals ? "/api/home" : "/api/home/system",
  );
}
