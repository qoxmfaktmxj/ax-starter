"use client";

import { useCallback, useState, type FormEvent } from "react";
import type {
  SalesTaxInvoice,
  SalesTaxInvoiceRow,
  SalesTaxInvoiceWorkspace,
  TaxInvoiceAmendReason,
  TaxInvoiceReconciliationStatus,
  TaxInvoiceStatus,
} from "@/packages/contracts/sales-tax-invoice";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import {
  FetchState,
  PurchaseShell,
  useMutation,
} from "../purchasing/Workspace";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
} from "../purchasing/PurchaseNavigation";
import "../sales/sales.css";

const url = "/api/sales/tax-invoices";
const statusLabel: Record<TaxInvoiceStatus, string> = {
  DRAFT: "작성",
  ISSUED: "발행(전송 대기)",
  TRANSMITTED: "전송 완료",
  CANCELLED: "취소",
};
const reasonLabel: Record<TaxInvoiceAmendReason, string> = {
  RETURN: "환입",
  CONTRACT_CANCEL: "계약의 해제",
  PRICE_CHANGE: "공급가액 변동",
  ERROR_CORRECTION: "착오 정정",
};
const matchLabel: Record<TaxInvoiceReconciliationStatus, string> = {
  MATCHED: "일치",
  MISSING: "미발행",
  MISMATCH: "불일치",
};
// 1440px의 반쪽 패널 안에 들어가도록 목록에는 판단에 필요한 열만 두고,
// 크레딧, 발행분, 부가세, 작성일자, 승인번호는 선택한 행의 상세에 표시한다.
const invoiceColumns: GridColumn[] = [
  {
    field: "invoiceNumber",
    label: "청구번호",
    kind: "text",
    display: "identifier",
    minWidth: 120,
    editable: false,
  },
  { field: "customerName", label: "거래처", kind: "text", editable: false },
  {
    field: "invoiceSupply",
    label: "청구 공급가액(KRW)",
    kind: "decimal",
    minWidth: 150,
    editable: false,
  },
  { field: "match", label: "대사 상태", kind: "text", editable: false },
];
const taxColumns: GridColumn[] = [
  {
    field: "number",
    label: "세금계산서 번호",
    kind: "text",
    display: "identifier",
    minWidth: 120,
    editable: false,
  },
  {
    field: "type",
    label: "구분",
    kind: "text",
    minWidth: 112,
    editable: false,
  },
  {
    field: "state",
    label: "상태",
    kind: "text",
    minWidth: 128,
    editable: false,
  },
  {
    field: "supplyAmount",
    label: "공급가액(KRW)",
    kind: "decimal",
    minWidth: 120,
    editable: false,
  },
];

function buyerFrom(fields: FormData, prefix = "") {
  return {
    registrationNo: String(fields.get(prefix + "registrationNo") ?? ""),
    name: String(fields.get(prefix + "name") ?? ""),
    representative: String(fields.get(prefix + "representative") ?? ""),
    address: String(fields.get(prefix + "address") ?? ""),
  };
}

function BuyerFields({
  defaults,
}: {
  defaults: {
    registrationNo?: string;
    name?: string;
    representative?: string;
    address?: string;
  };
}) {
  return (
    <div className="salesReturnFields">
      <TextField
        name="registrationNo"
        label="공급받는자 사업자등록번호"
        hint="숫자 10자리"
        inputMode="numeric"
        pattern="\d{10}"
        maxLength={10}
        required
        defaultValue={defaults.registrationNo}
      />
      <TextField
        name="name"
        label="공급받는자 상호"
        maxLength={120}
        required
        defaultValue={defaults.name}
      />
      <TextField
        name="representative"
        label="공급받는자 대표자"
        maxLength={30}
        required
        defaultValue={defaults.representative}
      />
      <TextField
        name="address"
        label="공급받는자 주소"
        maxLength={150}
        defaultValue={defaults.address}
      />
    </div>
  );
}

