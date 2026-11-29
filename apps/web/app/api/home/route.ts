import { resolveRequestContext } from "@/packages/server/auth/context";
import { workspaceHome } from "@/packages/server/home/workspace";
import { errorResponse } from "@/packages/server/http";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    return Response.json(await workspaceHome(ctx, true), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
