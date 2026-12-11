"use client";

import { useCallback, useState, type FormEvent } from "react";
import type {
  RfqDetail,
  RfqStatus,
  RfqWorkspace,
} from "@/packages/contracts/purchasing-rfq";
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
import { column, SelectField, Table } from "../manufacturing/Fields";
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
import "./purchase-rfqs.css";

const endpoint = "/api/purchase-rfqs";
const statusNames = {
  OPEN: "견적 접수",
  SELECTED: "견적 선정",
  ORDERED: "발주 전환",
} satisfies Record<RfqStatus, string>;
const listColumns = [
  column("number", "견적 요청 번호"),
  column("request", "구매요청"),
  column("state", "상태"),
  column("quotes", "접수 견적"),
  column("order", "발주 번호"),
];
const quoteColumns = [
  column("supplier", "공급사"),
  { ...column("total", "견적 합계"), kind: "decimal" } satisfies GridColumn,
  column("lead", "최장 납기"),
  column("validUntil", "유효기한"),
  column("mark", "비교 결과"),
];

function useDraft() {
  const mutation = useMutation();
  const [draft, setDraft] = useState("");
  usePurchaseDraft({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  const capture = (form: HTMLFormElement) =>
    setDraft(JSON.stringify(Object.fromEntries(new FormData(form))));
  return { mutation, capture, clear: () => setDraft("") };
}

function Feedback({ mutation }: { mutation: ReturnType<typeof useMutation> }) {
  const { t } = useLanguage();
  return mutation.error ? (
    <p role="alert" className="inboxError">
      {t(mutation.error)}
    </p>
  ) : null;
}

function CreateForm({
  data,
  saved,
}: {
  data: RfqWorkspace;
  saved: (id: string) => void;
}) {
  const { t } = useLanguage();
  const { mutation, capture, clear } = useDraft();
  const [chosen, setChosen] = useState<string[]>([]);
  if (!data.requests.length)
    return <p role="status">{t("담당 범위의 승인된 요청이 없습니다.")}</p>;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    if (chosen.length < 2) {
      mutation.setError("견적을 요청할 공급사를 2곳 이상 선택하세요.");
      return;
    }
    void mutation.run(async () => {
      const result = await mutation.send<{ id: string }>(endpoint, {
        approvalId: values.approvalId,
        supplierIds: chosen,
      });
      clear();
      setChosen([]);
      saved(result.id);
    });
  }
  return (
    <form
      className="manufacturingForm"
      onSubmit={submit}
      onInput={(event) => capture(event.currentTarget)}
    >
      <fieldset disabled={mutation.busy}>
        <legend>{t("견적 요청 등록")}</legend>
        <SelectField
          label="승인된 구매요청"
          name="approvalId"
          options={data.requests.map((row) => ({
            id: row.id,
            label: row.receipt + " / " + row.title,
          }))}
        />
        <fieldset className="rfqSuppliers">
          <legend>
            {formatMessage(t("견적 요청 공급사 {0}곳 선택"), [chosen.length])}
          </legend>
          {data.suppliers.map((supplier) => (
            <label key={supplier.id} className="rfqCheck">
              <input
                type="checkbox"
                checked={chosen.includes(supplier.id)}
                onChange={(event) =>
                  setChosen(
                    event.target.checked
                      ? [...chosen, supplier.id]
                      : chosen.filter((id) => id !== supplier.id),
                  )
                }
              />
              {supplier.code} / {supplier.name}
            </label>
          ))}
        </fieldset>
        <Feedback mutation={mutation} />
        <div>
          <ActionButton
            type="submit"
            primary
            pending={mutation.busy}
            pendingLabel={t("저장 중")}
          >
            {t("견적 요청")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}

function QuoteForm({
  detail,
  saved,
}: {
  detail: RfqDetail;
  saved: (message: string) => void;
}) {
  const { t } = useLanguage();
  const { mutation, capture, clear } = useDraft();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void mutation.run(async () => {
      await mutation.send(endpoint + "/" + detail.id, {
        action: "quote",
        rowVersion: detail.rowVersion,
        supplierId: values.supplierId,
        validUntil: values.validUntil,
        lines: detail.lines.map((line) => ({
          sourceLineId: line.sourceLineId,
          unitPrice: String(values["price" + line.sourceLineId]),
          leadTimeDays: Number(values["lead" + line.sourceLineId]),
        })),
      });
      clear();
      event.currentTarget?.reset();
      saved("공급사 견적을 저장했습니다.");
    });
  }
  return (
    <form
      className="manufacturingForm"
      onSubmit={submit}
      onInput={(event) => capture(event.currentTarget)}
    >
      <fieldset disabled={mutation.busy}>
        <legend>{t("공급사 견적 입력")}</legend>
        <div className="manufacturingFields">
          <SelectField
            label="공급사"
            name="supplierId"
            options={detail.suppliers.map((row) => ({
              id: row.id,
              label:
                row.code +
                " / " +
                row.name +
                (row.quoteId ? " / " + t("견적 수정") : ""),
            }))}
          />
          <TextField label="유효기한" name="validUntil" type="date" required />
        </div>
        {detail.lines.map((line) => (
          <div className="manufacturingFields" key={line.sourceLineId}>
            <TextField
              label={line.name + " / " + t("단가")}
              hint={line.quantity + line.unit}
              name={"price" + line.sourceLineId}
              inputMode="numeric"
              pattern="[1-9][0-9]{0,11}"
              required
            />
            <TextField
              label={line.name + " / " + t("납기 일수")}
              name={"lead" + line.sourceLineId}
              type="number"
              min={0}
              max={365}
              step={1}
              required
            />
          </div>
        ))}
        <Feedback mutation={mutation} />
        <div>
          <ActionButton
            type="submit"
            primary
            pending={mutation.busy}
            pendingLabel={t("저장 중")}
          >
            {t("견적 저장")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}

function SelectForm({
  detail,
  saved,
}: {
  detail: RfqDetail;
  saved: (message: string) => void;
}) {
  const { t } = useLanguage();
  const { mutation, capture, clear } = useDraft();
  const [quoteId, setQuoteId] = useState(detail.selectedQuoteId ?? "");
  const choices = detail.quotes.filter((row) => !row.expired);
  const chosen = detail.quotes.find((row) => row.id === quoteId);
  const needsReason = Boolean(chosen && !chosen.lowest);
  if (!choices.length)
    return <p role="status">{t("선정할 수 있는 유효한 견적이 없습니다.")}</p>;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void mutation.run(async () => {
      await mutation.send(endpoint + "/" + detail.id, {
        action: "select",
        rowVersion: detail.rowVersion,
        quoteId,
        reason: String(values.reason ?? "") || undefined,
      });
      clear();
      saved("견적을 선정했습니다.");
    });
  }
  return (
    <form
      className="manufacturingForm"
      onSubmit={submit}
      onInput={(event) => capture(event.currentTarget)}
    >
      <fieldset disabled={mutation.busy}>
        <legend>{t("견적 선정")}</legend>
        <SelectField
          label="선정 견적"
          value={quoteId}
          onChange={setQuoteId}
          options={choices.map((row) => ({
            id: row.id,
            label:
              row.supplier +
              " / " +
              formatDecimal(row.total) +
              (row.lowest ? " / " + t("최저가") : ""),
          }))}
        />
        <TextField
          label="선정 사유"
          name="reason"
          maxLength={200}
          required={needsReason}
          hint={
            needsReason
              ? "최저가가 아닌 견적을 선정하려면 사유를 입력하세요."
              : undefined
          }
          defaultValue={detail.selectionReason ?? ""}
        />
        <Feedback mutation={mutation} />
        <div>
          <ActionButton
            type="submit"
            primary
            disabled={!quoteId}
            pending={mutation.busy}
            pendingLabel={t("저장 중")}
          >
            {t("견적 선정")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}

function OrderAction({
  detail,
  saved,
}: {
  detail: RfqDetail;
  saved: (message: string) => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  usePurchaseDraft({ dirty: false, busy: mutation.busy });
  const selected = detail.quotes.find(
    (row) => row.id === detail.selectedQuoteId,
  );
  if (!selected) return null;
  return (
    <div className="manufacturingForm">
      <p>
        {t("선정 견적")}: {selected.supplier} / {formatDecimal(selected.total)}
        {detail.selectionReason ? " / " + detail.selectionReason : ""}
      </p>
      <Feedback mutation={mutation} />
      <div>
        <ActionButton
          primary
          pending={mutation.busy}
          pendingLabel={t("저장 중")}
          onClick={() =>
            void mutation.run(async () => {
              await mutation.send(endpoint + "/" + detail.id, {
                action: "order",
                rowVersion: detail.rowVersion,
              });
              saved("선정 견적으로 발주를 만들었습니다.");
            })
          }
        >
          {t("선정 견적으로 발주 생성")}
        </ActionButton>
      </div>
    </div>
  );
}

function Detail({
  id,
  changed,
}: {
  id: string;
  changed: (message: string) => void;
}) {
  const { t, dateFormat } = useLanguage();
  const remote = useRemote<RfqDetail>(endpoint + "/" + id, usePurchaseExpiry());
  const detail = remote.data;
  if (!detail) return <FetchState {...remote} />;
  const saved = (message: string) => {
    changed(message);
    remote.reload();
  };
  const quoteName = (quoteId: string) =>
    detail.quotes.find((row) => row.id === quoteId)?.supplier ?? "";
  const lineColumns: GridColumn[] = [
    column("item", "품목"),
    column("quantity", "요청 수량"),
    ...detail.quotes.map((quote, index) => column("q" + index, quote.supplier)),
    column("lowest", "최저 단가 공급사"),
  ];
  const facts: [string, string][] = [
    ["구매요청", detail.receipt + " / " + detail.title],
    ["조직", detail.organization],
    ["상태", t(statusNames[detail.status])],
    [
      "최저 합계",
      detail.lowestTotal === null ? "-" : formatDecimal(detail.lowestTotal),
    ],
    ["발주 번호", detail.order?.number ?? "-"],
    ["등록 시각", dateFormat.format(new Date(detail.createdAt))],
  ];
  return (
    <>
      <GridPanel title={t("견적 비교") + " / " + detail.number}>
        <dl className="manufacturingFields rfqFacts">
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{t(label)}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p>
          {t(
            "유효기한이 지난 견적은 비교와 선정에서 제외합니다. 최저가가 아닌 견적은 사유를 남겨야 선정할 수 있습니다.",
          )}
        </p>
      </GridPanel>
      <GridLayout>
        <Table
          title="공급사별 견적 합계"
          columns={quoteColumns}
          rows={detail.quotes.map((quote) => ({
            id: quote.id,
            supplier: quote.supplier,
            total: quote.total,
            lead: formatMessage(t("{0}일"), [quote.leadTimeDays]),
            validUntil: quote.validUntil,
            mark: [
              quote.expired ? t("만료") : "",
              quote.lowest ? t("최저가") : "",
              quote.id === detail.selectedQuoteId ? t("선정") : "",
            ]
              .filter(Boolean)
              .join(" / "),
          }))}
        />
        <Table
          title="품목별 단가 비교"
          columns={lineColumns}
          rows={detail.lines.map((line) => ({
            id: line.sourceLineId,
            item: line.code + " / " + line.name,
            quantity: line.quantity + line.unit,
            ...Object.fromEntries(
              detail.quotes.map((quote, index) => {
                const row = quote.lines.find(
                  (entry) => entry.sourceLineId === line.sourceLineId,
                );
                return [
                  "q" + index,
                  row
                    ? formatDecimal(row.unitPrice) +
                      " / " +
                      formatMessage(t("{0}일"), [row.leadTimeDays])
                    : "",
                ];
              }),
            ),
            lowest: line.lowestQuoteIds.map(quoteName).join(", "),
          }))}
        />
      </GridLayout>
      {detail.status !== "ORDERED" && (
        <GridLayout>
          <GridPanel title="견적 입력">
            <QuoteForm key={detail.rowVersion} detail={detail} saved={saved} />
          </GridPanel>
          <GridPanel title="선정과 발주">
            <SelectForm key={detail.rowVersion} detail={detail} saved={saved} />
            {detail.status === "SELECTED" && (
              <OrderAction detail={detail} saved={saved} />
            )}
          </GridPanel>
        </GridLayout>
      )}
    </>
  );
}

function Content() {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState("");
  const [notice, setNotice] = useState("");
  const remote = useRemote<RfqWorkspace>(
    endpoint + "?page=" + page,
    usePurchaseExpiry(),
  );
  const data = remote.data;
  const loadRows = useCallback(
    async (start: number, end: number) => {
      const rows = (data?.rows ?? []).map((row) => ({
        id: row.id,
        number: row.number,
        request: row.receipt + " / " + row.title,
        state: t(statusNames[row.status]),
        quotes: row.quotes + " / " + row.suppliers,
        order: row.orderNumber ?? "",
      }));
      return { rows: rows.slice(start, end), total: rows.length };
    },
    [data, t],
  );
  if (!data) return <FetchState {...remote} />;
  return (
    <section className="lotWorkspace">
      {notice && <p role="status">{t(notice)}</p>}
      <GridLayout>
        <GridPanel title="견적 요청 목록">
          {data.rows.length ? (
            <div className="workspaceGridArea manufacturingGrid">
              <DataGrid
                key={page}
                mode="browse"
                label={t("견적 요청 목록")}
                columns={listColumns}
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
            <p className="manufacturingEmpty">
              {t("등록된 견적 요청이 없습니다.")}
            </p>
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
        <GridPanel title="견적 요청 등록">
          <CreateForm
            data={data}
            saved={(id) => {
              setNotice("견적 요청을 등록했습니다.");
              setSelectedId(id);
              remote.reload();
            }}
          />
        </GridPanel>
      </GridLayout>
      {selectedId ? (
        <Detail
          key={selectedId}
          id={selectedId}
          changed={(message) => {
            setNotice(message);
            remote.reload();
          }}
        />
      ) : (
        <GridPanel title="견적 비교">
          <p>{t("비교할 견적 요청을 목록에서 선택하세요.")}</p>
        </GridPanel>
      )}
    </section>
  );
}

export default function Page() {
  return (
    <PurchaseShell
      title="공급사 견적 비교"
      currentHref="/purchase-rfqs"
      permission="purchase.order.create"
    >
      <Content />
    </PurchaseShell>
  );
}
