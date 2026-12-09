"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import Decimal from "decimal.js";
import type {
  SubcontractOrder,
  SubcontractWorkspace,
} from "@/packages/contracts/subcontract";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import {
  LotFields,
  movementFields,
  type LotOptions,
} from "../lot-trace/LotFields";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import {
  FetchState,
  PurchaseShell,
  useMutation,
} from "../purchasing/Workspace";

const url = "/api/subcontract";
const labels = {
  order: "외주 발주 등록",
  send: "외주 자재 지급",
  receive: "외주 완성품 입고",
};
const statuses = {
  OPEN: "자재 지급 대기",
  IN_PROGRESS: "외주 진행",
  COMPLETE: "입고 완료",
};
type Action = keyof typeof labels;
const columns: GridColumn[] = [
  {
    field: "number",
    label: "발주 번호",
    kind: "text",
    display: "identifier",
    editable: false,
  },
  { field: "supplier", label: "공급사", kind: "text", editable: false },
  { field: "item", label: "완성품", kind: "text", editable: false },
  { field: "state", label: "상태", kind: "text", editable: false },
  { field: "received", label: "입고 수량", kind: "decimal", editable: false },
  {
    field: "outstanding",
    label: "입고 잔량",
    kind: "decimal",
    editable: false,
  },
];

