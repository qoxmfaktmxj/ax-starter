"use client";

import type { ManufacturingSnapshot } from "@/packages/contracts/manufacturing";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { CheckboxField } from "@/packages/ui/workspace/CheckboxField";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { LotFields, movementFields } from "../lot-trace/LotFields";
import { FetchState } from "../PageShell";
import { labels, type Action } from "./actions";
import { InventoryFields } from "./InventoryFields";
import { ProductionFields, ProductionLines } from "./ProductionFields";
import { QualityFields, QualityLines } from "./QualityFields";
import { useRegister } from "./useRegister";

/** 등록 명령 하나의 폼. 탭별 입력은 각 Fields 파일에 있고 기준정보 입력은 여기 둔다. */
export function Register({
  action,
  data,
  onSaved,
}: {
  action: Action;
  data: ManufacturingSnapshot;
  onSaved: () => void;
}) {
  const { t } = useLanguage();
  const form = useRegister({ action, data, onSaved, movementFields });
  const {
    mutation,
    submit,
    setDraft,
    prerequisites,
    lotRelevant,
    lotOptions,
    requirements,
    warehouses,
    selectedCard,
    standard,
    sourceId,
    setSourceId,
    targetId,
    setTargetId,
    movementQuantity,
    setMovementQuantity,
  } = form;
  const codeField = (
    <TextField label="코드" name="code" maxLength={40} required />
  );
  const quantityField = (
    <TextField
      label="수량"
      name="quantity"
      inputMode="decimal"
      required
      pattern="[0-9]{1,12}(\.[0-9]{1,6})?"
      value={movementQuantity}
      onChange={(event) => setMovementQuantity(event.target.value)}
    />
  );
  const source = (
    <SelectField
      label="출발 창고"
      name="sourceId"
      options={warehouses}
      value={sourceId}
      onChange={setSourceId}
    />
  );
  const target = (
    <SelectField
      label="도착 창고"
      name="targetId"
      options={warehouses}
      value={targetId}
      onChange={setTargetId}
    />
  );

  if (!prerequisites[action])
    return (
      <p role="status">
        {t("등록에 필요한 기준정보 또는 처리할 내역이 없습니다.")}
      </p>
    );

  return (
    <form
      className="manufacturingForm"
      onSubmit={submit}
      onInput={(event) =>
        setDraft(
          JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))),
        )
      }
    >
      <fieldset disabled={mutation.busy}>
        <legend>{t(labels[action])}</legend>
        <div className="manufacturingFields">
          {(action === "item" ||
            action === "warehouse" ||
            action === "workCenter") && (
            <>
              {codeField}
              <TextField label="명칭" name="name" maxLength={120} required />
              {action === "item" && (
                <TextField label="단위" name="unit" maxLength={20} required />
              )}
              {action === "warehouse" && (
                <CheckboxField label="부적합 격리 창고" name="quarantine" />
              )}
            </>
          )}
          <InventoryFields
            form={form}
            source={source}
            target={target}
            quantityField={quantityField}
          />
          <ProductionFields
            form={form}
            codeField={codeField}
            source={source}
            target={target}
            quantityField={quantityField}
          />
          <QualityFields form={form} codeField={codeField} />
        </div>
        <ProductionLines form={form} />
        {action === "purchaseReceipt" && (
          <p>
            {t("구매 품목 코드와 단위가 일치하는 재고 품목을 먼저 등록하세요.")}
          </p>
        )}
        <QualityLines form={form} />
        {lotRelevant &&
          (lotOptions.data ? (
            <LotFields
              options={lotOptions.data}
              requirements={requirements.filter(({ warehouseId }) =>
                Boolean(warehouseId),
              )}
            />
          ) : (
            <FetchState {...lotOptions} />
          ))}
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton
            type="submit"
            primary
            pending={mutation.busy}
            disabled={
              (lotRelevant && !lotOptions.data) ||
              (action === "inspection" && !standard) ||
              (action === "jobCard" && !selectedCard)
            }
            pendingLabel={t("저장 중")}
          >
            {t(
              action === "jobCard" && selectedCard
                ? selectedCard.startedAt
                  ? "작업 완료"
                  : "작업 시작"
                : labels[action],
            )}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}
