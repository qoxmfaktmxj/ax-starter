import { workspaceRoute } from "../../approval-http";
import { readTeamAttendance } from "@/packages/server/attendance/service";
export const GET = workspaceRoute("GET", (ctx, request) => {
  const params = new URL(request.url).searchParams;
  return readTeamAttendance(ctx, params.get("date"), params.get("page"));
});
