import { resolveRequestContext } from "@/packages/server/auth/context";
import { workspaceHome } from "@/packages/server/home/workspace";
import { errorResponse } from "@/packages/server/http";

// HR, ERP 시스템 홈(`/?system=`)은 결재 미리보기를 쓰지 않아 결재 목록을 부르지 않는다.
export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    return Response.json(await workspaceHome(ctx, false), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
