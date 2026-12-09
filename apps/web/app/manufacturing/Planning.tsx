"use client";

import { useState, type FormEvent } from "react";
import type { ManufacturingSnapshot } from "@/packages/contracts/manufacturing";
import type {
  PlanDemand,
  PlanningRegister,
} from "@/packages/contracts/manufacturing-planning";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { FetchState, useMutation } from "../purchasing/Workspace";
import { column, SelectField, Table } from "./Fields";

const endpoint = "/api/manufacturing/plans";
const statusNames = {
  DRAFT: "계획 중",
  CONVERTED: "전환 완료",
  CANCELLED: "취소",
};
const demandNames = { SALES: "미납 수주", MANUAL: "수동 수요" };
type Source = PlanningRegister["salesOrders"][number];

function DemandLine({
  id,
  itemLabel,
  data,
  initialBomId,
}: {
  id: string;
  itemLabel?: string;
  data: ManufacturingSnapshot;
  initialBomId?: string;
}) {
  const { t } = useLanguage();
  const [bomId, setBomId] = useState(initialBomId ?? "");
  const [routingId, setRoutingId] = useState("");
  const boms = data.boms.filter((bom) => !itemLabel || bom.productId === id);
  return (
    <div className="manufacturingFields">
      <SelectField
        label={itemLabel ? itemLabel + " / BOM" : "생산 BOM"}
        name={"bom" + id}
        value={bomId}
        onChange={(next) => {
          setBomId(next);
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

function PlanForm({
  data,
  sources,
  onSaved,
}: {
  data: ManufacturingSnapshot;
  sources: Source[];
  onSaved: (id: string) => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [kind, setKind] = useState<string>("MANUAL");
  const [orderId, setOrderId] = useState("");
  const [manual, setManual] = useState([0]);
  const [draft, setDraft] = useState("");
  usePurchaseDraft({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  const order = sources.find((row) => row.id === orderId);
  const warehouses = data.warehouses
    .filter((row) => !row.custodySupplierId)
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
                <DemandLine id={String(id)} data={data} />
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
            const matching = data.boms.filter(
              (bom) => bom.productId === itemId,
            );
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
                initialBomId={
                  matching.length === 1 ? matching[0].id : undefined
                }
              />
            );
          })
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

export function Planning({ data }: { data: ManufacturingSnapshot }) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const unauthorized = usePurchaseExpiry();
  const register = useRemote<PlanningRegister>(
    endpoint + "?orgId=" + data.orgId,
    unauthorized,
  );
  const mutation = useMutation();
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmCancel, setConfirmCancel] = useState(false);
  usePurchaseDraft({ dirty: false, busy: mutation.busy });
  if (!register.data) return <FetchState {...register} />;
  const plan = register.data.plans.find((row) => row.id === selected);
  const items = new Map(
    data.items.map((row) => [
      row.id,
      row.code + " / " + row.name + " / " + row.unit,
    ]),
  );
  const warehouses = new Map(data.warehouses.map((row) => [row.id, row.name]));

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

  const stockColumns = [
    column("onHand", "현재 재고"),
    column("incoming", "미완료 입고 예정"),
    column("committed", "기존 소요"),
  ];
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
                {plan.workOrders.map((row) => row.code).join(", ")}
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
            columns={[
              column("item", "품목"),
              column("demand", "수요 수량"),
              ...stockColumns,
              column("toProduce", "생산 필요 수량"),
            ]}
            rows={plan.calculation.products.map((row) => ({
              ...row,
              id: row.itemId,
              item: items.get(row.itemId),
            }))}
          />
          <Table
            title="자재 소요/부족"
            columns={[
              column("item", "자재"),
              column("required", "소요 수량"),
              ...stockColumns,
              column("shortage", "부족 수량"),
            ]}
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
