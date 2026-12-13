import { alias } from "drizzle-orm/pg-core";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  salesCommand,
  salesQuery,
  type SalesKind,
  type SalesWorkspace,
} from "../../contracts/sales";
import { documentNumber, type DocumentKind } from "../../core/document-number";
import { financeMoney } from "../../contracts/finance";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { employees, organizations, type appUsers } from "../db/schema";
import { postFinanceSource } from "../finance/service";
import {
  manufacturingItems,
  manufacturingWarehouses,
} from "../manufacturing/tables";
import { postSalesIssue } from "../manufacturing/service";
import { remainingSalesLines } from "./fulfillment";
import {
  postSalesReturn,
  salesReturnWorkspace,
  unbilledReturns,
} from "./returns";
import { salesCustomers, salesDocuments, salesOpportunities } from "./tables";

const seoulDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" });
const missing = () =>
  new ApiError(404, "NOT_FOUND", "판매 문서 또는 기준정보를 찾을 수 없습니다.");
const salesKindToDocumentKind: Record<SalesKind, DocumentKind> = {
  opportunity: "salesOpportunity",
  quotation: "salesQuotation",
  order: "salesOrder",
  delivery: "salesDelivery",
  invoice: "salesInvoice",
};
const from = {
  "opportunity.update": "opportunity",
  quotation: "opportunity",
  order: "quotation",
  delivery: "order",
  invoice: "delivery",
  return: "delivery",
} as const;
function numberOf(kind: SalesKind, number: bigint) {
  return documentNumber(salesKindToDocumentKind[kind], number);
}

function currentEmployee(orgId: string) {
  return and(
    eq(employees.orgId, orgId),
    eq(employees.status, "ACTIVE"),
    isNull(employees.deletedAt),
  );
}

async function requireOwner(tx: ApprovalTx, orgId: string, ownerId: string) {
  const [owner] = await tx
    .select({ id: employees.id })
    .from(employees)
    .where(and(currentEmployee(orgId), eq(employees.id, ownerId)))
    .for("share");
  if (!owner) throw missing();
}

export function permittedOrg(
  ctx: ExecutionContext,
  actor: typeof appUsers.$inferSelect,
  orgId: string,
) {
  return (
    (ctx.dataScope === "ALL" && actor.dataScope === "ALL") ||
    (ctx.principal.kind === "user" &&
      (ctx.dataScope === "ALL" || ctx.dataScope === "ORG") &&
      (actor.dataScope === "ALL" || actor.dataScope === "ORG") &&
      ctx.principal.orgId === orgId &&
      actor.orgId === orgId)
  );
}

