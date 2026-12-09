import {
  recruitmentCommand,
  recruitmentQuery,
} from "@/packages/contracts/recruiting";
import { resolveRequestContext } from "@/packages/server/auth/context";
import {
  assertJson,
  assertSameOrigin,
  errorResponse,
} from "@/packages/server/http";
import {
  changeRecruiting,
  getRecruiting,
} from "@/packages/server/recruiting/service";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const query = recruitmentQuery.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return Response.json(await getRecruiting(ctx, query), {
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
    const command = recruitmentCommand.parse(
      await request.json().catch(() => null),
    );
    return Response.json(await changeRecruiting(ctx, command));
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
