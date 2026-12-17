import { payrollPayoutWorkbookType } from "@/packages/contracts/payroll";
import { resolveRequestContext } from "@/packages/server/auth/context";
import { errorResponse } from "@/packages/server/http";
import { downloadPayrollPayout } from "@/packages/server/payroll/payout";

export async function GET(request: Request) {
  try {
    const ctx = await resolveRequestContext(request.headers);
    const params = new URL(request.url).searchParams;
    const content = await downloadPayrollPayout(ctx, params);
    return new Response(Uint8Array.from(content), {
      headers: {
        "Content-Type": payrollPayoutWorkbookType,
        "Content-Disposition":
          'attachment; filename="payroll-reconciliation-' +
          params.getAll("month").at(-1) +
          '.xlsx"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return errorResponse(error, request.headers);
  }
}
