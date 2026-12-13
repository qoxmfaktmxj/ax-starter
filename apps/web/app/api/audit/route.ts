import { listAuditEvents } from "@/packages/server/audit/service";
import { resolveRequestContext } from "@/packages/server/auth/context";
import { errorResponse } from "@/packages/server/http";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const url = new URL(request.url);
    const rows = await listAuditEvents(ctx, {
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
    });
    return Response.json({ rows });
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
