"use client";

import type { ReactNode } from "react";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import type { RegisterForm } from "./useRegister";

/** 생산 탭 등록 입력: BOM, 작업지시, 공정 라우팅, 작업카드, 생산실적. */
export function ProductionFields({
  form,
  codeField,
  source,
  target,
  quantityField,
}: {
  form: RegisterForm;
  codeField: ReactNode;
  source: ReactNode;
  target: ReactNode;
  quantityField: ReactNode;
}) {
  const { t } = useLanguage();
  const {
    action,
    data,
    items,
    boms,
    orders,
    readyCards,
    selectedBom,
    setSelectedBom,
    routingId,
    setRoutingId,
    cardId,
    setCardId,
    selectedOrder,
    setSelectedOrder,
  } = form;
  return (
    <>
      {action === "bom" && (
        <>
          {codeField}
          <SelectField label="완제품" name="productId" options={items} />
        </>
      )}
      {action === "workOrder" && (
        <>
          {codeField}
          <SelectField
            label="BOM"
            name="bomId"
            options={boms}
            value={selectedBom}
            onChange={(id) => {
              setSelectedBom(id);
              setRoutingId("");
            }}
          />
          <SelectField
            label="공정 라우팅"
            optional="직접 생산"
            value={routingId}
            onChange={setRoutingId}
            disabled={!selectedBom}
            options={data.routings
              .filter((row) => row.bomId === selectedBom)
              .map((row) => ({ id: row.id, label: row.code }))}
          />
          {source}
          {target}
          {quantityField}
        </>
      )}
      {action === "routing" && (
        <>
          {codeField}
          <SelectField label="BOM" name="bomId" options={boms} />
        </>
      )}
      {action === "jobCard" && (
        <SelectField
          label="작업카드"
          name="cardId"
          value={cardId}
          onChange={setCardId}
          options={readyCards.map((row) => ({
            id: row.id,
            label:
              data.orders.find((order) => order.id === row.orderId)?.code +
              " / " +
              row.ordinal +
              " / " +
              row.name +
              " / " +
              t(row.startedAt ? "진행 중" : "대기"),
          }))}
        />
      )}
      {action === "production" && (
        <>
          <SelectField
            label="작업지시"
            name="orderId"
            value={selectedOrder}
            onChange={setSelectedOrder}
            options={orders}
          />
          {quantityField}
        </>
      )}
    </>
  );
}

/** BOM의 자재 행과 공정 라우팅의 공정 행. */
export function ProductionLines({ form }: { form: RegisterForm }) {
  const { t } = useLanguage();
  const {
    action,
    items,
    workCenters,
    materials,
    setMaterials,
    operations,
    setOperations,
  } = form;
  return (
    <>
      {action === "bom" && (
        <div className="manufacturingForm">
          <h3>{t("완제품 1단위당 자재")}</h3>
          {materials.map((key) => (
            <div className="manufacturingFields" key={key}>
              <SelectField
                label="자재"
                name={"material" + key}
                options={items}
              />
              <TextField
                label="소요 수량"
                name={"quantity" + key}
                inputMode="decimal"
                required
                pattern="[0-9]{1,12}(\.[0-9]{1,6})?"
              />
              {materials.length > 1 && (
                <ActionButton
                  onClick={() =>
                    setMaterials(materials.filter((row) => row !== key))
                  }
                >
                  {t("제거")}
                </ActionButton>
              )}
            </div>
          ))}
          <div>
            <ActionButton
              disabled={materials.length >= 50}
              onClick={() =>
                setMaterials([...materials, Math.max(...materials) + 1])
              }
            >
              {t("자재 추가")}
            </ActionButton>
          </div>
        </div>
      )}
      {action === "routing" && (
        <div className="manufacturingForm">
          {operations.map((key, index) => (
            <div className="manufacturingFields" key={key}>
              <TextField
                label={t("공정명") + " " + (index + 1)}
                name={"operation" + key}
                maxLength={120}
                required
              />
              <SelectField
                label={t("작업장") + " " + (index + 1)}
                name={"workCenter" + key}
                options={workCenters}
              />
              {operations.length > 1 && (
                <ActionButton
                  onClick={() =>
                    setOperations(operations.filter((row) => row !== key))
                  }
                >
                  {t("제거")}
                </ActionButton>
              )}
            </div>
          ))}
          <div>
            <ActionButton
              disabled={operations.length >= 30}
              onClick={() =>
                setOperations([...operations, Math.max(...operations) + 1])
              }
            >
              {t("공정 추가")}
            </ActionButton>
          </div>
        </div>
      )}
    </>
  );
}
