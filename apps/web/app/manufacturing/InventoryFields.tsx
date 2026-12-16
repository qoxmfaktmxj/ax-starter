"use client";

import type { ReactNode } from "react";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { CheckboxField } from "@/packages/ui/workspace/CheckboxField";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { TextField } from "@/packages/ui/workspace/Workspace";
import { movementNames } from "./columns";
import type { RegisterForm } from "./useRegister";

/** 재고 탭 등록 입력: 입출고/이동, 구매 입고 반영, 입고 평가. */
export function InventoryFields({
  form,
  source,
  target,
  quantityField,
}: {
  form: RegisterForm;
  source: ReactNode;
  target: ReactNode;
  quantityField: ReactNode;
}) {
  const { t } = useLanguage();
  const {
    action,
    needsReceiptValuation,
    items,
    warehouses,
    receipts,
    kind,
    setKind,
    lotItemId,
    setLotItemId,
    receiptId,
    setReceiptId,
    receiptCost,
    setReceiptCost,
  } = form;
  return (
    <>
      {action === "movement" && (
        <>
          <SelectField
            label="구분"
            name="kind"
            value={kind}
            onChange={setKind}
            options={Object.entries(movementNames)
              .slice(0, warehouses.length > 1 ? 3 : 2)
              .map(([id, label]) => ({ id, label: t(label) }))}
          />
          <SelectField
            label="품목"
            name="itemId"
            options={items}
            value={lotItemId}
            onChange={setLotItemId}
          />
          {kind !== "RECEIPT" && source}
          {kind !== "ISSUE" && target}
          {quantityField}
        </>
      )}
      {action === "purchaseReceipt" && (
        <>
          <SelectField
            label="미반영 구매 입고"
            name="receiptId"
            options={receipts}
            value={receiptId}
            onChange={setReceiptId}
          />
          {target}
        </>
      )}
      {needsReceiptValuation && (
        <>
          <TextField
            label="입고 평가 단가(원)"
            name="receiptUnitCost"
            required
            inputMode="decimal"
            pattern="[0-9]{1,16}(\.[0-9]{1,6})?"
            maxLength={23}
            value={receiptCost}
            onChange={(event) => setReceiptCost(event.target.value)}
          />
          <TextField
            label="입고 평가 근거"
            name="receiptReference"
            maxLength={200}
            hint="구매 전표나 취득 자료의 식별자를 입력하세요."
            required
          />
          {receiptCost && /^0+(\.0+)?$/.test(receiptCost) && (
            <CheckboxField
              label="0원 취득 근거 확인"
              name="receiptZeroCost"
              required
            />
          )}
        </>
      )}
    </>
  );
}
