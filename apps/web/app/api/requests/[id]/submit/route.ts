import { documentRoute } from "@/apps/web/app/api/approval-http";
import { submitEducation } from "@/packages/server/education-requests/approval";
export const POST = documentRoute("POST", submitEducation);