function Amendment({
  original,
  invoice,
  data,
  submit,
}: {
  original: SalesTaxInvoice;
  invoice: SalesTaxInvoiceRow;
  data: SalesTaxInvoiceWorkspace;
  submit: (payload: object) => void;
}) {
  const { t } = useLanguage();
  const [reason, setReason] = useState<TaxInvoiceAmendReason>("RETURN");
  const invoiceCredits = data.credits.filter(
    (credit) => credit.invoiceId === invoice.invoiceId,
  );
  const credits = invoiceCredits.filter((credit) => !credit.linkedTaxInvoiceId);
  // 연결할 크레딧이 없는 환입은 작성할 수 없으므로 입력 칸 대신 이유만 보여준다.
  const blocked = reason === "RETURN" && !credits.length;
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    submit({
      action: "amend",
      originalId: original.id,
      reason,
      ...(reason === "ERROR_CORRECTION"
        ? { buyer: buyerFrom(fields) }
        : { issueDate: fields.get("issueDate") }),
      ...(reason === "RETURN" ? { creditId: fields.get("creditId") } : {}),
      ...(reason === "PRICE_CHANGE"
        ? { supplyAmount: fields.get("supplyAmount") }
        : {}),
    });
  }
  return (
    <form className="salesDetail" onSubmit={send}>
      <h3>{t("수정세금계산서 작성")}</h3>
      <label className="workField">
        {t("수정 사유")}
        <select
          value={reason}
          onChange={(event) =>
            setReason(event.target.value as TaxInvoiceAmendReason)
          }
        >
          {Object.entries(reasonLabel).map(([value, text]) => (
            <option key={value} value={value}>
              {t(text)}
            </option>
          ))}
        </select>
      </label>
      {reason === "ERROR_CORRECTION" ? (
        <>
          <p>
            {t(
              "당초 작성일자로 음(-)의 취소분과 정정분 두 장을 작성합니다. 정정할 공급받는자 정보를 입력하세요.",
            )}
          </p>
          <BuyerFields defaults={original.buyer} />
        </>
      ) : blocked ? (
        <p role="status">
          {t(
            invoiceCredits.length
              ? "이 청구의 반품 크레딧은 모두 환입 수정세금계산서에 연결했습니다."
              : "연결할 반품 크레딧이 없습니다. 재무회계에서 반품 크레딧을 먼저 발행하세요.",
          )}
        </p>
      ) : (
        <TextField
          name="issueDate"
          label={
            reason === "RETURN"
              ? "환입일(작성일자)"
              : reason === "CONTRACT_CANCEL"
                ? "계약 해제일(작성일자)"
                : "증감 사유 발생일(작성일자)"
          }
          type="date"
          min={original.issueDate}
          required
        />
      )}
      {reason === "RETURN" && !blocked && (
        <label className="workField">
          {t("반품 크레딧")}
          <select name="creditId" required defaultValue="">
            <option value="" disabled>
              {t("선택")}
            </option>
            {credits.map((credit) => (
              <option key={credit.id} value={credit.id}>
                {credit.postingDate} / {credit.amount} KRW
              </option>
            ))}
          </select>
        </label>
      )}
      {reason === "PRICE_CHANGE" && (
        <TextField
          name="supplyAmount"
          label="증감 공급가액(KRW)"
          hint="차감은 음수로 입력합니다. 예: -1000"
          inputMode="numeric"
          pattern="-?[1-9]\d{0,15}"
          required
        />
      )}
      {reason === "CONTRACT_CANCEL" && (
        <p>{t("남은 공급가액과 부가세 전액을 음(-)의 표시로 취소합니다.")}</p>
      )}
      {!blocked && (
        <div className="inboxActions">
          <ActionButton primary type="submit">
            {t("수정세금계산서 작성")}
          </ActionButton>
        </div>
      )}
    </form>
  );
}

