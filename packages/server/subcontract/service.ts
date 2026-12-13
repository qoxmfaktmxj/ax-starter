import Decimal from "decimal.js";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  subcontractCommand,
  subcontractQuery,
  type SubcontractItem,
  type SubcontractWorkspace,
} from "../../contracts/subcontract";
import type { ExecutionContext } from "../../core/authz";
import { documentNumber } from "../../core/document-number";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { organizations, suppliers, type appUsers } from "../db/schema";
import { postSubcontractStock } from "../manufacturing/service";
import {
  manufacturingBoms as boms,
  manufacturingItems as items,
  manufacturingWarehouses as warehouses,
} from "../manufacturing/tables";
import {
  subcontractOperations as operations,
  subcontractOrders as orders,
} from "./tables";

const Quantity = Decimal.clone({ precision: 40 });
const missing = () =>
  new ApiError(404, "NOT_FOUND", "외주 발주 또는 기준정보를 찾을 수 없습니다.");
const conflict = (message: string) =>
  new ApiError(409, "VERSION_CONFLICT", message);
const invalid = (message: string) => new ApiError(422, "VALIDATION", message);

function scope(ctx: ExecutionContext, actor: typeof appUsers.$inferSelect) {
  requireGrant(ctx, actor, "subcontract.manage");
  if (ctx.dataScope === "ALL" && actor.dataScope === "ALL")
    return { all: true, orgId: actor.orgId };
  if (
    ctx.dataScope === "ORG" &&
    actor.dataScope === "ORG" &&
    actor.orgId &&
    ctx.principal.kind === "user" &&
    ctx.principal.orgId === actor.orgId
  )
    return { all: false, orgId: actor.orgId };
  throw new ApiError(403, "FORBIDDEN", "외주를 처리할 조직 권한이 필요합니다.");
}

function itemLabel(item: typeof items.$inferSelect): SubcontractItem {
  return {
    itemId: item.id,
    label: item.code + " / " + item.name,
    unit: item.unit,
  };
}

function materialQuantity(perUnit: string, quantity: Decimal) {
  const required = new Quantity(perUnit).mul(quantity);
  if (
    !required.isPositive() ||
    required.decimalPlaces() > 6 ||
    required.gte("1000000000000000000")
  ) {
    throw invalid(
      "BOM 자재 수량은 소수점 여섯 자리 또는 원장 수량 범위를 초과할 수 없습니다.",
    );
  }
  return required;
}

