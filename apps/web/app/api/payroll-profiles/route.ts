import {
  payrollProfileCommand,
  payrollProfileQuery,
} from "@/packages/contracts/payroll-profiles";
import { resolveRequestContext } from "@/packages/server/auth/context";
import {
  assertJson,
  assertSameOrigin,
  errorResponse,
} from "@/packages/server/http";
import {
  changePayrollProfile,
  getPayrollProfiles,
} from "@/packages/server/payroll-profiles/service";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const query = payrollProfileQuery.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return Response.json(await getPayrollProfiles(ctx, query), {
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
    const command = payrollProfileCommand.parse(
      await request.json().catch(() => null),
    );
    return Response.json(await changePayrollProfile(ctx, command));
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
