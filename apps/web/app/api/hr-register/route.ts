import {
  hrRegisterCommand,
  hrRegisterQuery,
} from "@/packages/contracts/hr-register";
import { resolveRequestContext } from "@/packages/server/auth/context";
import {
  assertJson,
  assertSameOrigin,
  errorResponse,
} from "@/packages/server/http";
import {
  getHrRegister,
  saveHrRegister,
} from "@/packages/server/hr-register/service";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const filters = hrRegisterQuery.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return Response.json(await getHrRegister(ctx, filters), {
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
    const command = hrRegisterCommand.parse(
      await request.json().catch(() => null),
    );
    return Response.json(await saveHrRegister(ctx, command));
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
