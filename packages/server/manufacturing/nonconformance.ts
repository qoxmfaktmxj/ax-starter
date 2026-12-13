import Decimal from "decimal.js";
import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { LotAllocation } from "../../contracts/inventory-lot";
import {
  nonconformanceCommand,
  type FailedInspection,
  type NonconformanceRecord,
  type NonconformanceWorkspace,
} from "../../contracts/nonconformance";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { organizations } from "../db/schema";
import { financeAccounts } from "../finance/tables";
import {
  inventoryLotMovements as lotMovements,
  inventoryLotTracking as tracking,
  inventoryLots as lots,
} from "./lot-tables";
import {
  manufacturingDispositions as dispositions,
  manufacturingNonconformances as nonconformances,
} from "./nonconformance-tables";
import {
  evaluateChecks,
  lockInventory,
  manufacturingScope,
  postEntry,
  requireWarehouses,
} from "./service";
import {
  manufacturingInspections as inspections,
  manufacturingItems as items,
  manufacturingQualityStandards as standards,
  manufacturingWarehouses as warehouses,
  stockEntries,
  stockMovements,
} from "./tables";
import { valuationSettings } from "./valuation-post";
import { inventoryValuationMovements as values } from "./valuation-tables";
import { conflict, forbidden as _forbidden } from "../errors";

const Quantity = Decimal.clone({ precision: 40 });
const invalid = (message: string) =>
  new ApiError(400, "INVALID_NONCONFORMANCE", message);
const forbidden = () => _forbidden("이 조직의 부적합을 처리할 수 없습니다.");

type Nonconformance = typeof nonconformances.$inferSelect;
type Disposition = typeof dispositions.$inferSelect;

// Failed production inspections with the produced quantity per output lot and what is still unrecorded.
async function failedInspections(
  tx: ApprovalTx,
  orgId: string,
  inspectionId?: string,
): Promise<FailedInspection[]> {
  const rows = await tx
    .select({
      id: inspections.id,
      entryId: stockEntries.id,
      orderId: stockEntries.orderId,
      movementId: stockMovements.id,
      itemId: stockMovements.itemId,
      quantity: stockMovements.quantity,
      createdAt: inspections.createdAt,
    })
    .from(inspections)
    .innerJoin(stockEntries, eq(stockEntries.id, inspections.entryId))
    .innerJoin(
      stockMovements,
      and(
        eq(stockMovements.entryId, stockEntries.id),
        gt(stockMovements.quantity, "0"),
      ),
    )
    .where(
      and(
        eq(stockEntries.orgId, orgId),
        eq(stockEntries.kind, "PRODUCTION"),
        eq(inspections.passed, false),
        inspectionId ? eq(inspections.id, inspectionId) : undefined,
      ),
    )
    .orderBy(desc(inspections.createdAt), desc(inspections.id));
  if (!rows.length) return [];
  const produced = await tx
    .select({
      movementId: lotMovements.movementId,
      lotId: lotMovements.lotId,
      quantity: lotMovements.quantity,
    })
    .from(lotMovements)
    .where(
      inArray(
        lotMovements.movementId,
        rows.map((row) => row.movementId),
      ),
    )
    .orderBy(lotMovements.lotId);
  const recorded = await tx
    .select({
      inspectionId: nonconformances.inspectionId,
      lotId: nonconformances.lotId,
      quantity: sql<string>`sum(${nonconformances.quantity})`,
    })
    .from(nonconformances)
    .where(
      inArray(
        nonconformances.inspectionId,
        rows.map((row) => row.id),
      ),
    )
    .groupBy(nonconformances.inspectionId, nonconformances.lotId);
  const used = (id: string, lotId: string | null) =>
    recorded
      .filter(
        (row) => row.inspectionId === id && (!lotId || row.lotId === lotId),
      )
      .reduce((sum, row) => sum.plus(row.quantity), new Quantity(0));
  return rows.map(({ movementId, createdAt, ...row }) => ({
    ...row,
    createdAt: createdAt.toISOString(),
    remaining: new Quantity(row.quantity).minus(used(row.id, null)).toFixed(),
    lots: produced
      .filter((lot) => lot.movementId === movementId)
      .map((lot) => ({
        lotId: lot.lotId,
        quantity: lot.quantity,
        remaining: new Quantity(lot.quantity)
          .minus(used(row.id, lot.lotId))
          .toFixed(),
      })),
  }));
}

