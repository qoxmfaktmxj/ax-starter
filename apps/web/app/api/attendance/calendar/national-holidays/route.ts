import { workspaceRoute } from "../../../approval-http";
import {
  applyNationalHolidays,
  previewNationalHolidays,
} from "@/packages/server/attendance/national-holidays";

export const GET = workspaceRoute("GET", (ctx, request) =>
  previewNationalHolidays(
    ctx,
    Object.fromEntries(new URL(request.url).searchParams),
  ),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  applyNationalHolidays(ctx, body),
);
