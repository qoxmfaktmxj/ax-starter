"use client";

import type { ManufacturingSnapshot } from "@/packages/contracts/manufacturing";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { useGuardedNavigation } from "../NavigationGuard";
import { FetchState } from "../PageShell";
import { Table } from "@/packages/grid/Table";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import {
  demandNames,
  planMaterialColumns,
  planProductColumns,
  planSubassemblyColumns,
  statusNames,
} from "./columns";
import { PlanForm } from "./PlanForm";
import { usePlans } from "./usePlanning";

export function Planning({ data }: { data: ManufacturingSnapshot }) {
  const { t } = useLanguage();
  const navigate = useGuardedNavigation();
  const {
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
  } = usePlans(data);
  if (!register.data) return <FetchState {...register} />;
  const items = new Map(
    data.items.map((row) => [
      row.id,
      row.code + " / " + row.name + " / " + row.unit,
    ]),
  );
  const warehouses = new Map(data.warehouses.map((row) => [row.id, row.name]));

  return (
    <>
      <section className="inboxPanel">
        <div className="manufacturingFields">
          <SelectField
            label="생산계획 선택"
            optional="선택"
            options={register.data.plans.map((row) => ({
              id: row.id,
              label: row.code + " / " + t(statusNames[row.status]),
            }))}
            value={selected}
            onChange={(id) =>
              navigate(() => {
                setSelected(id);
                setCreating(false);
                setConfirmCancel(false);
                setNotice("");
                mutation.setError("");
              })
            }
          />
          <div>
            <ActionButton
              aria-pressed={creating}
              onClick={() =>
                navigate(() => {
                  setCreating(!creating);
                  setNotice("");
                  setConfirmCancel(false);
                })
              }
            >
              {t("생산계획 등록")}
            </ActionButton>
          </div>
        </div>
        {creating && (
          <PlanForm
            data={data}
            sources={register.data.salesOrders}
            onSaved={(id) => {
              setCreating(false);
              setSelected(id);
              setNotice("저장했습니다.");
              register.reload();
            }}
          />
        )}
        {notice && <p role="status">{t(notice)}</p>}
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
      </section>
      {plan && !creating && (
        <>
          <section className="inboxPanel">
            <h2>
              {plan.code} / {t(statusNames[plan.status])}
            </h2>
            <p>
              {t(demandNames[plan.demand.kind])} /{" "}
              {plan.salesOrderNumber && plan.salesOrderNumber + " / "}
              {warehouses.get(plan.sourceId)} / {warehouses.get(plan.targetId)}
            </p>
            {plan.workOrders.length > 0 && (
              <p>
                {t("생성된 작업지시")} /{" "}
                {plan.workOrders
                  .map((row) => row.code + " / " + warehouses.get(row.targetId))
                  .join(", ")}
              </p>
            )}
            {plan.status === "DRAFT" && (
              <div className="inboxActions">
                <ActionButton
                  disabled={mutation.busy}
                  onClick={() => update("refresh")}
                >
                  {t("소요 다시 계산")}
                </ActionButton>
                <ActionButton
                  primary
                  pending={mutation.busy}
                  onClick={() => update("convert")}
                >
                  {t("작업지시 전환")}
                </ActionButton>
                <ActionButton
                  disabled={mutation.busy}
                  onClick={() => setConfirmCancel(!confirmCancel)}
                >
                  {t("생산계획 취소")}
                </ActionButton>
              </div>
            )}
            {confirmCancel && (
              <div
                className="inboxActions"
                role="group"
                aria-label={t("생산계획 취소 확인")}
              >
                <p>{t("이 계획의 작업지시 전환을 취소할까요?")}</p>
                <ActionButton
                  disabled={mutation.busy}
                  onClick={() => setConfirmCancel(false)}
                >
                  {t("계속 편집")}
                </ActionButton>
                <ActionButton
                  pending={mutation.busy}
                  onClick={() => update("cancel")}
                >
                  {t("취소 확정")}
                </ActionButton>
              </div>
            )}
          </section>
          <Table
            title="완제품 소요"
            columns={planProductColumns}
            rows={plan.calculation.products.map((row) => ({
              ...row,
              id: row.itemId,
              item: items.get(row.itemId),
            }))}
          />
          {Boolean(plan.calculation.subassemblies?.length) && (
            <Table
              title="반제품 소요"
              columns={planSubassemblyColumns}
              rows={(plan.calculation.subassemblies ?? []).map((row) => ({
                ...row,
                id: row.itemId,
                item: items.get(row.itemId),
                bom: data.boms.find((bom) => bom.id === row.bomId)?.code,
              }))}
            />
          )}
          <Table
            title="자재 소요/부족"
            columns={planMaterialColumns}
            rows={plan.calculation.materials.map((row) => ({
              ...row,
              id: row.itemId,
              item: items.get(row.itemId),
            }))}
          />
        </>
      )}
    </>
  );
}
