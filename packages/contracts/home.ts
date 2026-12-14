import { z } from "zod";
import type { DataScope, Permission } from "../core/authz";
import type { EducationDraftSummary } from "./education-requests";
import type { OrganizationOverview } from "./organization";

export const homeModes = ["portal", "work"] as const;
export type HomeMode = (typeof homeModes)[number];
export const homeModeUpdate = z.strictObject({ mode: z.enum(homeModes) });

// GET /api/home 응답. 조회하지 못한 영역은 failed가 true이고 그 데이터는 비어 있다.
export type WorkspaceHome = {
  initialMode: HomeMode;
  permissions: Permission[];
  dataScope: DataScope;
  salaryRead: boolean;
  latestDraft: EducationDraftSummary | null;
  failed: { education: boolean; organization: boolean; approvals: boolean };
  pendingApprovals: { id: string; receipt: string; title: string }[];
  organization: OrganizationOverview["self"];
};
