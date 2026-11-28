import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { receiptRegister } from "@/packages/server/purchasing/service";
import { z } from "zod";
export const GET = workspaceRoute("GET", (ctx, r) =>
  receiptRegister(
    ctx,
    z.coerce
      .number()
      .int()
      .positive()
      .max(100000)
      .parse(new URL(r.url).searchParams.get("page") ?? 1),
  ),
);
