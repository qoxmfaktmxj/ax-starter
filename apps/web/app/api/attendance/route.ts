import { workspaceRoute } from "../approval-http";
import {
  readAttendance,
  recordPunch,
} from "@/packages/server/attendance/service";
export const GET = workspaceRoute("GET", (ctx, request) =>
  readAttendance(ctx, new URL(request.url).searchParams.get("date")),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  recordPunch(ctx, body),
);
