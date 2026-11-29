import { resolveRequestContext } from "@/packages/server/auth/context";
import { getOrganizationOverview } from "@/packages/server/organization/service";
import { errorResponse } from "@/packages/server/http";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const { self } = await getOrganizationOverview(ctx, "self");
    return Response.json(
      { self },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