export async function salesWorkspace(
  ctx: ExecutionContext,
  query: unknown,
): Promise<SalesWorkspace> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireGrant(ctx, actor, "sales.manage");
      const {
        orgId: requestedOrg,
        page,
        opportunity: opportunityFilter,
      } = salesQuery.parse(query);
      if (requestedOrg && !permittedOrg(ctx, actor, requestedOrg))
        throw missing();
      const all = ctx.dataScope === "ALL" && actor.dataScope === "ALL";
      const scopedOrg =
        actor.orgId && permittedOrg(ctx, actor, actor.orgId)
          ? actor.orgId
          : null;
      if (!all && !scopedOrg)
        throw new ApiError(
          403,
          "FORBIDDEN",
          "판매 업무를 처리할 조직 권한이 필요합니다.",
        );
      const allowed = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(!all && scopedOrg ? eq(organizations.id, scopedOrg) : undefined)
        .orderBy(asc(organizations.code));
      const orgId = requestedOrg ?? scopedOrg ?? allowed[0]?.id ?? null;
      if (!orgId)
        return {
          orgId,
          organizations: allowed,
          customers: [],
          employees: [],
          items: [],
          warehouses: [],
          documents: [],
          hasNext: false,
        };
      if (!allowed.some((org) => org.id === orgId)) throw missing();

      const prior = alias(salesDocuments, "prior");
      const next = alias(salesDocuments, "next");
      const rows = await tx
        .select({
          document: salesDocuments,
          sourceKind: prior.kind,
          sourceNumber: prior.number,
          nextKind: next.kind,
          opportunity: salesOpportunities,
          owner: employees.name,
        })
        .from(salesDocuments)
        .leftJoin(prior, eq(prior.id, salesDocuments.sourceId))
        .leftJoin(
          next,
          and(eq(next.sourceId, salesDocuments.id), eq(next.kind, "quotation")),
        )
        .leftJoin(
          salesOpportunities,
          eq(salesOpportunities.documentId, salesDocuments.id),
        )
        .leftJoin(employees, eq(employees.id, salesOpportunities.ownerId))
        .where(
          and(
            eq(salesDocuments.orgId, orgId),
            opportunityFilter
              ? eq(salesDocuments.kind, "opportunity")
              : undefined,
            opportunityFilter === "QUOTED"
              ? eq(next.kind, "quotation")
              : undefined,
            opportunityFilter === "OPEN" || opportunityFilter === "LOST"
              ? and(
                  eq(salesOpportunities.stage, opportunityFilter),
                  isNull(next.id),
                )
              : undefined,
          ),
        )
        .orderBy(desc(salesDocuments.number))
        .limit(31)
        .offset((page - 1) * 30);
      const documents = rows.slice(0, 30);
      const returned = await unbilledReturns(
        tx,
        orgId,
        documents
          .filter(({ document }) => document.kind === "delivery")
          .map(({ document }) => document.id),
      );
      const children = await tx
        .select({
          sourceId: salesDocuments.sourceId,
          kind: salesDocuments.kind,
          number: salesDocuments.number,
          lines: salesDocuments.lines,
        })
        .from(salesDocuments)
        .where(
          and(
            eq(salesDocuments.orgId, orgId),
            inArray(
              salesDocuments.sourceId,
              documents.map(({ document }) => document.id),
            ),
          ),
        )
        .orderBy(asc(salesDocuments.number));

      return {
        orgId,
        organizations: allowed,
        employees: await tx
          .select({
            id: employees.id,
            name: employees.name,
            employeeNo: employees.employeeNo,
          })
          .from(employees)
          .where(currentEmployee(orgId))
          .orderBy(employees.employeeNo),
        customers: await tx
          .select({
            id: salesCustomers.id,
            code: salesCustomers.code,
            name: salesCustomers.name,
          })
          .from(salesCustomers)
          .where(eq(salesCustomers.orgId, orgId))
          .orderBy(salesCustomers.code),
        items: await tx
          .select({
            id: manufacturingItems.id,
            code: manufacturingItems.code,
            name: manufacturingItems.name,
            unit: manufacturingItems.unit,
          })
          .from(manufacturingItems)
          .where(eq(manufacturingItems.orgId, orgId))
          .orderBy(manufacturingItems.code),
        warehouses: await tx
          .select({
            id: manufacturingWarehouses.id,
            code: manufacturingWarehouses.code,
            name: manufacturingWarehouses.name,
          })
          .from(manufacturingWarehouses)
          .where(
            and(
              eq(manufacturingWarehouses.orgId, orgId),
              isNull(manufacturingWarehouses.custodySupplierId),
            ),
          )
          .orderBy(manufacturingWarehouses.code),
        documents: documents.map(
          ({
            document: row,
            sourceKind,
            sourceNumber,
            nextKind,
            opportunity,
            owner,
          }) => {
            const nextDocs = children.filter(
              (child) => child.sourceId === row.id,
            );
            const nextNumbers = nextDocs.map((child) =>
              numberOf(child.kind, child.number),
            );
            const downstream =
              row.kind === "order"
                ? "delivery"
                : row.kind === "delivery"
                  ? "invoice"
                  : null;
            return {
              id: row.id,
              number: numberOf(row.kind, row.number),
              kind: row.kind,
              customerId: row.customerId,
              customerName: row.customerName,
              title: row.title,
              lines: row.lines,
              total: row.total,
              warehouseId: row.warehouseId,
              createdAt: row.createdAt.toISOString(),
              sourceNumber:
                sourceKind && sourceNumber
                  ? numberOf(sourceKind, sourceNumber)
                  : null,
              nextNumber: nextNumbers[0] ?? null,
              nextNumbers,
              remainingLines: downstream
                ? remainingSalesLines(row.lines, [
                    ...nextDocs
                      .filter((child) => child.kind === downstream)
                      .map((child) => child.lines),
                    returned.filter((entry) => entry.deliveryId === row.id),
                  ])
                : [],
              pipeline:
                opportunity && owner
                  ? {
                      ownerId: opportunity.ownerId,
                      owner,
                      stage:
                        nextKind === "quotation" ? "QUOTED" : opportunity.stage,
                      lossReason: opportunity.lossReason,
                      rowVersion: opportunity.rowVersion,
                    }
                  : null,
            };
          },
        ),
        hasNext: rows.length > 30,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

export function readSalesReturnWorkspace(
  ctx: ExecutionContext,
  orgId: string,
  deliveryId: string,
) {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireGrant(ctx, actor, "sales.manage");
      if (!permittedOrg(ctx, actor, orgId)) throw missing();
      const [delivery] = await tx
        .select()
        .from(salesDocuments)
        .where(
          and(
            eq(salesDocuments.orgId, orgId),
            eq(salesDocuments.id, deliveryId),
            eq(salesDocuments.kind, "delivery"),
          ),
        );
      if (!delivery) throw missing();
      return salesReturnWorkspace(tx, delivery);
    },
    { isolationLevel: "repeatable read" },
  );
}

