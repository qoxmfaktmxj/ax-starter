import { z } from "zod";
import { boxSchema } from "@/packages/contracts/approvals";
import { resolveRequestContext } from "@/packages/server/auth/context";
import { listApprovals } from "@/packages/server/approvals/service";
import { errorResponse } from "@/packages/server/http";
export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const q = new URL(request.url).searchParams;
    return Response.json(
      await listApprovals(
        ctx,
        boxSchema.parse(q.get("box") ?? "pending"),
        z.coerce
          .number()
          .int()
          .positive()
          .max(1000000)
          .parse(q.get("page") ?? 1),
      ),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
