"use client";

import { useState, type FormEvent } from "react";
import Decimal from "decimal.js";
import type { LotOptions } from "@/packages/contracts/inventory-lot";
import type { ManufacturingSnapshot } from "@/packages/contracts/manufacturing";
import { useRemote } from "@/packages/ui/request";
import { movementFields } from "../LotFields";
import { useDraftGuard, useSessionExpiry } from "../NavigationGuard";
import { useMutation } from "../PageShell";
import { endpoint, type Action } from "./actions";
import { amount } from "./columns";

/** 등록 폼의 입력 상태, 선택지, 저장 요청. */
export function useRegister({
  action,
  data,
  onSaved,
}: {
  action: Action;
  data: ManufacturingSnapshot;
  onSaved: () => void;
}) {
  const mutation = useMutation();
  const [kind, setKind] = useState("RECEIPT");
  const [selectedOrder, setSelectedOrder] = useState("");
  const [materials, setMaterials] = useState([0]);
  const [checks, setChecks] = useState([{ key: 0, kind: "VISUAL" }]);
  const [entryId, setEntryId] = useState("");
  const [standardId, setStandardId] = useState("");
  const [selectedBom, setSelectedBom] = useState("");
  const [routingId, setRoutingId] = useState("");
  const [operations, setOperations] = useState([0]);
  const [cardId, setCardId] = useState("");
  const [draft, setDraft] = useState<string>("");
  const [receiptCost, setReceiptCost] = useState("");
  const [lotItemId, setLotItemId] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [receiptId, setReceiptId] = useState("");
  const [movementQuantity, setMovementQuantity] = useState("");
  const lotRelevant = ["movement", "purchaseReceipt", "production"].includes(
    action,
  );
  const unauthorized = useSessionExpiry();
  const lotOptions = useRemote<LotOptions>(
    lotRelevant && data.orgId
      ? "/api/manufacturing/lots/options?" +
          new URLSearchParams({ orgId: data.orgId, purpose: "manufacturing" })
      : null,
    unauthorized,
  );
  const needsReceiptValuation =
    data.valuationActive &&
    (action === "purchaseReceipt" ||
      (action === "movement" && kind === "RECEIPT"));
  useDraftGuard({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  const items = data.items.map((item) => ({
    id: item.id,
    label: item.code + " / " + item.name + " / " + item.unit,
  }));
  const warehouses = data.warehouses
    .filter((row) => !row.custodySupplierId && !row.quarantine)
    .map((row) => ({
      id: row.id,
      label: row.code + " / " + row.name,
    }));
  const boms = data.boms.map((row) => ({ id: row.id, label: row.code }));
  // MES에 배포한 작업지시는 작업 현장과 생산 현황에서 처리한다.
  const inMes = new Set(
    data.orders.filter((order) => order.mes).map((order) => order.id),
  );
  const openOrders = data.orders.filter(
    (order) =>
      !inMes.has(order.id) &&
      order.completed !== order.quantity &&
      !data.jobCards.some(
        (card) => card.orderId === order.id && !card.completedAt,
      ),
  );
  const readyCards = data.jobCards.filter(
    (card) =>
      !inMes.has(card.orderId) &&
      !card.completedAt &&
      !data.jobCards.some(
        (other) =>
          other.orderId === card.orderId &&
          other.ordinal < card.ordinal &&
          !other.completedAt,
      ),
  );
  const selectedCard = readyCards.find((card) => card.id === cardId);
  const workCenters = data.workCenters.map((row) => ({
    id: row.id,
    label: row.code + " / " + row.name,
  }));
  const orders = openOrders.map((row) => ({
    id: row.id,
    label:
      row.code + " / " + amount(row.completed) + " / " + amount(row.quantity),
  }));
  const receipts = data.purchaseReceipts.map((row) => ({
    id: row.id,
    label:
      row.code +
      " / " +
      row.name +
      " / " +
      row.quantity +
      " " +
      row.unit +
      " / " +
      row.location,
  }));
  const order = openOrders.find((row) => row.id === selectedOrder);
  const productionBom = data.boms.find((row) => row.id === order?.bomId);
  const selectedReceipt = data.purchaseReceipts.find(
    (row) => row.id === receiptId,
  );
  const receiptItem = data.items.find(
    (row) => row.id === selectedReceipt?.itemId,
  );
  const itemLabel = (id: string) =>
    items.find((item) => item.id === id)?.label ?? id;
  const requirements =
    action === "movement"
      ? [
          {
            itemId: lotItemId,
            warehouseId: kind === "RECEIPT" ? targetId : sourceId,
            direction: kind === "RECEIPT" ? ("IN" as const) : ("OUT" as const),
            label: itemLabel(lotItemId),
            quantity: movementQuantity,
          },
        ]
      : action === "purchaseReceipt" && selectedReceipt && receiptItem
        ? [
            {
              itemId: receiptItem.id,
              warehouseId: targetId,
              direction: "IN" as const,
              label: itemLabel(receiptItem.id),
              quantity: String(selectedReceipt.quantity),
            },
          ]
        : action === "production" && order && productionBom
          ? [
              ...productionBom.materials.map((row) => ({
                itemId: row.itemId,
                warehouseId: order.sourceId,
                direction: "OUT" as const,
                label: itemLabel(row.itemId),
                quantity: /^\d+(\.\d+)?$/.test(movementQuantity)
                  ? new Decimal(row.quantity).mul(movementQuantity).toFixed()
                  : undefined,
              })),
              {
                itemId: productionBom.productId,
                warehouseId: order.targetId,
                direction: "IN" as const,
                label: itemLabel(productionBom.productId),
                quantity: movementQuantity,
                single: true,
              },
            ]
          : [];
  const inspected = new Set(data.inspections.map((row) => row.entryId));
  const pendingInspection = data.productionRecords.filter(
    (row) =>
      !inspected.has(row.id) &&
      data.standards.some((standard) => standard.itemId === row.itemId),
  );
  const entry = pendingInspection.find((row) => row.id === entryId);
  const standard = data.standards.find((row) => row.id === standardId);
  const prerequisites = {
    item: true,
    warehouse: true,
    movement: items.length > 0 && warehouses.length > 0,
    purchaseReceipt: receipts.length > 0 && warehouses.length > 0,
    bom: items.length >= 2,
    workOrder: boms.length > 0 && warehouses.length > 0,
    production: orders.length > 0,
    qualityStandard: items.length > 0,
    inspection: pendingInspection.length > 0,
    workCenter: true,
    routing: boms.length > 0 && workCenters.length > 0,
    jobCard: readyCards.length > 0,
  };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lotRelevant && !lotOptions.data) return;
    const { values, lotAllocations } = movementFields(event.currentTarget);
    const valuation = needsReceiptValuation
      ? {
          unitCost: values.receiptUnitCost,
          reference: values.receiptReference,
          ...(values.receiptZeroCost && { zeroCost: true }),
        }
      : undefined;
    delete values.receiptUnitCost;
    delete values.receiptReference;
    delete values.receiptZeroCost;
    const payload =
      action === "bom"
        ? {
            code: values.code,
            productId: values.productId,
            materials: materials.map((key) => ({
              itemId: values["material" + key],
              quantity: values["quantity" + key],
            })),
          }
        : action === "qualityStandard"
          ? {
              code: values.code,
              itemId: values.itemId,
              checks: checks.map(({ key, kind }) => ({
                code: values["checkCode" + key],
                name: values["checkName" + key],
                kind,
                min: values["min" + key],
                max: values["max" + key],
              })),
            }
          : action === "inspection"
            ? {
                entryId,
                standardId,
                readings: standard?.checks.map(({ code }) => ({
                  code,
                  value: values["value" + code],
                  note: values["note" + code],
                })),
              }
            : action === "routing"
              ? {
                  code: values.code,
                  bomId: values.bomId,
                  operations: operations.map((key) => ({
                    name: values["operation" + key],
                    workCenterId: values["workCenter" + key],
                  })),
                }
              : action === "jobCard"
                ? {
                    cardId,
                    transition: selectedCard?.startedAt ? "COMPLETE" : "START",
                  }
                : {
                    ...values,
                    ...(action === "production" && {
                      rowVersion: order?.rowVersion,
                    }),
                    ...(action === "workOrder" && {
                      routingId: routingId || undefined,
                    }),
                    ...(action === "warehouse" && {
                      quarantine: values.quarantine === "on",
                    }),
                  };
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        orgId: data.orgId,
        action,
        ...payload,
        valuation,
        lotAllocations,
      });
      setDraft("");
      onSaved();
    });
  }

  return {
    action,
    data,
    mutation,
    submit,
    setDraft,
    prerequisites,
    lotRelevant,
    lotOptions,
    requirements,
    needsReceiptValuation,
    items,
    warehouses,
    boms,
    workCenters,
    orders,
    receipts,
    readyCards,
    selectedCard,
    pendingInspection,
    entry,
    standard,
    kind,
    setKind,
    selectedOrder,
    setSelectedOrder,
    materials,
    setMaterials,
    checks,
    setChecks,
    entryId,
    setEntryId,
    standardId,
    setStandardId,
    selectedBom,
    setSelectedBom,
    routingId,
    setRoutingId,
    operations,
    setOperations,
    cardId,
    setCardId,
    receiptCost,
    setReceiptCost,
    lotItemId,
    setLotItemId,
    sourceId,
    setSourceId,
    targetId,
    setTargetId,
    receiptId,
    setReceiptId,
    movementQuantity,
    setMovementQuantity,
  };
}
export type RegisterForm = ReturnType<typeof useRegister>;