function TaxInvoiceDesk() {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const [orgId, setOrgId] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const [page, setPage] = useState(1);
  const [invoiceId, setInvoiceId] = useState("");
  const [taxId, setTaxId] = useState("");
  const [notice, setNotice] = useState("");
  const [dirty, setDirty] = useState(false);
  const mutation = useMutation();
  usePurchaseDraft({ dirty, busy: mutation.busy });
  const remote = useRemote<SalesTaxInvoiceWorkspace>(
    `${url}?page=${page}${orgId ? "&orgId=" + orgId : ""}${mismatch ? "&mismatch=1" : ""}`,
    unauthorized,
  );
  const data = remote.data;
  const loadInvoices = useCallback(
    async (start: number, end: number) => ({
      rows: (data?.invoices ?? []).slice(start, end).map((row) => ({
        ...row,
        id: row.invoiceId,
        match: t(matchLabel[row.status]),
      })),
      total: data?.invoices.length ?? 0,
    }),
    [data, t],
  );
  const taxRows = (data?.taxInvoices ?? []).filter(
    (row) => row.invoiceId === invoiceId,
  );
  const loadTaxes = useCallback(
    async (start: number, end: number) => ({
      rows: (data?.taxInvoices ?? [])
        .filter((row) => row.invoiceId === invoiceId)
        .slice(start, end)
        .map((row) => ({
          ...row,
          type: row.reason ? t(reasonLabel[row.reason]) : t("당초"),
          state: t(statusLabel[row.status]),
        })),
      total: (data?.taxInvoices ?? []).filter(
        (row) => row.invoiceId === invoiceId,
      ).length,
    }),
    [data, invoiceId, t],
  );
  if (!data) return <FetchState {...remote} />;
  if (!data.orgId)
    return <p role="status">{t("판매 업무를 처리할 조직이 없습니다.")}</p>;
  const invoice = data.invoices.find((row) => row.invoiceId === invoiceId);
  const tax = taxRows.find((row) => row.id === taxId);
  const original = taxRows.find(
    (row) => !row.originalId && row.status !== "CANCELLED",
  );
  function reset(next: () => void) {
    setInvoiceId("");
    setTaxId("");
    setNotice("");
    next();
  }
  function submit(payload: object) {
    void mutation.run(async () => {
      const result = await mutation.send<{ number: string }>(url, {
        orgId: data?.orgId,
        ...payload,
      });
      setNotice(result.number);
      setDirty(false);
      remote.reload();
    });
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    submit({
      action: "create",
      invoiceId,
      issueDate: fields.get("issueDate"),
      buyer: buyerFrom(fields),
    });
  }
  return (
    <>
      <div className="inboxActions">
        <label>
          {t("조직")}
          <select
            value={data.orgId}
            onChange={(event) =>
              reset(() => {
                setOrgId(event.target.value);
                setPage(1);
              })
            }
          >
            {data.organizations.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))}
          </select>
        </label>
        <label className="salesCheck">
          <input
            type="checkbox"
            checked={mismatch}
            onChange={(event) =>
              reset(() => {
                setMismatch(event.target.checked);
                setPage(1);
              })
            }
          />
          {t("미발행/불일치 청구만 보기")}
        </label>
      </div>
      <p>
        {t(
          "국세청 전송 없이 보관하는 로컬 원장입니다. 전송 상태와 승인번호는 담당자가 확인한 결과를 기록합니다. 매출 청구 전표가 부가세예수금을 따로 전기하지 않으므로 청구 공급가액과 반품 크레딧을 기준으로 대사합니다.",
        )}
      </p>
      {notice && (
        <p role="status">
          {notice} / {t("저장했습니다.")}
        </p>
      )}
      {mutation.error && (
        <p className="inboxError" role="alert">
          {t(mutation.error)}
        </p>
      )}
      <GridLayout>
        <GridPanel title="청구별 세금계산서 대사">
          {data.invoices.length ? (
            <div className="workspaceGridArea salesGrid">
              <DataGrid
                mode="browse"
                label={t("청구별 세금계산서 대사")}
                columns={invoiceColumns}
                loadRows={loadInvoices}
                pageSize={30}
                singleSelection
                selectOnRowClick
                onSelectedIdsChange={(ids) => {
                  setInvoiceId(ids[0] ?? "");
                  setTaxId("");
                  setNotice("");
                }}
              />
            </div>
          ) : (
            <p role="status" className="salesDetail">
              {t(
                mismatch
                  ? "미발행이거나 불일치인 청구가 없습니다."
                  : "등록된 청구가 없습니다.",
              )}
            </p>
          )}
          {(page > 1 || data.hasNext) && (
            <nav className="inboxActions" aria-label={t("청구 페이지")}>
              <ActionButton
                disabled={page <= 1}
                onClick={() => reset(() => setPage(page - 1))}
              >
                {t("이전")}
              </ActionButton>
              <span>{page}</span>
              <ActionButton
                disabled={!data.hasNext}
                onClick={() => reset(() => setPage(page + 1))}
              >
                {t("다음")}
              </ActionButton>
            </nav>
          )}
        </GridPanel>
        <GridPanel title="세금계산서">
          {!invoice ? (
            <p className="salesDetail">
              {t("청구를 선택하면 세금계산서와 수정 이력을 표시합니다.")}
            </p>
          ) : (
            <>
              <div className="salesDetail">
                <h3>
                  {invoice.invoiceNumber} / {invoice.customerName}
                </h3>
                <p>
                  {t("청구일")} {invoice.invoiceDate} /{" "}
                  {t("청구 공급가액(KRW)")} {invoice.invoiceSupply} /{" "}
                  {t("반품 크레딧(KRW)")} {invoice.creditedSupply}
                </p>
                <p>
                  {t("기대 공급가액(KRW)")} {invoice.expectedSupply} /{" "}
                  {t("기대 부가세(KRW)")} {invoice.expectedVat}
                </p>
                <p>
                  {t("발행 공급가액(KRW)")} {invoice.issuedSupply} /{" "}
                  {t("발행 부가세(KRW)")} {invoice.issuedVat}
                </p>
                <p>
                  {t("대사 상태")} {t(matchLabel[invoice.status])} /{" "}
                  {t("공급가액 차이(KRW)")} {invoice.supplyDifference} /{" "}
                  {t("부가세 차이(KRW)")} {invoice.vatDifference}
                  {invoice.draftCount > 0 &&
                    " / " + t("미발행 작성분") + " " + invoice.draftCount}
                </p>
              </div>
              {taxRows.length > 0 && (
                <div className="workspaceGridArea">
                  <DataGrid
                    key={invoiceId}
                    mode="browse"
                    label={t("세금계산서")}
                    columns={taxColumns}
                    loadRows={loadTaxes}
                    singleSelection
                    selectOnRowClick
                    onSelectedIdsChange={(ids) => setTaxId(ids[0] ?? "")}
                  />
                </div>
              )}
              {tax && (
                <div className="salesDetail">
                  <h3>
                    {tax.number} / {t(statusLabel[tax.status])}
                  </h3>
                  <p>
                    {tax.buyer.registrationNo} / {tax.buyer.name} /{" "}
                    {tax.buyer.representative}
                    {tax.buyer.address && " / " + tax.buyer.address}
                  </p>
                  <p>
                    {t("작성일자")} {tax.issueDate} / {t("공급가액(KRW)")}{" "}
                    {tax.supplyAmount} / {t("부가세(KRW)")} {tax.vatAmount} /{" "}
                    {t("합계(KRW)")} {tax.totalAmount}
                  </p>
                  {tax.reason && (
                    <p>
                      {t(reasonLabel[tax.reason])} / {t("당초")}{" "}
                      {tax.originalNumber}
                    </p>
                  )}
                  {tax.originalIssueDate && (
                    <p>
                      {t("당초 작성일자")} {tax.originalIssueDate}
                    </p>
                  )}
                  {tax.approvalNo && (
                    <p>
                      {t("승인번호")} {tax.approvalNo}
                    </p>
                  )}
                  <div className="inboxActions">
                    {tax.status === "DRAFT" && (
                      <ActionButton
                        primary
                        pending={mutation.busy}
                        onClick={() =>
                          submit({
                            action: "issue",
                            id: tax.id,
                            rowVersion: tax.rowVersion,
                          })
                        }
                      >
                        {t("발행")}
                      </ActionButton>
                    )}
                    {(tax.status === "DRAFT" || tax.status === "ISSUED") && (
                      <ActionButton
                        pending={mutation.busy}
                        onClick={() =>
                          submit({
                            action: "cancel",
                            id: tax.id,
                            rowVersion: tax.rowVersion,
                          })
                        }
                      >
                        {t("전송 전 취소")}
                      </ActionButton>
                    )}
                  </div>
                  {tax.status === "ISSUED" && (
                    <form
                      className="salesReturnFields"
                      onChange={() => setDirty(true)}
                      onSubmit={(event) => {
                        event.preventDefault();
                        submit({
                          action: "transmit",
                          id: tax.id,
                          rowVersion: tax.rowVersion,
                          approvalNo: new FormData(event.currentTarget).get(
                            "approvalNo",
                          ),
                        });
                      }}
                    >
                      <TextField
                        name="approvalNo"
                        label="승인번호"
                        hint="확인한 경우에만 입력합니다. 예: 20261201-10000000-00000001"
                        maxLength={30}
                      />
                      <div>
                        <ActionButton type="submit" pending={mutation.busy}>
                          {t("전송 완료 기록")}
                        </ActionButton>
                      </div>
                    </form>
                  )}
                </div>
              )}
              {original &&
                (original.status === "ISSUED" ||
                  original.status === "TRANSMITTED") && (
                  <div onChange={() => setDirty(true)}>
                    <Amendment
                      key={original.id}
                      original={original}
                      invoice={invoice}
                      data={data}
                      submit={submit}
                    />
                  </div>
                )}
              {!original && (
                <form
                  className="salesDetail"
                  onSubmit={create}
                  onChange={() => setDirty(true)}
                >
                  <h3>{t("세금계산서 작성")}</h3>
                  <p>
                    {t("공급가액(KRW)")} {invoice.invoiceSupply} /{" "}
                    {t("부가세는 공급가액의 10%에서 원 미만을 버립니다.")}
                  </p>
                  <TextField
                    name="issueDate"
                    label="작성일자"
                    type="date"
                    required
                    defaultValue={invoice.invoiceDate}
                  />
                  <BuyerFields
                    key={invoice.invoiceId}
                    defaults={{ name: invoice.customerName }}
                  />
                  <div className="inboxActions">
                    <ActionButton primary type="submit" pending={mutation.busy}>
                      {t("세금계산서 작성")}
                    </ActionButton>
                  </div>
                </form>
              )}
            </>
          )}
        </GridPanel>
      </GridLayout>
    </>
  );
}

export default function SalesTaxInvoicePage() {
  return (
    <PurchaseShell
      title="매출 세금계산서"
      currentHref="/sales-tax-invoices"
      permission="sales.manage"
    >
      <TaxInvoiceDesk />
    </PurchaseShell>
  );
}