export function subcontractWorkspace(
  ctx: ExecutionContext,
  query: unknown,
): Promise<SubcontractWorkspace> {
  return db.transaction(
    async (tx) => {
      const access = scope(ctx, await approvalActor(tx, ctx));
      const { orgId: requested, page } = subcontractQuery.parse(query);
      if (!access.all && requested && requested !== access.orgId)
        throw missing();
      const orgs = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(
          !access.all && access.orgId
            ? eq(organizations.id, access.orgId)
            : undefined,
        )
        .orderBy(organizations.code);
      const orgId = requested ?? access.orgId ?? orgs[0]?.id ?? null;
      if (!orgId)
        return {
          orgId,
          organizations: orgs,
          suppliers: [],
          warehouses: [],
          boms: [],
          orders: [],
          hasNext: false,
        };
      if (!orgs.some((org) => org.id === orgId)) throw missing();
      const source = alias(warehouses, "source");
      const target = alias(warehouses, "target");
      const custody = alias(warehouses, "custody");
      const records = await tx
        .select({
          order: orders,
          supplier: suppliers.name,
          bom: boms.code,
          source: source.name,
          target: target.name,
          custody: custody.name,
        })
        .from(orders)
        .innerJoin(suppliers, eq(orders.supplierId, suppliers.id))
        .innerJoin(boms, eq(orders.bomId, boms.id))
        .innerJoin(source, eq(orders.sourceId, source.id))
        .innerJoin(target, eq(orders.targetId, target.id))
        .innerJoin(custody, eq(orders.custodyId, custody.id))
        .where(eq(orders.orgId, orgId))
        .orderBy(desc(orders.number))
        .limit(31)
        .offset((page - 1) * 30);
      const visible = records.slice(0, 30);
      const recent = await tx
        .select()
        .from(operations)
        .where(
          inArray(
            operations.orderId,
            visible.map((row) => row.order.id),
          ),
        )
        .orderBy(desc(operations.createdAt), desc(operations.id))
        .limit(100);
      return {
        orgId,
        organizations: orgs,
        suppliers: await tx
          .select({
            id: suppliers.id,
            code: suppliers.code,
            name: suppliers.name,
          })
          .from(suppliers)
          .where(eq(suppliers.active, true))
          .orderBy(suppliers.code),
        warehouses: await tx
          .select({
            id: warehouses.id,
            code: warehouses.code,
            name: warehouses.name,
          })
          .from(warehouses)
          .where(
            and(
              eq(warehouses.orgId, orgId),
              isNull(warehouses.custodySupplierId),
            ),
          )
          .orderBy(warehouses.code),
        boms: await tx
          .select({ id: boms.id, code: boms.code, product: items.name })
          .from(boms)
          .innerJoin(items, eq(boms.productId, items.id))
          .where(eq(boms.orgId, orgId))
          .orderBy(boms.code),
        orders: visible.map(
          ({ order, supplier, bom, source: from, custody: at, target: to }) => {
            const total = new Quantity(order.quantity);
            const sent = new Quantity(order.sent);
            const received = new Quantity(order.received);
            const openCustody = sent.sub(received);
            return {
              id: order.id,
              number: documentNumber("subcontract", order.number),
              supplier,
              bom,
              source: from,
              custody: at,
              target: to,
              sourceId: order.sourceId,
              custodyId: order.custodyId,
              targetId: order.targetId,
              product: order.product,
              materials: order.materials.map((material) => ({
                ...material,
                custody: openCustody.mul(material.perUnit).toFixed(),
              })),
              quantity: total.toFixed(),
              sent: sent.toFixed(),
              received: received.toFixed(),
              unsent: total.sub(sent).toFixed(),
              outstanding: total.sub(received).toFixed(),
              receivable: openCustody.toFixed(),
              rowVersion: order.rowVersion,
              status: received.eq(total)
                ? "COMPLETE"
                : sent.isZero()
                  ? "OPEN"
                  : "IN_PROGRESS",
              movements: recent
                .filter((row) => row.orderId === order.id)
                .map((row) => ({
                  id: row.id,
                  entryId: row.entryId,
                  kind: row.kind,
                  quantity: new Quantity(row.quantity).toFixed(),
                  date: row.createdAt.toISOString(),
                })),
            };
          },
        ),
        hasNext: records.length > 30,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

export function applySubcontractCommand(ctx: ExecutionContext, body: unknown) {
  const input = subcontractCommand.parse(body);
  const { orgId } = input;
  const operation = "subcontract." + input.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    const access = scope(ctx, actor);
    if (!access.all && orgId !== access.orgId) throw missing();
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        const quantity = new Quantity(input.quantity);
        if (input.action === "order") {
          const [supplier] = await tx
            .select()
            .from(suppliers)
            .where(
              and(
                eq(suppliers.id, input.supplierId),
                eq(suppliers.active, true),
              ),
            )
            .for("share");
          const [bom] = await tx
            .select()
            .from(boms)
            .where(and(eq(boms.orgId, orgId), eq(boms.id, input.bomId)));
          if (!supplier || !bom) throw missing();
          const internal = [...new Set([input.sourceId, input.targetId])];
          const allowed = await tx
            .select({ id: warehouses.id })
            .from(warehouses)
            .where(
              and(
                eq(warehouses.orgId, orgId),
                inArray(warehouses.id, internal),
                isNull(warehouses.custodySupplierId),
              ),
            );
          if (allowed.length !== internal.length) throw missing();
          const catalog = await tx
            .select()
            .from(items)
            .where(
              and(
                eq(items.orgId, orgId),
                inArray(items.id, [
                  bom.productId,
                  ...bom.materials.map((line) => line.itemId),
                ]),
              ),
            );
          const byId = new Map(catalog.map((item) => [item.id, item]));
          const product = byId.get(bom.productId);
          if (!product) throw missing();
          const materials = bom.materials.map((material) => {
            const item = byId.get(material.itemId);
            if (!item) throw missing();
            materialQuantity(material.quantity, quantity);
            return { ...itemLabel(item), perUnit: material.quantity };
          });
          await tx
            .insert(warehouses)
            .values({
              orgId,
              code: "SUB-" + supplier.id,
              name: supplier.name + " / 수탁",
              custodySupplierId: supplier.id,
            })
            .onConflictDoNothing({
              target: [warehouses.orgId, warehouses.custodySupplierId],
            });
          const [custody] = await tx
            .select({ id: warehouses.id })
            .from(warehouses)
            .where(
              and(
                eq(warehouses.orgId, orgId),
                eq(warehouses.custodySupplierId, supplier.id),
              ),
            );
          const [order] = await tx
            .insert(orders)
            .values({
              orgId,
              supplierId: supplier.id,
              bomId: bom.id,
              product: itemLabel(product),
              materials,
              custodyId: custody.id,
              sourceId: input.sourceId,
              targetId: input.targetId,
              quantity: quantity.toFixed(),
              createdBy: actor.id,
            })
            .returning({ id: orders.id, number: orders.number });
          return {
            id: order.id,
            number: documentNumber("subcontract", order.number),
          };
        }
        const [order] = await tx
          .select()
          .from(orders)
          .where(and(eq(orders.orgId, orgId), eq(orders.id, input.orderId)))
          .for("update");
        if (!order) throw missing();
        if (order.rowVersion !== input.rowVersion)
          throw conflict("외주 발주 상태가 변경됐습니다. 다시 조회하세요.");
        const sent = new Quantity(order.sent);
        const received = new Quantity(order.received);
        const sending = input.action === "send";
        if (sending && sent.add(quantity).gt(order.quantity))
          throw conflict("미지급 수량을 초과할 수 없습니다.");
        if (!sending && received.add(quantity).gt(sent))
          throw conflict("지급 자재로 입고할 수 있는 수량을 초과했습니다.");
        const lines = order.materials.flatMap((material) => {
          const qty = materialQuantity(material.perUnit, quantity);
          const negative = {
            itemId: material.itemId,
            warehouseId: sending ? order.sourceId : order.custodyId,
            quantity: qty.neg().toFixed(),
          };
          return sending
            ? [
                negative,
                {
                  itemId: material.itemId,
                  warehouseId: order.custodyId,
                  quantity: qty.toFixed(),
                },
              ]
            : [negative];
        });
        if (!sending)
          lines.push({
            itemId: order.product.itemId,
            warehouseId: order.targetId,
            quantity: quantity.toFixed(),
          });
        const entry = await postSubcontractStock(
          tx,
          ctx,
          orgId,
          order.supplierId,
          order.custodyId,
          sending ? "SUBCONTRACT_SEND" : "SUBCONTRACT_RECEIPT",
          lines,
          input.lotAllocations,
        );
        const [posted] = await tx
          .insert(operations)
          .values({
            orderId: order.id,
            kind: input.action,
            quantity: quantity.toFixed(),
            entryId: entry.id,
            createdBy: actor.id,
          })
          .returning({ id: operations.id });
        await tx
          .update(orders)
          .set({
            ...(sending
              ? { sent: sent.add(quantity).toFixed() }
              : { received: received.add(quantity).toFixed() }),
            rowVersion: order.rowVersion + 1,
          })
          .where(eq(orders.id, order.id));
        return {
          id: posted.id,
          number: documentNumber("subcontract", order.number),
        };
      },
      input.action === "order"
        ? [
            "supplierId",
            "bomId",
            "quantity",
            "sourceId",
            "custodyId",
            "targetId",
          ]
        : ["quantity", "entryId", "rowVersion"],
    );
  });
}
