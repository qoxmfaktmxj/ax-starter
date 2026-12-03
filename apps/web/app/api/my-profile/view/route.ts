import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { myProfile } from "@/packages/server/organization/my-profile";

export const GET = workspaceRoute("GET", myProfile);
