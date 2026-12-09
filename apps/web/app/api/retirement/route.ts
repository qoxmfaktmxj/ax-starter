import {
  retirementCommand,
  retirementQuery,
} from "@/packages/contracts/retirement";
import { resolveRequestContext } from "@/packages/server/auth/context";
import {
  assertJson,
  assertSameOrigin,
  errorResponse,
} from "@/packages/server/http";
import {
  changeRetirement,
  getRetirement,
} from "@/packages/server/retirement/service";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const query = retirementQuery.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return Response.json(await getRetirement(ctx, query), {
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
    const command = retirementCommand.parse(
      await request.json().catch(() => null),
    );
    return Response.json(await changeRetirement(ctx, command));
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
