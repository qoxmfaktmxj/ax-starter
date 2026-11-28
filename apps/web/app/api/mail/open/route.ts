import { z } from "zod";
import { resolveRequestContext } from "@/packages/server/auth/context";
import {
  assertJson,
  assertSameOrigin,
  errorResponse,
} from "@/packages/server/http";
import { readMail } from "@/packages/server/mail/service";
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    assertJson(request);
    const ctx = await resolveRequestContext(request.headers);
    const { box, id } = z
      .strictObject({ box: z.enum(["inbox", "sent"]), id: z.string().max(64) })
      .parse(await request.json().catch(() => null));
    return Response.json(await readMail(ctx, box, id), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
