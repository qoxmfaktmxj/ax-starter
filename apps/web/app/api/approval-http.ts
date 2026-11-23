import { z } from "zod";
import { resolveRequestContext } from "@/packages/server/auth/context";
import type { ExecutionContext } from "@/packages/core/authz";
import {
  assertJson,
  assertSameOrigin,
  errorResponse,
} from "@/packages/server/http";
import { notFound } from "@/packages/server/approvals/service";
type Params = { params: Promise<{ id: string }> };
export function documentRoute(
  method: "GET" | "POST",
  run: (ctx: ExecutionContext, id: string, body: unknown) => Promise<unknown>,
) {
  return async (request: Request, { params }: Params) => {
    try {
      if (method === "POST") {
        assertSameOrigin(request);
        assertJson(request);
      }
      const ctx = await resolveRequestContext(request.headers);
      const { id } = await params;
      if (!z.uuid().safeParse(id).success) throw notFound();
      const data = await run(
        ctx,
        id,
        method === "POST" ? await request.json().catch(() => null) : undefined,
      );
      return Response.json(data, {
        headers: { "Cache-Control": "private, no-store" },
      });
    } catch (error) {
      return errorResponse(error, request.headers);
    }
  };
}

export function workspaceRoute(
  method: "GET" | "POST",
  run: (
    ctx: ExecutionContext,
    request: Request,
    body: unknown,
  ) => Promise<unknown>,
) {
  return async (request: Request) => {
    try {
      if (method === "POST") {
        assertSameOrigin(request);
        assertJson(request);
      }
      const data = await run(
        await resolveRequestContext(request.headers),
        request,
        method === "POST" ? await request.json().catch(() => null) : undefined,
      );
      return Response.json(data, {
        headers: { "Cache-Control": "private, no-store" },
      });
    } catch (error) {
      return errorResponse(error, request.headers);
    }
  };
}
