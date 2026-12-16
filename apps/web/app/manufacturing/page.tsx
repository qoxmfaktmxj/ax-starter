"use client";

import { useState, type FormEvent } from "react";
import Decimal from "decimal.js";
import type {
  ManufacturingCommand,
  ManufacturingSnapshot,
} from "@/packages/contracts/manufacturing";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import {
  useDraftGuard,
  useSessionExpiry,
  useGuardedNavigation,
} from "../NavigationGuard";
import { FetchState, PageShell, useMutation } from "../PageShell";
import { column, Table } from "@/packages/grid/Table";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { Planning } from "./Planning";
import {
  LotFields,
  movementFields,
  type LotOptions,
} from "../lot-trace/LotFields";
import "@/packages/ui/workspace/forms.css";

const endpoint = "/api/manufacturing";
const tabs = ["재고", "생산계획", "생산", "품질", "기준정보"] as const;
type Tab = (typeof tabs)[number];
type Action = ManufacturingCommand["action"];
const labels = {
  item: "품목 등록",
  warehouse: "창고 등록",
  movement: "재고 입출고/이동",
  purchaseReceipt: "구매 입고 반영",
  bom: "BOM 등록",
  workOrder: "작업지시 등록",
  production: "생산실적 등록",
  qualityStandard: "품질 기준 등록",
  inspection: "품질 검사 등록",
  workCenter: "작업장 등록",
  routing: "공정 라우팅 등록",
  jobCard: "작업카드 처리",
} satisfies Record<Action, string>;
const movementNames = {
  RECEIPT: "입고",
  ISSUE: "출고",
  TRANSFER: "이동",
  PURCHASE_RECEIPT: "구매 입고",
  SALES_ISSUE: "판매 출고",
  SALES_RETURN: "판매 반품",
  PURCHASE_RETURN: "구매 반품",
  SUBCONTRACT_SEND: "외주 자재 지급",
  SUBCONTRACT_RECEIPT: "외주 완성품 입고",
  PRODUCTION: "생산 실적",
  QUARANTINE: "부적합 격리",
  QUARANTINE_RELEASE: "격리 해제",
  REWORK: "재작업",
  SCRAP: "폐기",
};
type RegisterTab = Exclude<Tab, "생산계획">;
const actionsByTab: Record<RegisterTab, Action[]> = {
  재고: ["movement", "purchaseReceipt"],
  생산: ["bom", "routing", "workOrder", "jobCard", "production"],
  품질: ["qualityStandard", "inspection"],
  기준정보: ["item", "warehouse", "workCenter"],
};
const amount = (value: string) => value.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");

