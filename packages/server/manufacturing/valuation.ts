import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import {
  inventoryValuationCommand,
  type InventoryValuationSnapshot,
} from "../../contracts/inventory-valuation";
import type { ExecutionContext } from "../../core/authz";
import type { ApprovalTx } from "../approvals/service";
import { approvalActor, approvalWrite, command } from "../approvals/service";
import { db } from "../db";
import {
  approvalRequests,
  organizations,
  purchaseOrders,
  purchaseReceipts,
} from "../db/schema";
import {
  inventoryLedgerBalance,
  validateInventoryAccounts,
  verifyInventoryOpening,
} from "../finance/inventory";
import { authorize, journalNumber } from "../finance/service";
import { assertFinancePostingOpen } from "../finance/posting-period";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
  financeOpenItems,
} from "../finance/tables";
import { lockInventory } from "./service";
import {
  manufacturingItems as items,
  manufacturingWarehouses as warehouses,
  stockEntries,
  stockMovements,
} from "./tables";
import { InventoryNumber, valuationSettings } from "./valuation-post";
import { businessDate } from "../../core/time-zone";
import {
  inventoryValuationBalances as balances,
  inventoryValuationMovements as values,
  inventoryValuationOpenings as openings,
  inventoryValuationSettings as settings,
} from "./valuation-tables";
import { conflict, notFound as _notFound } from "../errors";

const notFound = () => _notFound("재고평가를 조회할 조직을 찾을 수 없습니다.");
const net = sql<string>`sum(${financeLedgerEntries.debit} - ${financeLedgerEntries.credit})`;
const balanceKey = (itemId: string, warehouseId: string) =>
  itemId + warehouseId;
const assignedAccountColumns = [
  settings.inventoryAccountId,
  settings.receivedNotBilledAccountId,
  settings.cogsAccountId,
  settings.adjustmentAccountId,
  settings.priceVarianceAccountId,
];

function stockBalances(tx: ApprovalTx, orgId: string) {
  return tx
    .select({
      itemId: stockMovements.itemId,
      warehouseId: stockMovements.warehouseId,
      quantity: sql<string>`sum(${stockMovements.quantity})`,
    })
    .from(stockMovements)
    .innerJoin(stockEntries, eq(stockMovements.entryId, stockEntries.id))
    .where(eq(stockEntries.orgId, orgId))
    .groupBy(stockMovements.itemId, stockMovements.warehouseId)
    .having(sql`sum(${stockMovements.quantity}) <> 0`)
    .orderBy(asc(stockMovements.warehouseId), asc(stockMovements.itemId));
}

async function openingAccounts(tx: ApprovalTx, today: string) {
  const accounts = await tx
    .select({
      id: financeAccounts.id,
      code: financeAccounts.code,
      name: financeAccounts.name,
      type: financeAccounts.type,
    })
    .from(financeAccounts)
    .where(
      and(
        eq(financeAccounts.active, true),
        eq(financeAccounts.isBank, false),
        inArray(financeAccounts.type, ["ASSET", "LIABILITY", "EXPENSE"]),
        notExists(
          tx
            .select({ orgId: settings.orgId })
            .from(settings)
            .where(
              or(
                ...assignedAccountColumns.map((column) =>
                  eq(column, financeAccounts.id),
                ),
              ),
            ),
        ),
      ),
    )
    .orderBy(financeAccounts.code);
  const rows = await tx
    .select({ accountId: financeLedgerEntries.accountId, amount: net })
    .from(financeLedgerEntries)
    .innerJoin(
      financeJournals,
      eq(financeJournals.id, financeLedgerEntries.journalId),
    )
    .where(
      and(
        isNotNull(financeJournals.postedAt),
        lte(financeJournals.postingDate, today),
      ),
    )
    .groupBy(financeLedgerEntries.accountId);
  const amounts = new Map(rows.map((row) => [row.accountId, row.amount]));
  const eligible = new Set(accounts.map((row) => row.id));
  const journalRows = await tx
    .select({
      id: financeJournals.id,
      accountId: financeLedgerEntries.accountId,
      sequence: financeJournals.sequence,
      postingDate: financeJournals.postingDate,
      amount: net,
    })
    .from(financeLedgerEntries)
    .innerJoin(
      financeJournals,
      eq(financeJournals.id, financeLedgerEntries.journalId),
    )
    .innerJoin(
      financeAccounts,
      eq(financeAccounts.id, financeLedgerEntries.accountId),
    )
    .where(
      and(
        eq(financeAccounts.type, "ASSET"),
        eq(financeAccounts.active, true),
        isNotNull(financeJournals.postedAt),
        lte(financeJournals.postingDate, today),
      ),
    )
    .groupBy(financeJournals.id, financeLedgerEntries.accountId)
    .having(gt(net, "0"))
    .orderBy(desc(financeJournals.postingDate), desc(financeJournals.sequence));
  return {
    accounts: accounts.map((row) => ({
      ...row,
      balance: amounts.get(row.id) ?? "0",
    })),
    openingJournals: journalRows
      .filter((row) => eligible.has(row.accountId))
      .map(({ id, accountId, sequence, postingDate, amount }) => ({
        id,
        accountId,
        postingDate,
        amount,
        number: journalNumber(sequence),
      })),
  };
}

