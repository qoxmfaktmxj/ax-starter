import {
  applySalesTaxInvoiceCommand,
  salesTaxInvoiceWorkspace,
} from "@/packages/server/sales/tax-invoices";
import { workspaceRoute } from "../../approval-http";

export const GET = workspaceRoute("GET", (ctx, request) =>
  salesTaxInvoiceWorkspace(
    ctx,
    Object.fromEntries(new URL(request.url).searchParams),
  ),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  applySalesTaxInvoiceCommand(ctx, body),
);
