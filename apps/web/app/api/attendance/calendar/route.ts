import { workspaceRoute } from "../../approval-http";
import {
  readWorkCalendar,
  saveWorkCalendar,
} from "@/packages/server/attendance/calendar";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readWorkCalendar(ctx, Object.fromEntries(new URL(request.url).searchParams)),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  saveWorkCalendar(ctx, body),
);
