import { workspaceRoute } from "../../approval-http";
import {
  readPaySchedules,
  changePaySchedule,
} from "@/packages/server/payroll/pay-schedule";
export const GET = workspaceRoute("GET", (ctx, req) =>
  readPaySchedules(ctx, new URL(req.url).searchParams),
);
export const POST = workspaceRoute("POST", (ctx, _req, body) =>
  changePaySchedule(ctx, body),
);
