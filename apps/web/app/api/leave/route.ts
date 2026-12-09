import { leaveCommand, leaveQuery } from "@/packages/contracts/leave";
import { resolveRequestContext } from "@/packages/server/auth/context";
import {
  assertJson,
  assertSameOrigin,
  errorResponse,
} from "@/packages/server/http";
import { changeLeave, getLeaveOverview } from "@/packages/server/leave/service";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const query = leaveQuery.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return Response.json(await getLeaveOverview(ctx, query), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    assertJson(request);
    const ctx = await resolveRequestContext(request.headers);
    const command = leaveCommand.parse(await request.json().catch(() => null));
    return Response.json(await changeLeave(ctx, command));
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
