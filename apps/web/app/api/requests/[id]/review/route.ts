import { documentRoute } from "@/apps/web/app/api/approval-http";
import { reviewEducation } from "@/packages/server/education-requests/approval";
export const GET = documentRoute("GET", reviewEducation);
