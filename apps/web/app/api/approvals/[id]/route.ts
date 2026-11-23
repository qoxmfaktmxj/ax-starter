import { documentRoute } from "@/apps/web/app/api/approval-http";
import { approvalDetail } from "@/packages/server/approvals/detail";
export const GET = documentRoute("GET", approvalDetail);
