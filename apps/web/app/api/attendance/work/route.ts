import { workspaceRoute } from "../../approval-http";
import { readWork, changeWork } from "@/packages/server/attendance/work";
export const GET = workspaceRoute("GET", (ctx, r) => {
  const p = new URL(r.url).searchParams;
  return readWork(ctx, p.get("employeeNo"), p.get("date"));
});
export const POST = workspaceRoute("POST", (ctx, _r, body) =>
  changeWork(ctx, body),
);
