"use client";

import { useCallback, useState, type FormEvent } from "react";
import type { PurchaseReturnWorkspace } from "@/packages/contracts/purchase-return";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { column, Table } from "../manufacturing/Fields";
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
import "../manufacturing/manufacturing.css";
import "../lot-trace/lot-trace.css";
import "../purchase-rfqs/purchase-rfqs.css";

const endpoint = "/api/purchase-returns";
type Receipt = PurchaseReturnWorkspace["rows"][number];
const decimal = (field: string, label: string): GridColumn => ({
  ...column(field, label),
  kind: "decimal",
});
const receiptColumns = [
  column("order", "발주 번호"),
  column("item", "품목"),
  decimal("received", "입고 수량"),
  decimal("returned", "반품 수량"),
  decimal("returnable", "반품 가능"),
  column("billing", "청구 상태"),
];
const historyColumns = [
  column("number", "반품 번호"),
  column("item", "품목"),
  decimal("quantity", "반품 수량"),
  decimal("cost", "환원 평가액"),
  column("note", "채무 감소"),
  column("reason", "사유"),
  column("date", "반품 시각"),
];

function billing(row: Receipt) {
  if (row.invoice) return "청구 완료";
  if (!row.posted) return "재고 반영 전";
  return "미청구";
}

function ReturnForm({
  receipt,
  saved,
}: {
  receipt: Receipt;
  saved: (message: string) => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [draft, setDraft] = useState("");
  usePurchaseDraft({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  if (!receipt.posted)
    return (
      <p role="status">{t("재고에 반영한 구매 입고만 반품할 수 있습니다.")}</p>
    );
  if (!receipt.returnable)
    return <p role="status">{t("반품할 수 있는 수량이 없습니다.")}</p>;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const lotAllocations = receipt.lots.flatMap((lot) => {
      const quantity = String(values["lot" + lot.lotId] ?? "").trim();
      return quantity && Number(quantity) > 0
        ? [{ lotId: lot.lotId, quantity }]
        : [];
    });
    void mutation.run(async () => {
      const result = await mutation.send<{
        number: string;
        debitNoteId: string | null;
      }>(endpoint, {
        receiptId: receipt.receiptId,
        quantity: Number(values.quantity),
        reason: values.reason,
        ...(receipt.lots.length && { lotAllocations }),
      });
      setDraft("");
      saved(
        formatMessage(
          t(
            result.debitNoteId
              ? "{0} 반품과 매입 채무 감소를 기록했습니다."
              : "{0} 반품을 기록했습니다. 청구할 수량이 줄었습니다.",
          ),
          [result.number],
        ),
      );
    });
  }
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
        <legend>{t("반품 등록")}</legend>
        <p>
          {t(
            receipt.invoice
              ? "청구한 입고입니다. 반품하면 원청구 단가로 매입 채무를 줄입니다."
              : "청구 전 입고입니다. 반품한 수량만큼 청구할 수량이 줄어듭니다.",
          )}
        </p>
        <div className="manufacturingFields">
          <TextField
            label="반품 수량"
            name="quantity"
            type="number"
            min={1}
            max={receipt.returnable}
            step={1}
            required
            hint={formatMessage(t("반품 가능 {0}"), [
              receipt.returnable + receipt.unit,
            ])}
          />
          <TextField label="반품 사유" name="reason" maxLength={200} required />
        </div>
        {receipt.lots.length > 0 && (
          <div className="manufacturingFields">
            {receipt.lots.map((lot) => (
              <TextField
                key={lot.lotId}
                label={t("로트") + " " + lot.code}
                name={"lot" + lot.lotId}
                inputMode="decimal"
                pattern="[0-9]{1,12}(\.[0-9]{1,6})?"
                hint={formatMessage(t("반품 가능 {0}"), [lot.returnable])}
              />
            ))}
          </div>
        )}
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
            pendingLabel={t("저장 중")}
          >
            {t("반품 확정")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}

function Content() {
  const { t, dateFormat } = useLanguage();
  const navigate = usePurchaseNavigation();
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState("");
  const [notice, setNotice] = useState("");
  const remote = useRemote<PurchaseReturnWorkspace>(
    endpoint + "?page=" + page,
    usePurchaseExpiry(),
  );
  const data = remote.data;
  const loadRows = useCallback(
    async (start: number, end: number) => {
      const rows = (data?.rows ?? []).map((row) => ({
        id: row.receiptId,
        order: row.orderNumber + " / " + row.supplier,
        item: row.code + " / " + row.name,
        received: String(row.received),
        returned: String(row.returned),
        returnable: String(row.returnable),
        billing: t(billing(row)),
      }));
      return { rows: rows.slice(start, end), total: rows.length };
    },
    [data, t],
  );
  if (!data) return <FetchState {...remote} />;
  const receipt = data.rows.find((row) => row.receiptId === selectedId);
  const itemOf = (receiptId: string) => {
    const row = data.rows.find((entry) => entry.receiptId === receiptId);
    return row ? row.code + " / " + row.name : "";
  };
  const facts: [string, string][] = receipt
    ? [
        ["발주 번호", receipt.orderNumber],
        ["공급사", receipt.supplier],
        ["품목", receipt.code + " / " + receipt.name],
        ["입고 창고", receipt.warehouse ?? "-"],
        [
          "입고 평가액",
          receipt.valuationAmount === null
            ? "-"
            : formatDecimal(receipt.valuationAmount),
        ],
        [
          "원청구",
          receipt.invoice
            ? receipt.invoice.reference +
              " / " +
              t("단가") +
              " " +
              formatDecimal(receipt.invoice.unitPrice)
            : t(billing(receipt)),
        ],
        ["입고 시각", dateFormat.format(new Date(receipt.receivedAt))],
      ]
    : [];
  return (
    <section className="lotWorkspace">
      {notice && <p role="status">{notice}</p>}
      <GridLayout>
        <GridPanel title="반품 대상 입고">
          {data.rows.length ? (
            <div className="workspaceGridArea manufacturingGrid">
              <DataGrid
                key={page}
                mode="browse"
                label={t("반품 대상 입고")}
                columns={receiptColumns}
                loadRows={loadRows}
                pageSize={10}
                singleSelection
                selectOnRowClick
                onSelectedIdsChange={(ids) =>
                  navigate(() => setSelectedId(ids[0] ?? ""))
                }
              />
            </div>
          ) : (
            <p className="manufacturingEmpty">{t("입고 내역이 없습니다.")}</p>
          )}
          {(page > 1 || data.hasNext) && (
            <div className="inboxActions">
              <ActionButton
                disabled={page <= 1}
                onClick={() =>
                  navigate(() => {
                    setPage(page - 1);
                    setSelectedId("");
                  })
                }
              >
                {t("이전")}
              </ActionButton>
              <span>{formatMessage(t("{0}쪽"), [page])}</span>
              <ActionButton
                disabled={!data.hasNext}
                onClick={() =>
                  navigate(() => {
                    setPage(page + 1);
                    setSelectedId("");
                  })
                }
              >
                {t("다음")}
              </ActionButton>
            </div>
          )}
        </GridPanel>
        <GridPanel title="구매 반품">
          {receipt ? (
            <>
              <dl className="manufacturingFields rfqFacts">
                {facts.map(([label, value]) => (
                  <div key={label}>
                    <dt>{t(label)}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
              <ReturnForm
                key={receipt.receiptId + ":" + receipt.returned}
                receipt={receipt}
                saved={(message) => {
                  setNotice(message);
                  remote.reload();
                }}
              />
            </>
          ) : (
            <p>{t("반품할 입고를 목록에서 선택하세요.")}</p>
          )}
        </GridPanel>
      </GridLayout>
      <Table
        title="반품 이력"
        columns={historyColumns}
        rows={data.returns.map((row) => ({
          id: row.id,
          number: row.number,
          item: itemOf(row.receiptId),
          quantity: String(row.quantity),
          cost: row.cost ?? "",
          note: row.debitNote
            ? formatDecimal(row.debitNote.amount) +
              (row.debitNote.applied !== row.debitNote.amount
                ? " / " +
                  t("원청구 상계") +
                  " " +
                  formatDecimal(row.debitNote.applied)
                : "")
            : t("미청구 수량 감소"),
          reason: row.reason,
          date: dateFormat.format(new Date(row.createdAt)),
        }))}
      />
    </section>
  );
}

export default function Page() {
  return (
    <PurchaseShell
      title="구매 반품"
      currentHref="/purchase-returns"
      permission="purchase.order.create"
    >
      <Content />
    </PurchaseShell>
  );
}
