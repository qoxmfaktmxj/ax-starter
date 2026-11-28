import { mailboxQuery } from "@/packages/contracts/mail";
import { resolveRequestContext } from "@/packages/server/auth/context";
import {
  assertJson,
  assertSameOrigin,
  errorResponse,
} from "@/packages/server/http";
import { listMail, sendMail } from "@/packages/server/mail/service";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const { box, page } = mailboxQuery.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return Response.json(await listMail(ctx, box, page), {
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
    return Response.json(
      await sendMail(ctx, await request.json().catch(() => null)),
    );
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