export function readInventoryValuation(
  ctx: ExecutionContext,
  selection: string | null,
  page: number,
): Promise<InventoryValuationSnapshot> {
  return db.transaction(
    async (tx) => {
      authorize(ctx, await approvalActor(tx, ctx));
      const orgs = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .orderBy(organizations.code);
      if (selection && !orgs.some((org) => org.id === selection))
        throw notFound();
      const orgId = selection ?? orgs[0]?.id ?? null;
      if (!orgId)
        return {
          organizations: orgs,
          orgId,
          items: [],
          warehouses: [],
          active: false,
          canOpen: false,
          openedAt: null,
          openingJournalId: null,
          reference: null,
          totalAmount: "0",
          balances: [],
          accounts: [],
          openingJournals: [],
          entries: [],
          hasNext: false,
        };
      const config = await valuationSettings(tx, orgId);
      const accountData = config
        ? { accounts: [], openingJournals: [] }
        : await openingAccounts(tx, businessDate());
      const itemRows = await tx
        .select({
          id: items.id,
          code: items.code,
          name: items.name,
          unit: items.unit,
        })
        .from(items)
        .where(eq(items.orgId, orgId))
        .orderBy(items.code);
      const warehouseRows = await tx
        .select({
          id: warehouses.id,
          code: warehouses.code,
          name: warehouses.name,
        })
        .from(warehouses)
        .where(eq(warehouses.orgId, orgId))
        .orderBy(warehouses.code);
      const stock = await stockBalances(tx, orgId);
      const evaluated = config
        ? await tx.select().from(balances).where(eq(balances.orgId, orgId))
        : [];
      const balanceByKey = new Map(
        evaluated.map((row) => [balanceKey(row.itemId, row.warehouseId), row]),
      );
      const entries = config
        ? await tx
            .select({
              movementId: values.movementId,
              entryId: stockEntries.id,
              itemId: stockMovements.itemId,
              warehouseId: stockMovements.warehouseId,
              kind: stockEntries.kind,
              quantity: stockMovements.quantity,
              amount: values.amount,
              reference: values.reference,
              inputUnitCost: values.inputUnitCost,
              createdAt: stockEntries.createdAt,
              journalId: values.journalId,
            })
            .from(values)
            .innerJoin(stockMovements, eq(values.movementId, stockMovements.id))
            .innerJoin(
              stockEntries,
              eq(stockMovements.entryId, stockEntries.id),
            )
            .where(eq(values.orgId, orgId))
            .orderBy(
              desc(stockEntries.createdAt),
              desc(stockEntries.id),
              desc(values.movementId),
            )
            .offset((page - 1) * 50)
            .limit(51)
        : [];
      return {
        orgId,
        organizations: orgs,
        items: itemRows,
        warehouses: warehouseRows,
        ...accountData,
        active: Boolean(config),
        canOpen: !config,
        openedAt: config?.openedAt.toISOString() ?? null,
        openingJournalId: config?.openingJournalId ?? null,
        reference: config?.reference ?? null,
        totalAmount: evaluated
          .reduce((total, row) => total + BigInt(row.amount), 0n)
          .toString(),
        balances: stock.map((row) => {
          const evaluated = balanceByKey.get(
            balanceKey(row.itemId, row.warehouseId),
          );
          const amount = evaluated?.amount ?? null;
          return {
            ...row,
            amount,
            unitCost:
              amount === null
                ? null
                : new InventoryNumber(amount)
                    .div(row.quantity)
                    .toDecimalPlaces(6)
                    .toFixed(),
          };
        }),
        entries: entries
          .slice(0, 50)
          .map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
        hasNext: entries.length > 50,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

export function openInventoryValuation(ctx: ExecutionContext, body: unknown) {
  const input = inventoryValuationCommand.parse(body);
  const { orgId } = input;
  const operation = "manufacturing.valuation.open";
  return approvalWrite(ctx, operation, async (tx, actor) => {
    authorize(ctx, actor);
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, orgId));
    if (!org) throw notFound();
    await lockInventory(tx, orgId);
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        if (await valuationSettings(tx, orgId))
          throw conflict(
            "이미 재고평가를 개시했습니다.",
            "INVENTORY_VALUATION_CONFLICT",
          );
        const [unreconciled] = await tx
          .select({ id: purchaseReceipts.id })
          .from(purchaseReceipts)
          .innerJoin(
            purchaseOrders,
            eq(purchaseOrders.id, purchaseReceipts.orderId),
          )
          .innerJoin(
            approvalRequests,
            eq(approvalRequests.id, purchaseOrders.approvalId),
          )
          .leftJoin(
            stockEntries,
            eq(stockEntries.purchaseReceiptId, purchaseReceipts.id),
          )
          .leftJoin(
            financeOpenItems,
            eq(financeOpenItems.receiptId, purchaseReceipts.id),
          )
          .where(
            and(
              eq(approvalRequests.orgId, orgId),
              sql`(${stockEntries.id} is null) <> (${financeOpenItems.id} is null)`,
            ),
          )
          .limit(1);
        if (unreconciled)
          throw conflict(
            "재고 반영 또는 매입 청구 한쪽만 완료한 구매 입고를 먼저 대사하세요.",
            "INVENTORY_VALUATION_CONFLICT",
          );

        const stock = await stockBalances(tx, orgId);
        const supplied = new Map(
          input.balances.map((row) => [
            balanceKey(row.itemId, row.warehouseId),
            row,
          ]),
        );
        if (
          supplied.size !== input.balances.length ||
          supplied.size !== stock.length ||
          stock.some((row) => {
            const entered = supplied.get(
              balanceKey(row.itemId, row.warehouseId),
            );
            return (
              !entered ||
              !new InventoryNumber(entered.quantity).eq(row.quantity)
            );
          })
        )
          throw conflict(
            "개시 잔액의 품목/창고 수량이 현재 재고 원장과 일치해야 합니다.",
            "INVENTORY_VALUATION_CONFLICT",
          );

        const openedAt = new Date();
        const openedDate = businessDate(openedAt);
        await assertFinancePostingOpen(tx, openedDate);
        await validateInventoryAccounts(tx, input, "update");
        const accountIds = [
          input.inventoryAccountId,
          input.receivedNotBilledAccountId,
          input.cogsAccountId,
          input.adjustmentAccountId,
          input.priceVarianceAccountId,
        ];
        const [allocated] = await tx
          .select({ orgId: settings.orgId })
          .from(settings)
          .where(
            or(
              ...assignedAccountColumns.map((column) =>
                inArray(column, accountIds),
              ),
            ),
          );
        if (allocated)
          throw conflict(
            "다른 조직의 재고평가에 이미 배정한 계정입니다.",
            "INVENTORY_VALUATION_CONFLICT",
          );
        const total = input.balances
          .reduce((sum, row) => sum + BigInt(row.amount), 0n)
          .toString();
        await verifyInventoryOpening(tx, {
          inventoryAccountId: input.inventoryAccountId,
          effectiveDate: openedDate,
          amount: total,
          journalId: input.openingJournalId,
          receivedNotBilledAccountId: input.receivedNotBilledAccountId,
        });
        if (
          (await inventoryLedgerBalance(
            tx,
            input.receivedNotBilledAccountId,
            openedDate,
          )) !== "0"
        )
          throw conflict(
            "개시 전 미청구 계정 잔액이 0원이어야 합니다.",
            "INVENTORY_VALUATION_CONFLICT",
          );
        await tx
          .insert(settings)
          .values({ ...input, openedAt, openedDate, openedBy: actor.id });
        const checked = input.balances.map((row) => ({ ...row, orgId }));
        if (checked.length) {
          await tx.insert(openings).values(checked);
          await tx.insert(balances).values(checked);
        }
        return { id: orgId };
      },
      ["reference", "openingJournalId", "balances"],
    );
  });
}