function Choice({
  label,
  name,
  options,
}: {
  label: string;
  name: string;
  options: Array<{ id: string; label: string }>;
}) {
  const { t } = useLanguage();
  return (
    <label>
      {t(label)}
      <select name={name} required defaultValue="">
        <option value="" disabled>
          {t("선택")}
        </option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Editor({
  action,
  data,
  order,
  close,
  saved,
}: {
  action: Action;
  data: SubcontractWorkspace;
  order?: SubcontractOrder;
  close: () => void;
  saved: (number: string) => void;
}) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const mutation = useMutation();
  const [recovery, setRecovery] = useState("");
  const [quantity, setQuantity] = useState("");
  const unauthorized = usePurchaseExpiry();
  const lotOptions = useRemote<LotOptions>(
    order && action !== "order" && data.orgId
      ? "/api/manufacturing/lots/options?" +
          new URLSearchParams({
            purpose:
              action === "send" ? "subcontractSend" : "subcontractReceive",
            orgId: data.orgId,
            orderId: order.id,
          })
      : null,
    unauthorized,
  );
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  usePurchaseDraft({ dirty: Boolean(recovery), busy: mutation.busy, recovery });
  const warehouses = data.warehouses.map((row) => ({
    id: row.id,
    label: row.code + " / " + row.name,
  }));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (action !== "order" && !lotOptions.data) return;
    const { values, lotAllocations } = movementFields(event.currentTarget);
    void mutation.run(async () => {
      const result = await mutation.send<{ number: string }>(url, {
        ...values,
        action,
        orgId: data.orgId,
        orderId: order?.id,
        rowVersion: order?.rowVersion,
        lotAllocations,
      });
      saved(result.number);
    });
  }
  return (
    <section className="inboxPanel" aria-label={t(labels[action])}>
      <h2 ref={heading} tabIndex={-1}>
        {t(labels[action])}
      </h2>
      {order && (
        <p>
          {order.number} / {order.product.label} / {t("처리 가능 수량")}{" "}
          {action === "send" ? order.unsent : order.receivable}{" "}
          {order.product.unit}
        </p>
      )}
      {action === "send" && (
        <p>
          {t("완성품 수량을 기준으로 BOM의 자재를 수탁 창고로 이동합니다.")}
        </p>
      )}
      {action === "receive" && (
        <p>{t("수탁 창고의 자재를 사용하고 완성품을 입고합니다.")}</p>
      )}
      {mutation.error && (
        <p className="inboxError" role="alert">
          {t(mutation.error)}
        </p>
      )}
      <form
        onSubmit={submit}
        onChange={(event) =>
          setRecovery(
            Array.from(new FormData(event.currentTarget).values())
              .filter(Boolean)
              .join(" / "),
          )
        }
      >
        <fieldset disabled={mutation.busy}>
          {action === "order" && (
            <>
              <Choice
                label="공급사"
                name="supplierId"
                options={data.suppliers.map((row) => ({
                  id: row.id,
                  label: row.code + " / " + row.name,
                }))}
              />
              <Choice
                label="BOM"
                name="bomId"
                options={data.boms.map((row) => ({
                  id: row.id,
                  label: row.code + " / " + row.product,
                }))}
              />
              <Choice
                label="자재 출발 창고"
                name="sourceId"
                options={warehouses}
              />
              <Choice
                label="완성품 입고 창고"
                name="targetId"
                options={warehouses}
              />
            </>
          )}
          <TextField
            label="완성품 수량"
            name="quantity"
            inputMode="decimal"
            pattern="[0-9]{1,12}(\.[0-9]{1,6})?"
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            required
          />
          {action !== "order" &&
            order &&
            (lotOptions.data ? (
              <LotFields
                options={lotOptions.data}
                requirements={[
                  ...order.materials.map((row) => ({
                    itemId: row.itemId,
                    warehouseId:
                      action === "send" ? order.sourceId : order.custodyId,
                    label: row.label,
                    direction: "OUT" as const,
                    quantity: /^\d+(\.\d+)?$/.test(quantity)
                      ? new Decimal(row.perUnit).mul(quantity).toFixed()
                      : undefined,
                  })),
                  ...(action === "receive"
                    ? [
                        {
                          itemId: order.product.itemId,
                          warehouseId: order.targetId,
                          label: order.product.label,
                          direction: "IN" as const,
                          quantity,
                          single: true,
                        },
                      ]
                    : []),
                ]}
              />
            ) : (
              <FetchState {...lotOptions} />
            ))}
          <div className="inboxActions">
            <ActionButton onClick={() => navigate(close)}>
              {t("닫기")}
            </ActionButton>
            <ActionButton
              type="submit"
              primary
              pending={mutation.busy}
              pendingLabel={t("처리 중")}
              disabled={action !== "order" && !lotOptions.data}
            >
              {t(labels[action])}
            </ActionButton>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

function Details({
  order,
  open,
}: {
  order: SubcontractOrder;
  open: (action: Action) => void;
}) {
  const { t, dateFormat } = useLanguage();
  return (
    <section className="inboxPanel" aria-label={order.number}>
      <h2>
        {order.number} / {order.product.label}
      </h2>
      <p>
        {order.supplier} / BOM {order.bom} / {t(statuses[order.status])}
      </p>
      <p>
        {t("자재 출발 창고")} {order.source} / {t("수탁 창고")} {order.custody}{" "}
        / {t("완성품 입고 창고")} {order.target}
      </p>
      <p>
        {t("발주 수량")} {order.quantity} {order.product.unit},{" "}
        {t("미지급 수량")} {order.unsent}, {t("입고 잔량")} {order.outstanding}
      </p>
      <h3>{t("발주별 수탁 자재 잔량")}</h3>
      <ul>
        {order.materials.map((material) => (
          <li key={material.itemId}>
            {material.label} / {material.custody} {material.unit}
          </li>
        ))}
      </ul>
      {(order.unsent !== "0" || order.receivable !== "0") && (
        <div className="inboxActions">
          {order.unsent !== "0" && (
            <ActionButton onClick={() => open("send")}>
              {t(labels.send)}
            </ActionButton>
          )}
          {order.receivable !== "0" && (
            <ActionButton primary onClick={() => open("receive")}>
              {t(labels.receive)}
            </ActionButton>
          )}
        </div>
      )}
      {order.movements.length > 0 && (
        <>
          <h3>{t("최근 외주 처리 이력")}</h3>
          <ul>
            {order.movements.map((row) => (
              <li key={row.id}>
                {dateFormat.format(new Date(row.date))} / {t(labels[row.kind])}{" "}
                / {row.quantity} {order.product.unit} / {t("재고 원장")}{" "}
                {row.entryId.slice(0, 8)}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function OrderList({
  data,
  select,
}: {
  data: SubcontractWorkspace;
  select: (id: string) => void;
}) {
  const { t } = useLanguage();
  const load = useCallback(
    async (start: number, end: number) => ({
      rows: data.orders.slice(start, end).map((order) => ({
        ...order,
        item: order.product.label,
        state: t(statuses[order.status]),
      })),
      total: data.orders.length,
    }),
    [data.orders, t],
  );
  return (
    <GridPanel title="외주 발주">
      <div className="workspaceGridArea">
        <DataGrid
          mode="browse"
          columns={columns}
          loadRows={load}
          pageSize={30}
          label={t("외주 발주")}
          singleSelection
          selectOnRowClick
          onSelectedIdsChange={(ids) => select(ids[0] ?? "")}
        />
      </div>
    </GridPanel>
  );
}

function Desk() {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const [orgId, setOrgId] = useState("");
  const [page, setPage] = useState(1);
  const [selected, select] = useState("");
  const [editor, open] = useState<Action | null>(null);
  const [message, setMessage] = useState("");
  const remote = useRemote<SubcontractWorkspace>(
    `${url}?page=${page}${orgId ? "&orgId=" + orgId : ""}`,
    unauthorized,
  );
  const data = remote.data;
  if (!data) return <FetchState {...remote} />;
  if (!data.orgId)
    return <p role="status">{t("외주를 처리할 조직이 없습니다.")}</p>;
  const order = data.orders.find((row) => row.id === selected);
  const canOrder =
    data.suppliers.length > 0 &&
    data.warehouses.length > 0 &&
    data.boms.length > 0;
  function pageTo(value: number) {
    select("");
    setPage(value);
  }
  return (
    <>
      {message && (
        <p role="status">
          {message} / {t("저장했습니다.")}
        </p>
      )}
      {editor ? (
        <Editor
          action={editor}
          data={data}
          order={editor === "order" ? undefined : order}
          close={() => {
            open(null);
            select("");
          }}
          saved={(number) => {
            setMessage(number);
            open(null);
            if (editor === "order") pageTo(1);
            remote.reload();
          }}
        />
      ) : (
        <>
          <div className="inboxActions">
            <label>
              {t("조직")}
              <select
                value={data.orgId}
                onChange={(event) => {
                  setOrgId(event.target.value);
                  pageTo(1);
                  setMessage("");
                }}
              >
                {data.organizations.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </select>
            </label>
            <ActionButton
              primary
              disabled={!canOrder}
              onClick={() => open("order")}
            >
              {t(labels.order)}
            </ActionButton>
          </div>
          {!canOrder && (
            <p>
              {t(
                "외주 발주에 사용할 공급사, 내부 창고, BOM을 먼저 등록하세요.",
              )}
            </p>
          )}
          {data.orders.length > 0 ? (
            <OrderList data={data} select={select} />
          ) : (
            <p role="status">{t("등록된 외주 발주가 없습니다.")}</p>
          )}
          {(page > 1 || data.hasNext) && (
            <nav className="inboxActions" aria-label={t("발주 페이지")}>
              <ActionButton
                disabled={page <= 1}
                onClick={() => pageTo(page - 1)}
              >
                {t("이전")}
              </ActionButton>
              <span>{page}</span>
              <ActionButton
                disabled={!data.hasNext}
                onClick={() => pageTo(page + 1)}
              >
                {t("다음")}
              </ActionButton>
            </nav>
          )}
          {order && <Details order={order} open={open} />}
        </>
      )}
    </>
  );
}

export default function SubcontractPage() {
  return (
    <PurchaseShell
      title="외주가공"
      currentHref="/subcontract"
      permission="subcontract.manage"
    >
      <Desk />
    </PurchaseShell>
  );
}
