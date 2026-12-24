"use client";

import { useState } from "react";
import type { MesOrder, MesOrders } from "@/packages/contracts/mes";
import { businessDate } from "@/packages/core/time-zone";
import { column } from "@/packages/grid/Table";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, GridPanel } from "@/packages/ui/workspace/Workspace";
import { orderStates, shown } from "../MesStatus";
import { PickList } from "../PickList";
import { OrderDetail } from "./OrderDetail";

const columns = [
  { ...column("code", "작업지시"), minWidth: 120 },
  { ...column("state", "상태"), minWidth: 130 },
  { ...column("item", "품목"), minWidth: 200 },
  { ...column("operation", "현재 공정"), minWidth: 120 },
  { ...column("progress", "처리/투입"), minWidth: 120 },
  { ...column("due", "납기"), minWidth: 150 },
  { ...column("lot", "로트 번호"), minWidth: 130 },
];
// 입고 대기는 생산 담당이 처리할 일이다. 수를 버튼에 적어 먼저 보이게 한다.
const filters = {
  OPEN: "마감 전",
  WAITING: "시작 전",
  RUNNING: "진행 중",
  READY: "입고 대기",
  CLOSED: "최근 마감",
};
type Filter = keyof typeof filters;
const matches = (filter: Filter, { state }: MesOrder) =>
  filter === "OPEN" ? state !== "CLOSED" : state === filter;

/** 배포한 작업지시의 목록과 고른 하나의 상세. */
export function Progress({
  data,
  at,
  saved,
}: {
  data: MesOrders;
  at: number;
  saved: (message: string) => void;
}) {
  const { t } = useLanguage();
  const [filter, setFilter] = useState<Filter>("OPEN");
  const [selectedId, setSelectedId] = useState("");
  const today = businessDate();
  const rows = data.orders
    .filter((order) => matches(filter, order))
    .map((order) => {
      // 입고 대기부터는 남은 공정이 있어도 진행하지 않는다.
      const now =
        order.state === "WAITING" || order.state === "RUNNING"
          ? order.operations.find((row) => row.state !== "DONE")
          : undefined;
      const late =
        order.dueOn && order.dueOn < today && order.state !== "CLOSED";
      return {
        id: order.id,
        code: order.code,
        item: order.item.code + " / " + order.item.name,
        lot: order.lotCode,
        due: (order.dueOn ?? "-") + (late ? " " + t("지남") : ""),
        operation: now
          ? now.ordinal + "/" + order.operations.length + " " + now.name
          : "-",
        progress: now
          ? formatDecimal(shown(Number(now.good) + Number(now.scrap))) +
            " / " +
            formatDecimal(now.input ?? order.quantity) +
            " " +
            order.item.unit
          : "-",
        state:
          t(orderStates[order.state]) +
          (now?.state === "STOPPED" ? " / " + t("정지") : ""),
      };
    });
  const selected = data.orders.find((order) => order.id === selectedId);
  return (
    <section className="lotWorkspace">
      <GridPanel title="작업지시 진행">
        <div className="inboxActions mesFilters">
          {(Object.keys(filters) as Filter[]).map((key) => (
            <ActionButton
              key={key}
              aria-pressed={filter === key}
              onClick={() => {
                setFilter(key);
                setSelectedId("");
              }}
            >
              {t(filters[key]) +
                " " +
                data.orders.filter((order) => matches(key, order)).length}
            </ActionButton>
          ))}
        </div>
        {rows.length ? (
          <PickList
            key={filter}
            label="작업지시 진행"
            columns={columns}
            rows={rows}
            at={at}
            select={setSelectedId}
          />
        ) : (
          <p role="status">
            {t(
              data.orders.length
                ? "이 상태의 작업지시가 없습니다."
                : "배포한 작업지시가 없습니다. 배포 대기에서 작업지시를 현장에 보내세요.",
            )}
          </p>
        )}
      </GridPanel>
      {selected ? (
        <OrderDetail
          key={selected.id}
          order={selected}
          data={data}
          at={at}
          saved={saved}
        />
      ) : (
        rows.length > 0 && (
          <p>{t("목록에서 작업지시를 고르면 공정과 현장 기록을 봅니다.")}</p>
        )
      )}
    </section>
  );
}
