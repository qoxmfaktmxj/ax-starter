"use client";

import type { ManufacturingSnapshot } from "@/packages/contracts/manufacturing";
import { Table } from "@/packages/grid/Table";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import type { RegisterTab } from "./actions";
import {
  amount,
  balanceColumns,
  bomColumns,
  inspectionColumns,
  itemColumns,
  jobCardColumns,
  movementColumns,
  movementNames,
  orderColumns,
  routingColumns,
  standardColumns,
  warehouseColumns,
  workCenterColumns,
} from "./columns";

/** 탭별 조회 표. */
export function RegisterArea({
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
          columns={standardColumns}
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
          columns={inspectionColumns}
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
        <Table title="품목" columns={itemColumns} rows={data.items} />
        <Table
          title="창고"
          columns={warehouseColumns}
          rows={data.warehouses.map((row) => ({
            ...row,
            purpose: t(row.quarantine ? "부적합 격리" : "가용 재고"),
          }))}
        />
        <Table
          title="작업장"
          columns={workCenterColumns}
          rows={data.workCenters}
        />
      </>
    );
  if (tab === "생산")
    return (
      <>
        <Table
          title="작업지시"
          columns={orderColumns}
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
          columns={bomColumns}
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
          columns={routingColumns}
          rows={data.routings.map((row) => ({
            ...row,
            bom: data.boms.find((bom) => bom.id === row.bomId)?.code,
            operationsLabel: row.operations.map((op) => op.name).join(" / "),
          }))}
        />
        <Table
          title="작업카드"
          columns={jobCardColumns}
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
        columns={balanceColumns}
        rows={data.balances.map((row) => ({
          id: row.itemId + row.warehouseId,
          item: items.get(row.itemId),
          warehouse: warehouses.get(row.warehouseId),
          quantity: amount(row.quantity),
        }))}
      />
      <Table
        title="재고 장부"
        columns={movementColumns}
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