function Register({
  action,
  data,
  onSaved,
}: {
  action: Action;
  data: ManufacturingSnapshot;
  onSaved: () => void;
}) {
  const { t } = useLanguage();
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
  const openOrders = data.orders.filter(
    (order) =>
      order.completed !== order.quantity &&
      !data.jobCards.some(
        (card) => card.orderId === order.id && !card.completedAt,
      ),
  );
  const readyCards = data.jobCards.filter(
    (card) =>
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
                <label className="workField">
                  <input type="checkbox" name="quarantine" />
                  {t("부적합 격리 창고")}
                </label>
              )}
            </>
          )}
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
                <label className="workField">
                  <input type="checkbox" name="receiptZeroCost" required />
                  {t("0원 취득 근거 확인")}
                </label>
              )}
            </>
          )}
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
          {action === "qualityStandard" && (
            <>
              {codeField}
              <SelectField label="검사 품목" name="itemId" options={items} />
            </>
          )}
          {action === "inspection" && (
            <>
              <SelectField
                label="생산 실적"
                name="entryId"
                value={entryId}
                onChange={(id) => {
                  setEntryId(id);
                  setStandardId("");
                }}
                options={pendingInspection.map((row) => ({
                  id: row.id,
                  label:
                    (data.orders.find((order) => order.id === row.orderId)
                      ?.code ?? "") +
                    " / " +
                    items.find((item) => item.id === row.itemId)?.label +
                    " / " +
                    amount(row.quantity) +
                    " / " +
                    row.id.slice(0, 8),
                }))}
              />
              <SelectField
                label="품질 기준"
                name="standardId"
                value={standardId}
                onChange={setStandardId}
                disabled={!entry}
                options={data.standards
                  .filter((row) => row.itemId === entry?.itemId)
                  .map((row) => ({ id: row.id, label: row.code }))}
              />
            </>
          )}
        </div>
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
        {action === "purchaseReceipt" && (
          <p>
            {t("구매 품목 코드와 단위가 일치하는 재고 품목을 먼저 등록하세요.")}
          </p>
        )}
        {action === "qualityStandard" && (
          <div className="manufacturingForm">
            <h3>{t("검사 항목")}</h3>
            {checks.map(({ key, kind }) => (
              <div key={key} className="manufacturingFields">
                <TextField
                  label="항목 코드"
                  name={"checkCode" + key}
                  maxLength={40}
                  required
                />
                <TextField
                  label="항목 명칭"
                  name={"checkName" + key}
                  maxLength={120}
                  required
                />
                <SelectField
                  label="검사 방식"
                  name={"kind" + key}
                  value={kind}
                  onChange={(next) =>
                    setChecks(
                      checks.map((row) =>
                        row.key === key ? { ...row, kind: next } : row,
                      ),
                    )
                  }
                  options={[
                    { id: "VISUAL", label: t("육안 검사") },
                    { id: "MEASURED", label: t("수치 검사") },
                  ]}
                />
                {kind === "MEASURED" && (
                  <>
                    <TextField
                      label="하한"
                      name={"min" + key}
                      inputMode="decimal"
                      required
                      pattern="-?[0-9]{1,12}(\.[0-9]{1,6})?"
                    />
                    <TextField
                      label="상한"
                      name={"max" + key}
                      inputMode="decimal"
                      required
                      pattern="-?[0-9]{1,12}(\.[0-9]{1,6})?"
                    />
                  </>
                )}
                {checks.length > 1 && (
                  <ActionButton
                    onClick={() =>
                      setChecks(checks.filter((row) => row.key !== key))
                    }
                  >
                    {t("제거")}
                  </ActionButton>
                )}
              </div>
            ))}
            <div>
              <ActionButton
                disabled={checks.length >= 30}
                onClick={() =>
                  setChecks([
                    ...checks,
                    {
                      key: Math.max(...checks.map((row) => row.key)) + 1,
                      kind: "VISUAL",
                    },
                  ])
                }
              >
                {t("검사 항목 추가")}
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
        {action === "inspection" &&
          standard?.checks.map((check) => (
            <div className="manufacturingFields" key={standard.id + check.code}>
              {check.kind === "MEASURED" ? (
                <TextField
                  label={check.name}
                  hint={t("허용 범위") + " " + check.min + " ~ " + check.max}
                  name={"value" + check.code}
                  inputMode="decimal"
                  required
                  pattern="-?[0-9]{1,12}(\.[0-9]{1,6})?"
                />
              ) : (
                <SelectField
                  label={check.name}
                  name={"value" + check.code}
                  options={[
                    { id: "PASS", label: t("합격") },
                    { id: "FAIL", label: t("부적합") },
                  ]}
                />
              )}
              <TextField
                label={check.name + " / " + t("부적합 내용")}
                name={"note" + check.code}
                maxLength={500}
              />
            </div>
          ))}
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

function RegisterArea({
  data,
  tab,
  page,
  setPage,
}: {
  data: ManufacturingSnapshot;
  tab: RegisterTab;
  page: number;
  setPage: (page: number) => void;
}) {
  const { t, dateFormat } = useLanguage();
  const items = new Map(
    data.items.map((row) => [row.id, row.code + " / " + row.name]),
  );
  const warehouses = new Map(
    data.warehouses.map((row) => [row.id, row.code + " / " + row.name]),
  );
  if (tab === "품질")
    return (
      <>
        <Table
          title="품질 기준"
          columns={[
            column("code", "코드"),
            column("item", "품목"),
            column("checksLabel", "검사 항목"),
          ]}
          rows={data.standards.map((row) => ({
            ...row,
            item: items.get(row.itemId),
            checksLabel: row.checks
              .map(
                (check) =>
                  check.name +
                  " / " +
                  (check.kind === "VISUAL"
                    ? t("육안 검사")
                    : check.min + " ~ " + check.max),
              )
              .join(", "),
          }))}
        />
        <Table
          title="검사 장부"
          columns={[
            column("order", "작업지시"),
            column("entry", "생산 실적"),
            column("standard", "품질 기준"),
            column("outcome", "판정"),
            column("timestamp", "검사 시각"),
          ]}
          rows={data.inspections.map((row) => ({
            ...row,
            entry: row.entryId.slice(0, 8),
            order: data.orders.find(
              (order) =>
                order.id ===
                data.productionRecords.find(
                  (record) => record.id === row.entryId,
                )?.orderId,
            )?.code,
            standard: data.standards.find(
              (standard) => standard.id === row.standardId,
            )?.code,
            outcome: t(row.passed ? "합격" : "부적합"),
            timestamp: dateFormat.format(new Date(row.createdAt)),
          }))}
        />
        {data.inspections.length > 0 && (
          <section className="inboxPanel" aria-label={t("검사 항목별 결과")}>
            <h2>{t("검사 항목별 결과")}</h2>
            {data.inspections.map((row) => {
              const standard = data.standards.find(
                (entry) => entry.id === row.standardId,
              );
              return (
                <details key={row.id}>
                  <summary>
                    {row.entryId.slice(0, 8) +
                      " / " +
                      standard?.code +
                      " / " +
                      t(row.passed ? "합격" : "부적합")}
                  </summary>
                  <ul>
                    {row.findings.map((finding) => (
                      <li key={finding.code}>
                        {(standard?.checks.find(
                          (check) => check.code === finding.code,
                        )?.name ?? finding.code) +
                          " / " +
                          t(
                            finding.value === "PASS"
                              ? "합격"
                              : finding.value === "FAIL"
                                ? "부적합"
                                : finding.value,
                          ) +
                          " / " +
                          t(finding.passed ? "합격" : "부적합") +
                          (finding.note ? " / " + finding.note : "")}
                      </li>
                    ))}
                  </ul>
                </details>
              );
            })}
          </section>
        )}
      </>
    );
  if (tab === "기준정보")
    return (
      <>
        <Table
          title="품목"
          columns={[
            column("code", "코드"),
            column("name", "명칭"),
            column("unit", "단위"),
          ]}
          rows={data.items}
        />
        <Table
          title="창고"
          columns={[
            column("code", "코드"),
            column("name", "명칭"),
            column("purpose", "용도"),
          ]}
          rows={data.warehouses.map((row) => ({
            ...row,
            purpose: t(row.quarantine ? "부적합 격리" : "가용 재고"),
          }))}
        />
        <Table
          title="작업장"
          columns={[column("code", "코드"), column("name", "명칭")]}
          rows={data.workCenters}
        />
      </>
    );
  if (tab === "생산")
    return (
      <>
        <Table
          title="작업지시"
          columns={[
            column("code", "코드"),
            column("bom", "BOM"),
            column("quantity", "지시 수량"),
            column("completed", "완료 수량"),
            column("status", "상태"),
          ]}
          rows={data.orders.map((row) => ({
            ...row,
            bom: data.boms.find((bom) => bom.id === row.bomId)?.code,
            quantity: amount(row.quantity),
            completed: amount(row.completed),
            status: t(
              row.completed === row.quantity
                ? "완료"
                : Number(row.completed) > 0
                  ? "생산 중"
                  : "대기",
            ),
          }))}
        />
        <Table
          title="BOM"
          columns={[
            column("code", "코드"),
            column("product", "완제품"),
            column("detail", "자재 / 소요 수량"),
          ]}
          rows={data.boms.map((row) => ({
            ...row,
            product: items.get(row.productId),
            detail: row.materials
              .map(
                (line) =>
                  items.get(line.itemId) + " / " + amount(line.quantity),
              )
              .join(", "),
          }))}
        />
        <Table
          title="공정 라우팅"
          columns={[
            column("code", "코드"),
            column("bom", "BOM"),
            column("operationsLabel", "공정 순서"),
          ]}
          rows={data.routings.map((row) => ({
            ...row,
            bom: data.boms.find((bom) => bom.id === row.bomId)?.code,
            operationsLabel: row.operations.map((op) => op.name).join(" / "),
          }))}
        />
        <Table
          title="작업카드"
          columns={[
            column("order", "작업지시"),
            column("ordinal", "순서"),
            column("name", "공정"),
            column("center", "작업장"),
            column("status", "상태"),
            column("start", "시작"),
            column("end", "완료"),
          ]}
          rows={data.jobCards.map((row) => ({
            ...row,
            order: data.orders.find((order) => order.id === row.orderId)?.code,
            center: data.workCenters.find(
              (center) => center.id === row.workCenterId,
            )?.name,
            status: t(
              row.completedAt ? "완료" : row.startedAt ? "진행 중" : "대기",
            ),
            start: row.startedAt && dateFormat.format(new Date(row.startedAt)),
            end:
              row.completedAt && dateFormat.format(new Date(row.completedAt)),
          }))}
        />
      </>
    );
  return (
    <>
      <Table
        title="창고별 재고"
        columns={[
          column("item", "품목"),
          column("warehouse", "창고"),
          column("quantity", "재고 수량"),
        ]}
        rows={data.balances.map((row) => ({
          id: row.itemId + row.warehouseId,
          item: items.get(row.itemId),
          warehouse: warehouses.get(row.warehouseId),
          quantity: amount(row.quantity),
        }))}
      />
      <Table
        title="재고 장부"
        columns={[
          column("timestamp", "처리 시각"),
          column("type", "구분"),
          column("item", "품목"),
          column("warehouse", "창고"),
          column("quantity", "증감 수량"),
          column("entry", "재고 전표"),
          column("order", "작업지시"),
          column("sourceReference", "원천 문서"),
        ]}
        rows={data.movements.map((row) => ({
          ...row,
          item: items.get(row.itemId),
          warehouse: warehouses.get(row.warehouseId),
          quantity: amount(row.quantity),
          entry: row.entryId.slice(0, 8),
          sourceReference: (
            row.purchaseReceiptId ?? row.salesDeliveryId
          )?.slice(0, 8),
          type: t(movementNames[row.kind]),
          order: data.orders.find((order) => order.id === row.orderId)?.code,
          timestamp: dateFormat.format(new Date(row.createdAt)),
        }))}
      >
        {(page > 1 || data.hasNext) && (
          <div className="inboxActions manufacturingPages">
            <ActionButton
              disabled={page === 1}
              onClick={() => setPage(page - 1)}
            >
              {t("이전")}
            </ActionButton>
            <span>{page}</span>
            <ActionButton
              disabled={!data.hasNext}
              onClick={() => setPage(page + 1)}
            >
              {t("다음")}
            </ActionButton>
          </div>
        )}
      </Table>
    </>
  );
}

function Workbench() {
  const { t } = useLanguage();
  const unauthorized = useSessionExpiry();
  const navigate = useGuardedNavigation();
  const [orgId, setOrgId] = useState("");
  const [page, setPage] = useState(1);
  const [tab, setTab] = useState<Tab>("재고");
  const [action, setAction] = useState<Action | null>(null);
  const [notice, setNotice] = useState("");
  const query = new URLSearchParams({ page: String(page) });
  if (orgId) query.set("orgId", orgId);
  const remote = useRemote<ManufacturingSnapshot>(
    endpoint + "?" + query,
    unauthorized,
  );
  const data = remote.data;

  if (!data) return <FetchState {...remote} />;
  return (
    <>
      <section className="inboxPanel manufacturingToolbar">
        <div className="manufacturingFields">
          <SelectField
            label="조직"
            options={data.organizations.map((org) => ({
              id: org.id,
              label: org.name,
            }))}
            value={data.orgId ?? ""}
            disabled={data.organizations.length === 0}
            onChange={(id) =>
              navigate(() => {
                setOrgId(id);
                setPage(1);
                setAction(null);
                setNotice("");
              })
            }
          />
          <ActionButton
            onClick={() =>
              navigate(() => {
                setAction(null);
                remote.reload();
              })
            }
          >
            {t("새로고침")}
          </ActionButton>
        </div>
        <nav className="inboxActions" aria-label={t("제조 업무")}>
          {tabs.map((label) => (
            <ActionButton
              key={label}
              aria-pressed={tab === label}
              primary={tab === label}
              onClick={() => {
                if (label !== tab)
                  navigate(() => {
                    if (tab === "생산계획") remote.reload();
                    setTab(label);
                    setAction(null);
                    setNotice("");
                  });
              }}
            >
              {t(label)}
            </ActionButton>
          ))}
        </nav>
      </section>
      {data.orgId &&
        (tab === "생산계획" ? (
          <Planning key={data.orgId} data={data} />
        ) : (
          <>
            <section className="inboxPanel">
              {tab === "재고" && (
                <p>
                  {t(
                    data.valuationActive
                      ? "재고 평가 적용 중"
                      : "재고 평가 개시 전 / 수량만 기록",
                  )}
                </p>
              )}
              <div className="inboxActions">
                {actionsByTab[tab].map((key) => (
                  <ActionButton
                    key={key}
                    aria-pressed={action === key}
                    onClick={() =>
                      navigate(() => {
                        setAction(action === key ? null : key);
                        setNotice("");
                      })
                    }
                  >
                    {t(labels[key])}
                  </ActionButton>
                ))}
              </div>
              {notice && <p role="status">{t(notice)}</p>}
              {action && (
                <Register
                  key={action}
                  action={action}
                  data={data}
                  onSaved={() => {
                    setNotice("저장했습니다.");
                    setAction(null);
                    remote.reload();
                  }}
                />
              )}
            </section>
            <RegisterArea
              data={data}
              tab={tab}
              page={page}
              setPage={(next) =>
                navigate(() => {
                  setAction(null);
                  setPage(next);
                })
              }
            />
          </>
        ))}
    </>
  );
}

export default function Page() {
  return (
    <PageShell
      currentHref="/manufacturing"
      title="재고/생산 관리"
      permission="manufacturing.manage"
    >
      <Workbench />
    </PageShell>
  );
}
