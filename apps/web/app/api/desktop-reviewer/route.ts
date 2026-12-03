import { getDesktopReviewer } from "@/packages/server/auth/auth";
import { errorResponse } from "@/packages/server/http";

export async function GET(request: Request) {
  try {
    return Response.json(await getDesktopReviewer(request.headers), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
