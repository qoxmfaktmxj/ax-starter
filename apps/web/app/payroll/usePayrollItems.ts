"use client";

import { useState, type FormEvent } from "react";
import type { PayrollItem } from "@/packages/contracts/payroll";
import type { useMutation } from "../PageShell";

export const endpoint = "/api/payroll";
export const initialItem: PayrollItem = {
  code: "",
  name: "",
  kind: "earning",
  enabled: true,
  rowVersion: 0,
  accountCode: null,
  nonTaxable: null,
};

// 지급/공제 항목 목록과 편집 중인 항목. 저장은 급여 계산과 같은 mutation으로 보낸다.
export function usePayrollItems({
  items,
  employeeNo,
  mutation,
}: {
  items: PayrollItem[];
  employeeNo: string;
  mutation: ReturnType<typeof useMutation>;
}) {
  const [item, setItem] = useState(initialItem);
  const [catalog, setCatalog] = useState(items);
  const savedItem =
    catalog.find((entry) => item.rowVersion && entry.code === item.code) ??
    initialItem;
  const itemDirty =
    item.code !== savedItem.code ||
    item.name !== savedItem.name ||
    item.kind !== savedItem.kind ||
    item.enabled !== savedItem.enabled ||
    (item.accountCode || null) !== (savedItem.accountCode || null) ||
    (item.nonTaxable ?? null) !== (savedItem.nonTaxable ?? null);

  function saveItem(e: FormEvent) {
    e.preventDefault();
    const saved = {
      ...item,
      accountCode: item.accountCode?.trim() || null,
      nonTaxable: item.kind === "earning" ? (item.nonTaxable ?? null) : null,
    };
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        action: "saveItem",
        employeeNo,
        ...saved,
        rowVersion: item.rowVersion || null,
      });
      setCatalog((current) =>
        [
          ...current.filter((entry) => entry.code !== item.code),
          { ...saved, rowVersion: item.rowVersion + 1 },
        ].sort((a, b) => a.code.localeCompare(b.code)),
      );
      setItem(initialItem);
    });
  }

  return { item, setItem, catalog, itemDirty, saveItem };
}
