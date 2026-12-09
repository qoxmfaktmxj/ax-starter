import {
  personnelCommand,
  personnelQuery,
} from "@/packages/contracts/personnel";
import { resolveRequestContext } from "@/packages/server/auth/context";
import {
  assertJson,
  assertSameOrigin,
  errorResponse,
} from "@/packages/server/http";
import {
  changePersonnel,
  getPersonnel,
} from "@/packages/server/personnel/service";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const query = personnelQuery.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return Response.json(await getPersonnel(ctx, query), {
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
    const command = personnelCommand.parse(
      await request.json().catch(() => null),
    );
    return Response.json(await changePersonnel(ctx, command));
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