function status(
  row: Nonconformance,
  rows: Disposition[],
): NonconformanceRecord["status"] {
  if (new Quantity(row.allocated).lt(row.quantity)) return "OPEN";
  return rows.some((entry) => entry.status === "REWORKED")
    ? "IN_REWORK"
    : "CLOSED";
}

export function readNonconformances(
  ctx: ExecutionContext,
  selectedOrg: string | null,
): Promise<NonconformanceWorkspace> {
  return db.transaction(
    async (tx) => {
      const access = manufacturingScope(ctx, await approvalActor(tx, ctx));
      const orgs = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(access.all ? undefined : eq(organizations.id, access.id!))
        .orderBy(organizations.name);
      if (selectedOrg && !orgs.some((org) => org.id === selectedOrg))
        throw forbidden();
      const orgId =
        selectedOrg ??
        orgs.find((org) => org.id === access.id)?.id ??
        orgs[0]?.id ??
        null;
      const empty = {
        orgId,
        organizations: orgs,
        valuationActive: false,
        items: [],
        warehouses: [],
        lots: [],
        standards: [],
        lossAccounts: [],
        failedInspections: [],
        nonconformances: [],
      };
      if (!orgId) return empty;
      const valuation = await valuationSettings(tx, orgId);
      const records = await tx
        .select()
        .from(nonconformances)
        .where(eq(nonconformances.orgId, orgId))
        .orderBy(desc(nonconformances.createdAt), desc(nonconformances.id));
      const decided = await tx
        .select()
        .from(dispositions)
        .where(eq(dispositions.orgId, orgId))
        .orderBy(asc(dispositions.createdAt), asc(dispositions.id));
      const costs = decided.length
        ? await tx
            .select({
              entryId: stockMovements.entryId,
              amount: sql<string>`sum(-${values.amount})::text`,
            })
            .from(values)
            .innerJoin(stockMovements, eq(stockMovements.id, values.movementId))
            .where(
              and(
                inArray(
                  stockMovements.entryId,
                  decided
                    .filter((row) => row.kind === "SCRAP")
                    .map((row) => row.entryId),
                ),
                sql`${stockMovements.quantity} < 0`,
              ),
            )
            .groupBy(stockMovements.entryId)
        : [];
      return {
        ...empty,
        valuationActive: Boolean(valuation),
        items: await tx
          .select({
            id: items.id,
            code: items.code,
            name: items.name,
            unit: items.unit,
          })
          .from(items)
          .where(eq(items.orgId, orgId))
          .orderBy(items.code),
        warehouses: await tx
          .select({
            id: warehouses.id,
            code: warehouses.code,
            name: warehouses.name,
            quarantine: warehouses.quarantine,
          })
          .from(warehouses)
          .where(
            and(
              eq(warehouses.orgId, orgId),
              isNull(warehouses.custodySupplierId),
            ),
          )
          .orderBy(warehouses.code),
        lots: await tx
          .select({ id: lots.id, itemId: lots.itemId, code: lots.code })
          .from(lots)
          .where(eq(lots.orgId, orgId))
          .orderBy(lots.code),
        standards: await tx
          .select({
            id: standards.id,
            code: standards.code,
            itemId: standards.itemId,
            checks: standards.checks,
          })
          .from(standards)
          .where(eq(standards.orgId, orgId))
          .orderBy(standards.code),
        lossAccounts: valuation
          ? (
              await tx
                .select({
                  id: financeAccounts.id,
                  code: financeAccounts.code,
                  name: financeAccounts.name,
                })
                .from(financeAccounts)
                .where(
                  and(
                    eq(financeAccounts.type, "EXPENSE"),
                    eq(financeAccounts.active, true),
                    eq(financeAccounts.isBank, false),
                  ),
                )
                .orderBy(financeAccounts.code)
            ).filter(
              (row) =>
                ![
                  valuation.cogsAccountId,
                  valuation.adjustmentAccountId,
                  valuation.priceVarianceAccountId,
                ].includes(row.id),
            )
          : [],
        failedInspections: await failedInspections(tx, orgId),
        nonconformances: records.map((row) => {
          const own = decided.filter(
            (entry) => entry.nonconformanceId === row.id,
          );
          return {
            id: row.id,
            code: row.code,
            inspectionId: row.inspectionId,
            parentDispositionId:
              decided.find((entry) => entry.inspectionId === row.inspectionId)
                ?.id ?? null,
            itemId: row.itemId,
            lotId: row.lotId,
            warehouseId: row.warehouseId,
            quarantineWarehouseId: row.quarantineWarehouseId,
            quantity: row.quantity,
            open: new Quantity(row.quantity).minus(row.allocated).toFixed(),
            status: status(row, own),
            reason: row.reason,
            rowVersion: row.rowVersion,
            createdAt: row.createdAt.toISOString(),
            dispositions: own.map((entry) => ({
              id: entry.id,
              kind: entry.kind,
              code: entry.code,
              quantity: entry.quantity,
              reason: entry.reason,
              status: entry.status,
              rowVersion: entry.rowVersion,
              entryId: entry.entryId,
              releaseEntryId: entry.releaseEntryId,
              outputLotId: entry.outputLotId,
              inspectionId: entry.inspectionId,
              lossAccountId: entry.lossAccountId,
              amount:
                costs.find((cost) => cost.entryId === entry.entryId)?.amount ??
                null,
              components: entry.components,
              createdAt: entry.createdAt.toISOString(),
            })),
          };
        }),
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

async function quarantineWarehouse(tx: ApprovalTx, orgId: string, id: string) {
  const [row] = await tx
    .select({ id: warehouses.id })
    .from(warehouses)
    .where(
      and(
        eq(warehouses.id, id),
        eq(warehouses.orgId, orgId),
        eq(warehouses.quarantine, true),
        isNull(warehouses.custodySupplierId),
      ),
    );
  if (!row) throw invalid("이 조직의 격리 창고를 선택하세요.");
}

// Moves a held quantity out of quarantine. Without a target the quantity is scrapped.
function leaveQuarantine(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  orgId: string,
  row: { itemId: string; quarantineWarehouseId: string },
  lotId: string | null,
  quantity: string,
  target: string | null,
  lossAccountId?: string,
) {
  const lines = [
    {
      itemId: row.itemId,
      warehouseId: row.quarantineWarehouseId,
      quantity: "-" + quantity,
    },
  ];
  if (target) lines.push({ itemId: row.itemId, warehouseId: target, quantity });
  return postEntry(
    tx,
    ctx,
    orgId,
    { kind: target ? "QUARANTINE_RELEASE" : "SCRAP" },
    lines,
    undefined,
    lotId
      ? [
          {
            itemId: row.itemId,
            warehouseId: row.quarantineWarehouseId,
            direction: "OUT",
            lotId,
            quantity,
          },
        ]
      : undefined,
    undefined,
    lossAccountId,
  );
}

export function executeNonconformance(ctx: ExecutionContext, body: unknown) {
  const input = nonconformanceCommand.parse(body);
  const { orgId } = input;
  const operation = "manufacturing.nonconformance." + input.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    const access = manufacturingScope(ctx, actor);
    if (!access.all && access.id !== orgId) throw forbidden();
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, orgId));
    if (!org) throw forbidden();
    // Every disposition shares the organization inventory lock, so quantities cannot be over-consumed.
    await lockInventory(tx, orgId);

    async function loadNonconformance(id: string, rowVersion: number) {
      const [row] = await tx
        .select()
        .from(nonconformances)
        .where(
          and(eq(nonconformances.id, id), eq(nonconformances.orgId, orgId)),
        );
      if (!row) throw invalid("이 조직의 부적합을 선택하세요.");
      if (row.rowVersion !== rowVersion)
        throw conflict(
          "부적합이 갱신되었습니다. 다시 조회하세요.",
          "NONCONFORMANCE_CONFLICT",
        );
      return row;
    }
    async function allocate(row: Nonconformance, quantity: string) {
      const allocated = new Quantity(row.allocated).plus(quantity);
      if (allocated.gt(row.quantity))
        throw conflict(
          "남은 격리 수량을 초과해 처리할 수 없습니다.",
          "NONCONFORMANCE_CONFLICT",
        );
      const [updated] = await tx
        .update(nonconformances)
        .set({ allocated: allocated.toFixed(), rowVersion: row.rowVersion + 1 })
        .where(
          and(
            eq(nonconformances.id, row.id),
            eq(nonconformances.rowVersion, row.rowVersion),
          ),
        )
        .returning({ id: nonconformances.id });
      if (!updated)
        throw conflict(
          "부적합이 갱신되었습니다. 다시 조회하세요.",
          "NONCONFORMANCE_CONFLICT",
        );
    }
    async function record(values: typeof dispositions.$inferInsert) {
      const [row] = await tx
        .insert(dispositions)
        .values(values)
        .onConflictDoNothing({
          target: [dispositions.orgId, dispositions.code],
        })
        .returning({ id: dispositions.id });
      if (!row)
        throw conflict(
          "이미 등록된 재작업 지시 코드입니다.",
          "NONCONFORMANCE_CONFLICT",
        );
      return row;
    }

    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        switch (input.action) {
          case "create": {
            const [inspection] = await failedInspections(
              tx,
              orgId,
              input.inspectionId,
            );
            if (!inspection)
              throw invalid("이 조직의 부적합 판정 생산 검사를 선택하세요.");
            const [tracked] = await tx
              .select({ itemId: tracking.itemId })
              .from(tracking)
              .where(
                and(
                  eq(tracking.orgId, orgId),
                  eq(tracking.itemId, inspection.itemId),
                ),
              );
            const lot = inspection.lots.find(
              (row) => row.lotId === input.lotId,
            );
            if (tracked ? !lot : input.lotId)
              throw invalid(
                tracked
                  ? "검사한 생산 실적의 완제품 로트를 선택하세요."
                  : "로트를 추적하지 않는 품목입니다.",
              );
            if (new Quantity(input.quantity).gt((lot ?? inspection).remaining))
              throw conflict(
                "검사한 생산 수량보다 많이 격리할 수 없습니다.",
                "NONCONFORMANCE_CONFLICT",
              );
            await requireWarehouses(tx, orgId, [input.warehouseId]);
            await quarantineWarehouse(tx, orgId, input.quarantineWarehouseId);
            const entry = await postEntry(
              tx,
              ctx,
              orgId,
              { kind: "QUARANTINE" },
              [
                {
                  itemId: inspection.itemId,
                  warehouseId: input.warehouseId,
                  quantity: "-" + input.quantity,
                },
                {
                  itemId: inspection.itemId,
                  warehouseId: input.quarantineWarehouseId,
                  quantity: input.quantity,
                },
              ],
              undefined,
              input.lotId
                ? [
                    {
                      itemId: inspection.itemId,
                      warehouseId: input.warehouseId,
                      direction: "OUT",
                      lotId: input.lotId,
                      quantity: input.quantity,
                    },
                  ]
                : undefined,
            );
            const [row] = await tx
              .insert(nonconformances)
              .values({
                orgId,
                code: input.code,
                inspectionId: inspection.id,
                itemId: inspection.itemId,
                lotId: input.lotId,
                warehouseId: input.warehouseId,
                quarantineWarehouseId: input.quarantineWarehouseId,
                entryId: entry.id,
                quantity: input.quantity,
                reason: input.reason,
                createdBy: actor.id,
              })
              .onConflictDoNothing()
              .returning({ id: nonconformances.id });
            if (!row)
              throw conflict(
                "이미 등록된 부적합 코드입니다.",
                "NONCONFORMANCE_CONFLICT",
              );
            return { id: row.id, entryId: entry.id };
          }
          case "rework": {
            const row = await loadNonconformance(
              input.nonconformanceId,
              input.rowVersion,
            );
            await allocate(row, input.quantity);
            const componentIds = input.components.map((line) => line.itemId);
            if (
              componentIds.includes(row.itemId) ||
              new Set(componentIds).size !== componentIds.length
            )
              throw invalid(
                "추가 자재는 재작업 품목과 다른 품목을 한 번씩 입력하세요.",
              );
            if (componentIds.length) {
              const known = await tx
                .select({ id: items.id })
                .from(items)
                .where(
                  and(eq(items.orgId, orgId), inArray(items.id, componentIds)),
                );
              if (known.length !== componentIds.length)
                throw invalid("이 조직에 등록된 추가 자재를 선택하세요.");
              await requireWarehouses(
                tx,
                orgId,
                input.components.map((line) => line.warehouseId),
              );
            }
            const submitted = input.lotAllocations ?? [];
            if (submitted.some((line) => line.itemId === row.itemId))
              throw invalid("재작업 품목의 로트는 부적합 로트로 배부됩니다.");
            const allocations: LotAllocation[] = [...submitted];
            let outputCode: string | null = null;
            if (row.lotId) {
              const [source] = await tx
                .select()
                .from(lots)
                .where(eq(lots.id, row.lotId));
              outputCode = source.code + "-" + input.code;
              allocations.push(
                {
                  itemId: row.itemId,
                  warehouseId: row.quarantineWarehouseId,
                  direction: "OUT",
                  lotId: row.lotId,
                  quantity: input.quantity,
                },
                {
                  itemId: row.itemId,
                  warehouseId: row.quarantineWarehouseId,
                  direction: "IN",
                  quantity: input.quantity,
                  newLot: {
                    code: outputCode,
                    manufacturedOn: source.manufacturedOn,
                    ...(source.expiresOn && { expiresOn: source.expiresOn }),
                  },
                },
              );
            }
            const entry = await postEntry(
              tx,
              ctx,
              orgId,
              { kind: "REWORK" },
              [
                {
                  itemId: row.itemId,
                  warehouseId: row.quarantineWarehouseId,
                  quantity: "-" + input.quantity,
                },
                ...input.components.map((line) => ({
                  ...line,
                  quantity: "-" + line.quantity,
                })),
                {
                  itemId: row.itemId,
                  warehouseId: row.quarantineWarehouseId,
                  quantity: input.quantity,
                },
              ],
              undefined,
              allocations.length ? allocations : undefined,
            );
            const [output] = outputCode
              ? await tx
                  .select({ id: lots.id })
                  .from(lots)
                  .where(
                    and(
                      eq(lots.orgId, orgId),
                      eq(lots.itemId, row.itemId),
                      eq(lots.code, outputCode),
                    ),
                  )
              : [];
            const created = await record({
              orgId,
              nonconformanceId: row.id,
              kind: "REWORK",
              code: input.code,
              quantity: input.quantity,
              reason: input.reason,
              status: "REWORKED",
              components: input.components,
              entryId: entry.id,
              outputLotId: output?.id,
              createdBy: actor.id,
            });
            return { id: created.id, entryId: entry.id };
          }
          case "reinspect": {
            const [found] = await tx
              .select({ disposition: dispositions, row: nonconformances })
              .from(dispositions)
              .innerJoin(
                nonconformances,
                eq(nonconformances.id, dispositions.nonconformanceId),
              )
              .where(
                and(
                  eq(dispositions.id, input.dispositionId),
                  eq(dispositions.orgId, orgId),
                  eq(dispositions.kind, "REWORK"),
                ),
              );
            if (!found) throw invalid("이 조직의 재작업 지시를 선택하세요.");
            const { disposition, row } = found;
            if (disposition.rowVersion !== input.rowVersion)
              throw conflict(
                "재작업 지시가 갱신되었습니다. 다시 조회하세요.",
                "NONCONFORMANCE_CONFLICT",
              );
            if (disposition.status !== "REWORKED")
              throw conflict(
                "이미 재검사를 확정한 재작업 지시입니다.",
                "NONCONFORMANCE_CONFLICT",
              );
            const [standard] = await tx
              .select()
              .from(standards)
              .where(
                and(
                  eq(standards.id, input.standardId),
                  eq(standards.orgId, orgId),
                  eq(standards.itemId, row.itemId),
                ),
              );
            if (!standard)
              throw invalid("재작업 품목의 품질 기준을 선택하세요.");
            const findings = evaluateChecks(standard.checks, input.readings);
            const passed = findings.every((finding) => finding.passed);
            const [inspection] = await tx
              .insert(inspections)
              .values({
                entryId: disposition.entryId,
                standardId: standard.id,
                passed,
                findings,
              })
              .onConflictDoNothing()
              .returning({ id: inspections.id });
            if (!inspection)
              throw conflict(
                "이미 재검사를 확정한 재작업 지시입니다.",
                "NONCONFORMANCE_CONFLICT",
              );
            let releaseEntryId: string | null = null;
            let child: string | null = null;
            if (passed) {
              await requireWarehouses(tx, orgId, [row.warehouseId]);
              releaseEntryId = (
                await leaveQuarantine(
                  tx,
                  ctx,
                  orgId,
                  row,
                  disposition.outputLotId,
                  disposition.quantity,
                  row.warehouseId,
                )
              ).id;
            } else {
              const [created] = await tx
                .insert(nonconformances)
                .values({
                  orgId,
                  code: row.code + "-" + disposition.code,
                  inspectionId: inspection.id,
                  itemId: row.itemId,
                  lotId: disposition.outputLotId,
                  warehouseId: row.warehouseId,
                  quarantineWarehouseId: row.quarantineWarehouseId,
                  entryId: disposition.entryId,
                  quantity: disposition.quantity,
                  reason: findings
                    .filter((finding) => !finding.passed)
                    .map((finding) => finding.note)
                    .join(", "),
                  createdBy: actor.id,
                })
                .onConflictDoNothing()
                .returning({ id: nonconformances.id });
              if (!created)
                throw conflict(
                  "재검사 부적합 코드가 이미 사용 중입니다.",
                  "NONCONFORMANCE_CONFLICT",
                );
              child = created.id;
            }
            await tx
              .update(dispositions)
              .set({
                status: passed ? "PASSED" : "FAILED",
                inspectionId: inspection.id,
                releaseEntryId,
                rowVersion: disposition.rowVersion + 1,
              })
              .where(eq(dispositions.id, disposition.id));
            return {
              id: disposition.id,
              inspectionId: inspection.id,
              entryId: releaseEntryId,
              nonconformanceId: child,
            };
          }
          case "scrap":
          case "release": {
            const row = await loadNonconformance(
              input.nonconformanceId,
              input.rowVersion,
            );
            const scrapping = input.action === "scrap";
            const lossAccountId = scrapping ? input.lossAccountId : undefined;
            if (scrapping) {
              const valued = Boolean(await valuationSettings(tx, orgId));
              if (valued !== Boolean(lossAccountId))
                throw invalid(
                  valued
                    ? "폐기 손실을 기록할 비용 계정을 선택하세요."
                    : "재고평가 개시 전에는 손실 계정을 선택하지 않습니다.",
                );
            } else await requireWarehouses(tx, orgId, [row.warehouseId]);
            await allocate(row, input.quantity);
            const entry = await leaveQuarantine(
              tx,
              ctx,
              orgId,
              row,
              row.lotId,
              input.quantity,
              scrapping ? null : row.warehouseId,
              lossAccountId,
            );
            const created = await record({
              orgId,
              nonconformanceId: row.id,
              kind: scrapping ? "SCRAP" : "RELEASE",
              quantity: input.quantity,
              reason: input.reason,
              status: "DONE",
              entryId: entry.id,
              lossAccountId,
              createdBy: actor.id,
            });
            return { id: created.id, entryId: entry.id };
          }
        }
      },
      ["quantity", "status"],
    );
  });
}
