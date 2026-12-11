import { and, eq, inArray } from "drizzle-orm";
import type { SalesLine } from "../../contracts/sales";
import type { ApprovalTx } from "../approvals/service";
import { remainingSalesLines } from "../sales/fulfillment";
import { salesDocuments } from "../sales/tables";

export async function pendingSalesLines(
  tx: ApprovalTx,
  orgId: string,
  sources: { id: string; lines: SalesLine[] }[],
) {
  if (!sources.length) return new Map<string, SalesLine[]>();
  const deliveries = await tx
    .select({ sourceId: salesDocuments.sourceId, lines: salesDocuments.lines })
    .from(salesDocuments)
    .where(
      and(
        eq(salesDocuments.orgId, orgId),
        eq(salesDocuments.kind, "delivery"),
        inArray(
          salesDocuments.sourceId,
          sources.map(({ id }) => id),
        ),
      ),
    );
  const children = new Map<string, SalesLine[][]>();
  for (const row of deliveries) {
    if (!row.sourceId) continue;
    const lines = children.get(row.sourceId) ?? [];
    lines.push(row.lines);
    children.set(row.sourceId, lines);
  }
  return new Map(
    sources.map(({ id, lines }) => [
      id,
      remainingSalesLines(lines, children.get(id) ?? []),
    ]),
  );
}
