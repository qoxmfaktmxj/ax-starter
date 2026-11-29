import { resolveRequestContext } from "@/packages/server/auth/context";
import {
  changeChat,
  markChatRead,
  queryChat,
} from "@/packages/server/chat/service";
import {
  errorResponse,
  assertSameOrigin,
  assertJson,
} from "@/packages/server/http";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    return Response.json(
      await queryChat(
        ctx,
        Object.fromEntries(new URL(request.url).searchParams),
      ),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
async function write(request: Request, read: boolean) {
  try {
    assertSameOrigin(request);
    assertJson(request);
    const ctx = await resolveRequestContext(request.headers);
    const body = await request.json().catch(() => null);
    return Response.json(
      await (read ? markChatRead(ctx, body) : changeChat(ctx, body)),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
export function POST(request: Request) {
  return write(request, false);
}
export function PUT(request: Request) {
  return write(request, true);
}