export function applySalesCommand(ctx: ExecutionContext, body: unknown) {
  const input = salesCommand.parse(body);
  const operation = `sales.${input.action}`;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    requireGrant(ctx, actor, "sales.manage");
    if (!permittedOrg(ctx, actor, input.orgId)) throw missing();
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, input.orgId));
    if (!org) throw missing();
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        const meta = { orgId: input.orgId, createdBy: actor.id };
        if (input.action === "customer") {
          const [customer] = await tx
            .insert(salesCustomers)
            .values({ ...meta, code: input.code, name: input.name })
            .onConflictDoNothing({
              target: [salesCustomers.orgId, salesCustomers.code],
            })
            .returning({ id: salesCustomers.id, code: salesCustomers.code });
          if (!customer)
            throw new ApiError(
              409,
              "VERSION_CONFLICT",
              "이미 등록된 거래처 코드입니다.",
            );
          return { id: customer.id, number: customer.code };
        }

        if (input.action === "opportunity") {
          await requireOwner(tx, input.orgId, input.ownerId);
          const [customer] = await tx
            .select()
            .from(salesCustomers)
            .where(
              and(
                eq(salesCustomers.orgId, input.orgId),
                eq(salesCustomers.id, input.customerId),
              ),
            );
          if (!customer) throw missing();
          const [doc] = await tx
            .insert(salesDocuments)
            .values({
              ...meta,
              kind: input.action,
              customerId: customer.id,
              customerName: customer.name,
              title: input.title,
              lines: [],
              total: "0",
            })
            .returning();
          await tx
            .insert(salesOpportunities)
            .values({ documentId: doc.id, ownerId: input.ownerId });
          return { id: doc.id, number: numberOf(doc.kind, doc.number) };
        }

        const [source] = await tx
          .select()
          .from(salesDocuments)
          .where(
            and(
              eq(salesDocuments.orgId, input.orgId),
              eq(salesDocuments.id, input.sourceId),
              eq(salesDocuments.kind, from[input.action]),
            ),
          )
          .for("update");
        if (!source) throw missing();
        if (input.action === "return")
          return postSalesReturn(tx, ctx, actor.id, source, input);
        if (
          input.action === "opportunity.update" ||
          input.action === "quotation"
        ) {
          const [pipeline] = await tx
            .select()
            .from(salesOpportunities)
            .where(eq(salesOpportunities.documentId, source.id));
          if (!pipeline) throw missing();
          if (pipeline.stage === "LOST")
            throw new ApiError(
              409,
              "VERSION_CONFLICT",
              "실주한 영업 기회입니다.",
            );
          if (input.action === "opportunity.update") {
            const [quote] = await tx
              .select({ id: salesDocuments.id })
              .from(salesDocuments)
              .where(eq(salesDocuments.sourceId, source.id));
            if (quote || pipeline.rowVersion !== input.rowVersion)
              throw new ApiError(
                409,
                "VERSION_CONFLICT",
                "영업 기회 상태가 변경됐습니다. 다시 조회하세요.",
              );
            await requireOwner(tx, input.orgId, input.ownerId);
            await tx
              .update(salesOpportunities)
              .set({
                ownerId: input.ownerId,
                stage: input.stage,
                lossReason: input.lossReason,
                rowVersion: pipeline.rowVersion + 1,
              })
              .where(eq(salesOpportunities.documentId, source.id));
            return {
              id: source.id,
              number: numberOf(source.kind, source.number),
            };
          }
        }
        let lines = source.lines;
        let total = source.total;
        if (input.action === "quotation") {
          const items = await tx
            .select()
            .from(manufacturingItems)
            .where(
              and(
                eq(manufacturingItems.orgId, input.orgId),
                inArray(
                  manufacturingItems.id,
                  input.lines.map((line) => line.itemId),
                ),
              ),
            );
          const index = new Map(items.map((item) => [item.id, item]));
          lines = input.lines.map((line) => {
            const item = index.get(line.itemId);
            if (!item) throw missing();
            return {
              ...line,
              code: item.code,
              name: item.name,
              unit: item.unit,
            };
          });
          total = lines
            .reduce(
              (sum, line) =>
                sum + BigInt(line.quantity) * BigInt(line.unitPrice),
              0n,
            )
            .toString();
          if (!financeMoney.safeParse(total).success)
            throw new ApiError(
              422,
              "VALIDATION",
              "견적 공급가액은 16자리 이하의 원 단위 정수여야 합니다.",
            );
        }
        if (input.action === "delivery" || input.action === "invoice") {
          const children = await tx
            .select({ lines: salesDocuments.lines })
            .from(salesDocuments)
            .where(
              and(
                eq(salesDocuments.orgId, input.orgId),
                eq(salesDocuments.sourceId, source.id),
                eq(salesDocuments.kind, input.action),
              ),
            );
          const remaining = remainingSalesLines(source.lines, [
            ...children.map((child) => child.lines),
            ...(input.action === "invoice"
              ? [await unbilledReturns(tx, input.orgId, [source.id])]
              : []),
          ]);
          lines = input.lines
            ? input.lines.map((selection) => {
                const line = remaining.find(
                  (row) => row.itemId === selection.itemId,
                );
                if (!line || BigInt(selection.quantity) > BigInt(line.quantity))
                  throw new ApiError(
                    409,
                    "VERSION_CONFLICT",
                    "요청 수량이 원천 문서의 미처리 수량을 초과했습니다. 다시 조회하세요.",
                  );
                return { ...line, quantity: selection.quantity };
              })
            : remaining;
          if (!lines.length)
            throw new ApiError(
              409,
              "VERSION_CONFLICT",
              "처리할 잔여 수량이 없습니다.",
            );
          total = lines
            .reduce(
              (sum, line) =>
                sum + BigInt(line.quantity) * BigInt(line.unitPrice),
              0n,
            )
            .toString();
        }
        const warehouseId =
          input.action === "delivery" ? input.warehouseId : source.warehouseId;
        const [doc] = await tx
          .insert(salesDocuments)
          .values({
            ...meta,
            kind: input.action,
            sourceId: source.id,
            customerId: source.customerId,
            customerName: source.customerName,
            title: source.title,
            lines,
            total,
            warehouseId,
          })
          .onConflictDoNothing()
          .returning();
        if (!doc)
          throw new ApiError(
            409,
            "VERSION_CONFLICT",
            "이 문서는 이미 다음 단계로 전환됐습니다.",
          );
        if (input.action === "delivery")
          await postSalesIssue(
            tx,
            ctx,
            input.orgId,
            doc.id,
            input.warehouseId,
            lines,
            input.lotAllocations,
          );
        if (input.action === "invoice")
          await postFinanceSource(tx, ctx, {
            kind: "SALES_INVOICE",
            id: doc.id,
            postingDate: seoulDate.format(doc.createdAt),
            description: numberOf(doc.kind, doc.number),
            partyId: doc.customerId,
            partyName: doc.customerName,
            reference: numberOf(doc.kind, doc.number),
            amount: total,
          });
        return { id: doc.id, number: numberOf(doc.kind, doc.number) };
      },
      input.action === "customer"
        ? ["code", "name"]
        : input.action === "opportunity.update"
          ? ["ownerId", "stage", "lossReason", "rowVersion"]
          : input.action === "opportunity"
            ? ["kind", "customerId", "title", "ownerId", "stage"]
            : input.action === "return"
              ? [
                  "deliveryId",
                  "warehouseId",
                  "lines",
                  "lotAllocations",
                  "reason",
                  "stockEntryId",
                ]
              : [
                  "kind",
                  "customerId",
                  "sourceId",
                  "lines",
                  "total",
                  "warehouseId",
                ],
    );
  });
}
