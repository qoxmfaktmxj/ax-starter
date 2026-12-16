"use client";

import { useState } from "react";
import type { ManufacturingSnapshot } from "@/packages/contracts/manufacturing";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { demandNames } from "./columns";
import { usePlanForm, type Source } from "./usePlanning";

function DemandLine({
  id,
  itemLabel,
  data,
  bomId,
  onBomChange,
}: {
  id: string;
  itemLabel?: string;
  data: ManufacturingSnapshot;
  bomId: string;
  onBomChange: (id: string) => void;
}) {
  const { t } = useLanguage();
  const [routingId, setRoutingId] = useState("");
  const boms = data.boms.filter((bom) => !itemLabel || bom.productId === id);
  return (
    <div className="manufacturingFields">
      <SelectField
        label={itemLabel ? itemLabel + " / BOM" : "생산 BOM"}
        name={"bom" + id}
        value={bomId}
        onChange={(next) => {
          onBomChange(next);
          setRoutingId("");
        }}
        options={boms.map((bom) => ({
          id: bom.id,
          label:
            bom.code +
            " / " +
            data.items.find((item) => item.id === bom.productId)?.name,
        }))}
      />
      {!itemLabel && (
        <TextField
          label="수요 수량"
          name={"qty" + id}
          inputMode="decimal"
          required
          pattern="[0-9]{1,12}(\.[0-9]{1,6})?"
        />
      )}
      <SelectField
        label="공정 라우팅"
        name={"routing" + id}
        optional="직접 생산"
        value={routingId}
        disabled={!bomId}
        options={data.routings
          .filter((routing) => routing.bomId === bomId)
          .map((routing) => ({ id: routing.id, label: routing.code }))}
        onChange={setRoutingId}
      />
      {boms.length === 0 && <p>{t("수주 품목에 등록된 BOM이 없습니다.")}</p>}
    </div>
  );
}

export function PlanForm({
  data,
  sources,
  onSaved,
}: {
  data: ManufacturingSnapshot;
  sources: Source[];
  onSaved: (id: string) => void;
}) {
  const { t } = useLanguage();
  const {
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
  } = usePlanForm({ data, sources, onSaved });
  if (!warehouses.length || !data.boms.length)
    return (
      <p role="status">{t("생산계획을 등록하려면 창고와 BOM이 필요합니다.")}</p>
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
        <legend>{t("생산계획 등록")}</legend>
        <div className="manufacturingFields">
          <TextField label="계획 코드" name="code" maxLength={40} required />
          <SelectField label="자재 창고" name="sourceId" options={warehouses} />
          <SelectField
            label="완제품 창고"
            name="targetId"
            options={warehouses}
          />
          <SelectField
            label="수요 구분"
            name="kind"
            value={kind}
            options={Object.entries(demandNames).map(([id, label]) => ({
              id,
              label: t(label),
            }))}
            onChange={setKind}
          />
          {kind === "SALES" && (
            <SelectField
              label="미납 수주"
              name="order"
              value={orderId}
              onChange={setOrderId}
              options={sources.map((row) => ({
                id: row.id,
                label: row.number,
              }))}
            />
          )}
        </div>
        {kind === "MANUAL" ? (
          <div className="manufacturingForm">
            {manual.map((id) => (
              <div className="manufacturingForm" key={id}>
                <DemandLine
                  id={String(id)}
                  data={data}
                  bomId={rootBoms[id] ?? ""}
                  onBomChange={(value) =>
                    setRootBoms({ ...rootBoms, [id]: value })
                  }
                />
                {manual.length > 1 && (
                  <div>
                    <ActionButton
                      onClick={() =>
                        setManual(manual.filter((row) => row !== id))
                      }
                    >
                      {t("수요 행 제거")}
                    </ActionButton>
                  </div>
                )}
              </div>
            ))}
            <div>
              <ActionButton
                disabled={manual.length >= 30}
                onClick={() => setManual([...manual, Math.max(...manual) + 1])}
              >
                {t("수요 행 추가")}
              </ActionButton>
            </div>
          </div>
        ) : (
          order?.lines.map(({ itemId, quantity }) => {
            const item = data.items.find((row) => row.id === itemId);
            return (
              <DemandLine
                key={order.id + itemId}
                id={itemId}
                data={data}
                itemLabel={
                  (item?.name ?? itemId) +
                  " / " +
                  quantity +
                  " " +
                  (item?.unit ?? "")
                }
                bomId={salesBom(itemId)}
                onBomChange={(value) =>
                  setRootBoms({ ...rootBoms, [itemId]: value })
                }
              />
            );
          })
        )}
        {subOptions.length > 0 && (
          <section
            className="manufacturingForm"
            aria-label={t("반제품 BOM 선택")}
          >
            <h3>{t("반제품 BOM 선택")}</h3>
            <div className="manufacturingFields">
              {subOptions.map(({ itemId, boms }) => (
                <SelectField
                  key={itemId}
                  label={
                    data.items.find((item) => item.id === itemId)?.name ??
                    itemId
                  }
                  name={"subassembly" + itemId}
                  value={subassemblyBoms[itemId] ?? ""}
                  onChange={(value) =>
                    setSubassemblyBoms({ ...subassemblyBoms, [itemId]: value })
                  }
                  options={boms.map(({ id, code }) => ({ id, label: code }))}
                />
              ))}
            </div>
          </section>
        )}
        {kind === "SALES" && sources.length === 0 && (
          <p>{t("계획 대상 미납 수주가 없습니다.")}</p>
        )}
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton
            primary
            type="submit"
            disabled={kind === "SALES" && !order}
            pending={mutation.busy}
            pendingLabel={t("저장 중")}
          >
            {t("소요 계산 및 저장")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}
