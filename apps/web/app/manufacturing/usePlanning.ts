"use client";

import { useState, type FormEvent } from "react";
import type {
  ManufacturingBom,
  ManufacturingSnapshot,
} from "@/packages/contracts/manufacturing";
import type {
  PlanDemand,
  PlanningRegister,
} from "@/packages/contracts/manufacturing-planning";
import { useRemote } from "@/packages/ui/request";
import { useDraftGuard, useSessionExpiry } from "../NavigationGuard";
import { useMutation } from "../PageShell";

const endpoint = "/api/manufacturing/plans";
export type Source = PlanningRegister["salesOrders"][number];

function subassemblyOptions(
  catalog: ManufacturingBom[],
  rootIds: string[],
  choices: Record<string, string>,
) {
  const roots = catalog.filter((bom) => rootIds.includes(bom.id));
  const visited = new Set(roots.map((bom) => bom.productId));
  const frontier = roots.flatMap((bom) =>
    bom.materials.map((material) => material.itemId),
  );
  const options: { itemId: string; boms: ManufacturingBom[] }[] = [];
  for (const itemId of frontier) {
    if (visited.has(itemId)) continue;
    visited.add(itemId);
    const boms = catalog.filter((bom) => bom.productId === itemId);
    if (boms.length > 1) options.push({ itemId, boms });
    const selected =
      boms.length === 1
        ? boms[0]
        : boms.find((bom) => bom.id === choices[itemId]);
    if (selected)
      frontier.push(...selected.materials.map((material) => material.itemId));
  }
  return options;
}

/** 생산계획 등록 폼의 입력 상태, 선택지, 저장 요청. */
export function usePlanForm({
  data,
  sources,
  onSaved,
}: {
  data: ManufacturingSnapshot;
  sources: Source[];
  onSaved: (id: string) => void;
}) {
  const mutation = useMutation();
  const [kind, setKind] = useState<string>("MANUAL");
  const [orderId, setOrderId] = useState("");
  const [manual, setManual] = useState([0]);
  const [draft, setDraft] = useState("");
  const [rootBoms, setRootBoms] = useState<Record<string, string>>({});
  const [subassemblyBoms, setSubassemblyBoms] = useState<
    Record<string, string>
  >({});
  useDraftGuard({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  const order = sources.find((row) => row.id === orderId);
  function salesBom(itemId: string) {
    const matching = data.boms.filter((bom) => bom.productId === itemId);
    return rootBoms[itemId] ?? (matching.length === 1 ? matching[0].id : "");
  }
  const chosenRoots =
    kind === "MANUAL"
      ? manual.map((id) => rootBoms[id] ?? "")
      : (order?.lines.map(({ itemId }) => salesBom(itemId)) ?? []);
  const subOptions = subassemblyOptions(
    data.boms,
    chosenRoots,
    subassemblyBoms,
  );
  const warehouses = data.warehouses
    .filter((row) => !row.custodySupplierId && !row.quarantine)
    .map((row) => ({ id: row.id, label: row.code + " / " + row.name }));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const choice = (key: string | number) => ({
      bomId: String(fields.get("bom" + key) ?? ""),
      routingId: String(fields.get("routing" + key) ?? "") || undefined,
    });
    const demand: PlanDemand | undefined =
      kind === "MANUAL"
        ? {
            kind: "MANUAL",
            lines: manual.map((key) => ({
              ...choice(key),
              quantity: String(fields.get("qty" + key)),
            })),
          }
        : order && {
            kind: "SALES",
            orderId: order.id,
            lines: order.lines.map(({ itemId }) => ({
              ...choice(itemId),
              itemId,
            })),
          };
    if (!demand) return;
    if (subOptions.length > 0)
      demand.subassemblies = subOptions.map(({ itemId }) => ({
        itemId,
        bomId: String(fields.get("subassembly" + itemId) ?? ""),
      }));
    void mutation.run(async () => {
      const result = await mutation.send<{ id: string }>(endpoint, {
        action: "create",
        orgId: data.orgId,
        code: fields.get("code"),
        sourceId: fields.get("sourceId"),
        targetId: fields.get("targetId"),
        demand,
      });
      setDraft("");
      onSaved(result.id);
    });
  }

  return {
    mutation,
    submit,
    setDraft,
    kind,
    setKind,
    orderId,
    setOrderId,
    manual,
    setManual,
    rootBoms,
    setRootBoms,
    subassemblyBoms,
    setSubassemblyBoms,
    order,
    salesBom,
    subOptions,
    warehouses,
  };
}

/** 생산계획 목록 조회와 선택한 계획의 재계산, 전환, 취소 요청. */
export function usePlans(data: ManufacturingSnapshot) {
  const unauthorized = useSessionExpiry();
  const register = useRemote<PlanningRegister>(
    endpoint + "?orgId=" + data.orgId,
    unauthorized,
  );
  const mutation = useMutation();
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmCancel, setConfirmCancel] = useState(false);
  useDraftGuard({ dirty: false, busy: mutation.busy });
  const plan = register.data?.plans.find((row) => row.id === selected);

  function update(action: "refresh" | "convert" | "cancel") {
    if (!plan) return;
    void mutation.run(async () => {
      const result = await mutation.send<{ workOrderIds?: string[] }>(
        endpoint,
        {
          action,
          orgId: data.orgId,
          planId: plan.id,
          rowVersion: plan.rowVersion,
        },
      );
      setNotice(
        action === "convert" && result.workOrderIds?.length === 0
          ? "생산할 수량이 없어 작업지시 없이 전환했습니다."
          : "저장했습니다.",
      );
      setConfirmCancel(false);
      register.reload();
    });
  }

  return {
    register,
    mutation,
    update,
    plan,
    creating,
    setCreating,
    selected,
    setSelected,
    notice,
    setNotice,
    confirmCancel,
    setConfirmCancel,
  };
}
