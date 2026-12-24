"use client";

import { useState } from "react";
import type {
  LotAllocation,
  LotOptions,
} from "@/packages/contracts/inventory-lot";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { clientUuid } from "./clientUuid";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import "@/packages/ui/workspace/forms.css";

export type { LotOptions };
type Requirement = {
  itemId: string;
  warehouseId: string;
  direction: "IN" | "OUT";
  label: string;
  quantity?: string;
  single?: boolean;
};
const quantityPattern = "[0-9]{1,18}(\\.[0-9]{1,6})?";
const prefix = "_lot_";
const fields = [
  "item",
  "warehouse",
  "direction",
  "quantity",
  "lot",
  "code",
  "made",
  "expires",
] as const;

export function movementFields(form: HTMLFormElement) {
  const data = new FormData(form);
  const columns = Object.fromEntries(
    fields.map((field) => [field, data.getAll(prefix + field).map(String)]),
  );
  const lotAllocations: LotAllocation[] = columns.item.map((itemId, index) => {
    const lotId = columns.lot[index];
    const expiresOn = columns.expires[index];
    return {
      itemId,
      warehouseId: columns.warehouse[index],
      direction: columns.direction[index] === "OUT" ? "OUT" : "IN",
      quantity: columns.quantity[index],
      ...(lotId === "new"
        ? {
            newLot: {
              code: columns.code[index],
              manufacturedOn: columns.made[index],
              expiresOn: expiresOn || undefined,
            },
          }
        : { lotId }),
    };
  });
  const values = Object.fromEntries(
    [...data].filter(([key]) => !key.startsWith(prefix)),
  );
  return {
    values,
    lotAllocations: lotAllocations.length ? lotAllocations : undefined,
  };
}

export function lotQuantity(value: string) {
  return value.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
}

export function LotFields({
  options,
  requirements,
}: {
  options: LotOptions;
  requirements: Requirement[];
}) {
  const tracked = requirements.filter((row) =>
    options.trackedItemIds.includes(row.itemId),
  );
  const { t } = useLanguage();
  if (!tracked.length) return null;
  return (
    <div className="lotAllocationFields" aria-label={t("로트 배부")}>
      {tracked.map((requirement) => (
        <LotRequirement
          key={[
            requirement.itemId,
            requirement.warehouseId,
            requirement.direction,
          ].join(":")}
          requirement={requirement}
          options={options}
        />
      ))}
    </div>
  );
}

function LotRequirement({
  options,
  requirement,
}: {
  options: LotOptions;
  requirement: Requirement;
}) {
  const { t } = useLanguage();
  const [rows, setRows] = useState(() => [clientUuid()]);
  const inward = requirement.direction === "IN";
  const amounts = new Map(
    options.balances
      .filter((row) => row.warehouseId === requirement.warehouseId)
      .map((row) => [row.lotId, row.quantity]),
  );
  const lots = options.lots.filter(
    (lot) =>
      lot.itemId === requirement.itemId && (inward || amounts.has(lot.id)),
  );
  const canReceive = (lot: (typeof lots)[number]) =>
    !(inward && requirement.single && lot.productionIntakeClosed);
  const choices = [
    ...(inward ? [{ id: "new", label: t("새 로트") }] : []),
    ...lots.filter(canReceive).map((lot) => {
      const available = amounts.get(lot.id);
      const label = lot.expiresOn
        ? formatMessage(t("{0} / 유효기한 {1}"), [lot.code, lot.expiresOn])
        : lot.code;
      return {
        id: lot.id,
        label:
          available === undefined
            ? label
            : formatMessage(t("{0} / 잔량 {1}"), [
                label,
                lotQuantity(available),
              ]),
      };
    }),
  ];
  return (
    <fieldset className="lotRequirement">
      <legend>
        {requirement.label} / {t(inward ? "입고 로트" : "출고 로트")}
      </legend>
      {requirement.quantity && (
        <p>
          {formatMessage(t("배부 대상 수량 {0}"), [
            lotQuantity(requirement.quantity),
          ])}
        </p>
      )}
      {lots.some((lot) => !canReceive(lot)) && (
        <p>{t("출고 또는 소모한 로트에는 생산 실적을 합산할 수 없습니다.")}</p>
      )}
      {!choices.length && (
        <p role="status">{t("선택한 창고에 출고할 로트 잔량이 없습니다.")}</p>
      )}
      {rows.map((key, index) => (
        <AllocationRow
          key={key}
          index={index}
          requirement={requirement}
          choices={choices}
          remove={
            rows.length > 1
              ? () => setRows(rows.filter((row) => row !== key))
              : undefined
          }
        />
      ))}
      {!requirement.single && choices.length > 0 && (
        <div>
          <ActionButton
            disabled={rows.length >= 30}
            onClick={() => setRows([...rows, clientUuid()])}
          >
            {t("로트 행 추가")}
          </ActionButton>
        </div>
      )}
    </fieldset>
  );
}

function AllocationRow({
  index,
  requirement,
  choices,
  remove,
}: {
  index: number;
  requirement: Requirement;
  choices: { id: string; label: string }[];
  remove?: () => void;
}) {
  const { t } = useLanguage();
  const initial = requirement.direction === "IN" ? (choices[0]?.id ?? "") : "";
  const [lot, setLot] = useState(initial);
  const allowNew = lot === "new";
  return (
    <div className="lotAllocationRow">
      <input type="hidden" name={prefix + "item"} value={requirement.itemId} />
      <input
        type="hidden"
        name={prefix + "warehouse"}
        value={requirement.warehouseId}
      />
      <input
        type="hidden"
        name={prefix + "direction"}
        value={requirement.direction}
      />
      <SelectField
        label={formatMessage(t("로트 선택 {0}"), [index + 1])}
        name={prefix + "lot"}
        options={choices}
        value={lot}
        onChange={setLot}
      />
      {requirement.single && requirement.quantity ? (
        <input
          type="hidden"
          name={prefix + "quantity"}
          value={requirement.quantity}
        />
      ) : (
        <TextField
          label="배부 수량"
          name={prefix + "quantity"}
          inputMode="decimal"
          pattern={quantityPattern}
          required
          defaultValue={index === 0 ? requirement.quantity : undefined}
        />
      )}
      {allowNew ? (
        <>
          <TextField
            label="로트 번호"
            name={prefix + "code"}
            required
            maxLength={60}
          />
          <TextField
            label="제조일"
            name={prefix + "made"}
            type="date"
            required
          />
          <TextField label="유효기한" name={prefix + "expires"} type="date" />
        </>
      ) : (
        fields
          .slice(-3)
          .map((field) => (
            <input key={field} type="hidden" name={prefix + field} value="" />
          ))
      )}
      {remove && (
        <ActionButton onClick={remove}>{t("로트 행 삭제")}</ActionButton>
      )}
    </div>
  );
}
