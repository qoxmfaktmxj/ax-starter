import { workspaceRoute } from "../../approval-http";
import {
  assignWorkRegime,
  readWorkRegimes,
} from "@/packages/server/attendance/regimes";

export const GET = workspaceRoute("GET", (ctx, request) => {
  const { searchParams } = new URL(request.url);
  return readWorkRegimes(
    ctx,
    searchParams.get("employeeNo"),
    searchParams.get("date"),
  );
});
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  assignWorkRegime(ctx, body),
);
