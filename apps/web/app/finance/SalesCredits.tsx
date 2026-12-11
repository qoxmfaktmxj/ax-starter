"use client";

import { useState, type FormEvent } from "react";
import {
  financeMoney,
  type FinanceCreditWorkspace,
} from "@/packages/contracts/finance";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { FetchState, useMutation } from "../purchasing/Workspace";
import { amount, Table, today } from "./controls";

const url = "/api/finance/credits";
type Action = "issue" | "allocate" | "refund";

export function SalesCredits() {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const navigate = usePurchaseNavigation();
  const remote = useRemote<FinanceCreditWorkspace>(url, unauthorized);
  const mutation = useMutation();
  const [selected, select] = useState("");
  const [sourceId, setSource] = useState("");
  const [invoiceId, setInvoice] = useState("");
  const [action, setAction] = useState<Action>("issue");
  const [quantity, setQuantity] = useState("");
  const [notice, setNotice] = useState("");
  const [dirty, setDirty] = useState(false);
  usePurchaseDraft({ dirty, busy: mutation.busy });
  if (!remote.data) return <FetchState {...remote} />;
  const data = remote.data;
  const source = data.sources.find((row) => row.id === sourceId);
  const credit = data.credits.find((row) => row.id === selected);
  const invoices = data.invoices.filter(
    (row) => row.customerId === credit?.customerId && BigInt(row.balance) > 0n,
  );
  const invoice = invoices.find((row) => row.id === invoiceId);
  const minimum =
    action === "issue"
      ? source?.earliestDate
      : [
          credit?.postingDate ?? "",
          action === "allocate" ? (invoice?.postingDate ?? "") : "",
        ]
          .sort()
          .at(-1);
  const issueAmount =
    source && /^[1-9]\d{0,5}$/.test(quantity)
      ? amount((BigInt(quantity) * BigInt(source.unitPrice)).toString())
      : "";
  function choose(next: Action, id = selected) {
    if (next === action && id === selected) return;
    navigate(() => {
      setAction(next);
      select(id);
      setSource("");
      setInvoice("");
      setQuantity("");
      setDirty(false);
      setNotice("");
      mutation.setError("");
    });
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const postingDate = fields.get("postingDate");
    const description = fields.get("description");
    void mutation.run(async () => {
      if (action === "issue" && source) {
        const result = await mutation.send<{ number: string }>(url, {
          returnLineId: source.id,
          quantity,
          postingDate,
          description,
        });
        setNotice(
          formatMessage(t("{0} 크레딧을 발행했습니다."), [result.number]),
        );
      } else if (
        credit &&
        (action === "allocate" ? invoice : fields.get("bankAccountId"))
      ) {
        const value = fields.get("amount");
        if (
          !financeMoney.safeParse(value).success ||
          BigInt(String(value)) < 1n ||
          BigInt(String(value)) > BigInt(credit.balance) ||
          (action === "allocate" &&
            invoice &&
            BigInt(String(value)) > BigInt(invoice.balance))
        ) {
          throw new Error(
            "크레딧 잔액과 대상 청구 미수 이내의 금액을 입력하세요.",
          );
        }
        if (action === "allocate" && invoice) {
          await mutation.send(url + "/allocate", {
            id: credit.id,
            rowVersion: credit.rowVersion,
            invoiceId: invoice.id,
            invoiceRowVersion: invoice.rowVersion,
            amount: value,
            postingDate,
          });
          setNotice("크레딧을 배부했습니다.");
        } else if (action === "refund") {
          const result = await mutation.send<{ number: string }>(
            url + "/refund",
            {
              id: credit.id,
              rowVersion: credit.rowVersion,
              bankAccountId: fields.get("bankAccountId"),
              amount: value,
              postingDate,
              description,
            },
          );
          setNotice(result.number + " / " + t("크레딧을 환불했습니다."));
        }
      } else return;
      setSource("");
      setInvoice("");
      setQuantity("");
      setDirty(false);
      remote.reload();
    });
  }
  return (
    <>
      <GridPanel title="매출채권 대사">
        <dl className="creditTotals">
          {(
            [
              ["청구 미수 합계", data.receivableTotal],
              ["미처리 크레딧", data.creditTotal],
              ["순매출채권", data.netReceivable],
              ["원장 매출채권", data.ledgerReceivable],
              ["대사 차이", data.reconciliationDifference],
            ] as const
          ).map(([label, value]) => (
            <div key={label}>
              <dt>{t(label)}</dt>
              <dd>{amount(value)}</dd>
            </div>
          ))}
        </dl>
      </GridPanel>
      {notice && <p role="status">{t(notice)}</p>}
      <GridPanel title="매출 크레딧">
        <div className="creditContent">
          {data.credits.length ? (
            <Table
              headers={[
                "크레딧 번호",
                "원반품",
                "원청구",
                "거래처",
                "크레딧 수량",
                "발행액",
                "배부액",
                "환불액",
                "크레딧 잔액",
              ]}
            >
              {data.credits.map((row) => (
                <tr key={row.id}>
                  <td>
                    <ActionButton
                      aria-pressed={selected === row.id}
                      onClick={() => choose("allocate", row.id)}
                    >
                      {row.number}
                    </ActionButton>
                  </td>
                  <td>{row.returnNumber}</td>
                  <td>{row.invoiceNumber}</td>
                  <td>{row.customer}</td>
                  <td className="financeAmount">{row.quantity}</td>
                  {[row.amount, row.allocated, row.refunded, row.balance].map(
                    (value, index) => (
                      <td key={index} className="financeAmount">
                        {amount(value)}
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </Table>
          ) : (
            <p>{t("발행한 크레딧이 없습니다.")}</p>
          )}
          <div className="inboxActions">
            <ActionButton
              aria-pressed={action === "issue"}
              onClick={() => choose("issue")}
            >
              {t("크레딧 발행")}
            </ActionButton>
            <ActionButton
              aria-pressed={action === "allocate"}
              disabled={!credit}
              onClick={() => choose("allocate")}
            >
              {t("배부")}
            </ActionButton>
            <ActionButton
              aria-pressed={action === "refund"}
              disabled={!credit}
              onClick={() => choose("refund")}
            >
              {t("환불")}
            </ActionButton>
          </div>
        </div>
      </GridPanel>
      <GridPanel
        title={
          action === "issue"
            ? "반품 크레딧 발행"
            : action === "allocate"
              ? "크레딧 배부"
              : "크레딧 환불"
        }
      >
        <form
          className="financeForm creditContent"
          key={action + "/" + selected}
          onSubmit={submit}
          onChange={() => {
            setDirty(true);
            setNotice("");
          }}
        >
          {action === "issue" ? (
            <>
              {data.sources.length ? (
                <>
                  <label className="workField">
                    {t("원반품 / 원청구")}
                    <select
                      required
                      value={sourceId}
                      onChange={(event) => setSource(event.target.value)}
                    >
                      <option value="">{t("반품 증빙 선택")}</option>
                      {data.sources.map((row) => (
                        <option key={row.id} value={row.id}>
                          {row.returnNumber} / {row.invoiceNumber} /{" "}
                          {row.itemCode} / {row.itemName}
                        </option>
                      ))}
                    </select>
                  </label>
                  {source && (
                    <p>
                      {source.customer} /{" "}
                      {formatMessage(
                        t("발행 가능 수량 {0} / 원청구 단가 {1}원"),
                        [source.remainingQuantity, amount(source.unitPrice)],
                      )}
                    </p>
                  )}
                  <TextField
                    type="number"
                    min="1"
                    max={source?.remainingQuantity}
                    step="1"
                    required
                    label="크레딧 수량"
                    value={quantity}
                    onChange={(event) => setQuantity(event.target.value)}
                  />
                  {issueAmount && (
                    <p>
                      {t("발행 예정액")} / {issueAmount}
                    </p>
                  )}
                </>
              ) : (
                <p>{t("크레딧을 발행할 청구 반품이 없습니다.")}</p>
              )}
            </>
          ) : (
            credit && (
              <>
                <p>
                  {credit.number} / {credit.returnNumber} /{" "}
                  {credit.invoiceNumber} / {credit.customer} /{" "}
                  {t("크레딧 잔액")} {amount(credit.balance)}
                </p>
                {action === "allocate" ? (
                  <label className="workField">
                    {t("배부 대상 청구")}
                    <select
                      required
                      value={invoiceId}
                      onChange={(event) => setInvoice(event.target.value)}
                    >
                      <option value="">{t("청구 선택")}</option>
                      {invoices.map((row) => (
                        <option key={row.id} value={row.id}>
                          {row.number} / {row.reference} / {amount(row.balance)}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label className="workField">
                    {t("환불 은행 계정")}
                    <select required name="bankAccountId" defaultValue="">
                      <option value="">{t("은행 계정 선택")}</option>
                      {data.banks.map((row) => (
                        <option key={row.id} value={row.id}>
                          {row.code} / {row.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <TextField
                  inputMode="numeric"
                  name="amount"
                  pattern="[1-9][0-9]*"
                  required
                  label={action === "allocate" ? "배부 금액" : "환불 금액"}
                />
              </>
            )
          )}
          {(action === "issue" ? data.sources.length > 0 : Boolean(credit)) && (
            <>
              <TextField
                type="date"
                min={minimum}
                name="postingDate"
                defaultValue={today()}
                required
                label="전기일"
              />
              {action !== "allocate" && (
                <TextField
                  name="description"
                  required
                  maxLength={200}
                  label={action === "issue" ? "발행 사유" : "환불 사유"}
                />
              )}
              <div className="inboxActions">
                <ActionButton
                  primary
                  type="submit"
                  pending={mutation.busy}
                  disabled={
                    action === "issue"
                      ? !source
                      : !credit ||
                        BigInt(credit.balance) === 0n ||
                        (action === "allocate" ? !invoice : !data.banks.length)
                  }
                >
                  {t(
                    action === "issue"
                      ? "크레딧 발행 확정"
                      : action === "allocate"
                        ? "크레딧 배부 확정"
                        : "크레딧 환불 확정",
                  )}
                </ActionButton>
              </div>
            </>
          )}
          {mutation.error && (
            <p role="alert" className="inboxError">
              {t(mutation.error)}
            </p>
          )}
        </form>
      </GridPanel>
    </>
  );
}
