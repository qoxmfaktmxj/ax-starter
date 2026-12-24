"use client";

import {
  useLanguage,
  formatMessage,
} from "@/packages/ui/i18n/LanguageProvider";

import { useState } from "react";
import {
  financeMoney,
  type FinanceAccount,
  type FinanceOpenItem,
  type FinanceOpenItems,
  type FinanceReceipt,
  type FinanceReceipts,
  type FinanceSettlement,
} from "@/packages/contracts/finance";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import { FetchState, useMutation } from "../PageShell";
import { Pages } from "@/packages/ui/workspace/Pages";
import {
  useDraftGuard,
  useSessionExpiry,
  useGuardedNavigation,
} from "../NavigationGuard";
import { amount, api, Table, today } from "./controls";

export function PurchaseInvoices({ accounts }: { accounts: FinanceAccount[] }) {
  const { t } = useLanguage();
  const [page, setPage] = useState(1);
  const [receipt, setReceipt] = useState<FinanceReceipt>();
  const [form, setForm] = useState({
    reference: "",
    unitPrice: "",
    accountId: "",
    postingDate: today(),
  });
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState("");
  const request = useGuardedNavigation();
  const unauthorized = useSessionExpiry();
  const remote = useRemote<FinanceReceipts>(
    api + "/receipts?page=" + page,
    unauthorized,
  );
  const { busy, error, run, send, setError } = useMutation();
  const purchaseAccounts = accounts.filter(
    ({ active, type, code, inventoryControlled, isBank }) =>
      active &&
      !inventoryControlled &&
      !isBank &&
      ["ASSET", "EXPENSE"].includes(type) &&
      !["1010", "1100"].includes(code),
  );
  const update = (fields: Partial<typeof form>) => {
    setForm({ ...form, ...fields });
    setDirty(true);
    setNotice("");
  };

  async function save() {
    if (!receipt || receipt.valuationStatus === "WAITING") return false;
    const saved = await run(() =>
      send<{ number: string }>(api + "/purchase-invoices", {
        ...form,
        accountId:
          receipt.valuationStatus === "LEGACY" ? form.accountId : undefined,
        receiptId: receipt.id,
      }),
    );
    if (!saved) return false;
    setReceipt(undefined);
    setDirty(false);
    setNotice(
      formatMessage(t("{0} 매입 청구를 전기했습니다."), [saved.number]),
    );
    setPage(1);
    remote.reload();
    return true;
  }

  useDraftGuard({
    dirty,
    busy,
    save,
    recovery: JSON.stringify({ ...form, receiptId: receipt?.id }, null, 2),
  });
  const total =
    receipt && financeMoney.safeParse(form.unitPrice).success
      ? (BigInt(form.unitPrice) * BigInt(receipt.quantity)).toString()
      : undefined;
  const minimumDate = receipt
    ? [receipt.valuationDate ?? "", receipt.receivedDate].sort().at(-1)
    : undefined;
  const valuationLabels = {
    LEGACY: "수량 관리",
    WAITING: "평가 대기",
    VALUED: "평가 완료",
  } as const;
  return (
    <>
      {notice && <p role="status">{notice}</p>}
      <GridLayout>
        <GridPanel title="미청구 입고">
          {!remote.data ? (
            <FetchState {...remote} />
          ) : remote.data.rows.length ? (
            <>
              <Table
                headers={[
                  "발주번호",
                  "공급사",
                  "품목",
                  "입고수량",
                  "입고일",
                  "재고평가",
                ]}
              >
                {remote.data.rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <ActionButton
                        aria-pressed={row.id === receipt?.id}
                        aria-label={formatMessage(t("{0} {1} {2}개 선택"), [
                          row.orderNumber,
                          row.itemName,
                          row.quantity,
                        ])}
                        onClick={() =>
                          request(() => {
                            setReceipt(row);
                            setForm({
                              reference: "",
                              unitPrice: "",
                              accountId: "",
                              postingDate: [
                                row.receivedDate,
                                row.valuationDate ?? "",
                                today(),
                              ]
                                .sort()
                                .at(-1)!,
                            });
                            setError("");
                            setNotice("");
                            setDirty(false);
                          })
                        }
                      >
                        {row.orderNumber}
                      </ActionButton>
                    </td>
                    <td>{row.supplier}</td>
                    <td>{row.itemName}</td>
                    <td>{row.quantity}</td>
                    <td>{row.receivedDate}</td>
                    <td>{t(valuationLabels[row.valuationStatus])}</td>
                  </tr>
                ))}
              </Table>
            </>
          ) : (
            <p>{t("청구할 입고 내역이 없습니다.")}</p>
          )}
          {remote.data && (
            <Pages
              page={page}
              hasNext={remote.data.hasNext}
              change={(next) =>
                request(() => {
                  setPage(next);
                  setReceipt(undefined);
                  setDirty(false);
                })
              }
            />
          )}
        </GridPanel>
        <GridPanel title="매입 청구 등록">
          {receipt && remote.status !== 403 ? (
            receipt.valuationStatus === "WAITING" ? (
              <p>{t("이 조직의 구매 입고를 재고평가에 먼저 반영하세요.")}</p>
            ) : (
              <form
                className="financeForm"
                onSubmit={(event) => {
                  event.preventDefault();
                  void save();
                }}
              >
                <p>
                  {receipt.supplier} / {receipt.itemName} / {t("입고수량")}{" "}
                  {receipt.quantity}
                </p>
                <TextField
                  label="공급사 청구번호"
                  value={form.reference}
                  maxLength={100}
                  required
                  readOnly={busy}
                  onChange={(event) =>
                    update({ reference: event.target.value })
                  }
                />
                <TextField
                  label="청구일"
                  type="date"
                  value={form.postingDate}
                  min={minimumDate}
                  required
                  readOnly={busy}
                  onChange={(event) =>
                    update({ postingDate: event.target.value })
                  }
                />
                <TextField
                  label="단가 (원)"
                  value={form.unitPrice}
                  pattern="[1-9][0-9]{0,15}"
                  inputMode="numeric"
                  maxLength={16}
                  required
                  readOnly={busy}
                  onChange={(event) =>
                    update({ unitPrice: event.target.value })
                  }
                />
                {receipt.valuationStatus === "LEGACY" ? (
                  <label className="workField">
                    {t("자산/비용 계정")}
                    <select
                      required
                      value={form.accountId}
                      disabled={busy}
                      onChange={(event) =>
                        update({ accountId: event.target.value })
                      }
                    >
                      <option value="">{t("선택")}</option>
                      {purchaseAccounts.map((account) => (
                        <option value={account.id} key={account.id}>
                          {account.code} {account.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <p>
                    {formatMessage(
                      t(
                        "입고 평가액 {0}원 / 청구 금액과의 차이는 가격차이로 전기",
                      ),
                      [amount(receipt.valuationAmount ?? "0")],
                    )}
                  </p>
                )}
                {total && (
                  <p>{formatMessage(t("청구 금액 {0}원"), [amount(total)])}</p>
                )}
                {error && (
                  <p role="alert" className="inboxError">
                    {t(error)}
                  </p>
                )}
                <div>
                  <ActionButton
                    primary
                    type="submit"
                    pending={busy}
                    pendingLabel={t("전기 중")}
                    disabled={!dirty}
                  >
                    {t("청구 전기")}
                  </ActionButton>
                </div>
              </form>
            )
          ) : (
            <p>{t("청구할 입고 내역을 선택하세요.")}</p>
          )}
        </GridPanel>
      </GridLayout>
    </>
  );
}

export function Receivables() {
  const { t } = useLanguage();
  const [page, setPage] = useState(1);
  const [side, setSide] = useState<"" | "AR" | "AP">("");
  const [openOnly, setOpenOnly] = useState(false);
  const [selected, setSelected] = useState<FinanceOpenItem>();
  const [form, setForm] = useState({
    amount: "",
    postingDate: today(),
    description: "",
  });
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState("");
  const request = useGuardedNavigation();
  const unauthorized = useSessionExpiry();
  const query = new URLSearchParams({
    page: String(page),
    openOnly: String(openOnly),
  });
  if (side) query.set("side", side);
  const remote = useRemote<FinanceOpenItems>(
    api + "/open-items?" + query,
    unauthorized,
  );
  const history = useRemote<FinanceSettlement[]>(
    selected ? api + "/settlements?id=" + selected.id : null,
    unauthorized,
  );
  const { busy, error, run, send, setError } = useMutation();
  const action = selected?.side === "AP" ? "지급" : "수납";
  const update = (fields: Partial<typeof form>) => {
    setForm({ ...form, ...fields });
    setDirty(true);
    setNotice("");
  };

  function select(row?: FinanceOpenItem) {
    setSelected(row);
    setForm({
      amount: "",
      postingDate: row && row.postingDate > today() ? row.postingDate : today(),
      description: row
        ? row.reference + " " + t(row.side === "AR" ? "수납" : "지급")
        : "",
    });
    setError("");
    setDirty(false);
    setNotice("");
  }

  async function save() {
    if (!selected) return false;
    const saved = await run(() =>
      send<{ number: string }>(api + "/settlements", {
        id: selected.id,
        rowVersion: selected.rowVersion,
        ...form,
      }),
    );
    if (!saved) return false;
    select({
      ...selected,
      rowVersion: selected.rowVersion + 1,
      balance: (BigInt(selected.balance) - BigInt(form.amount)).toString(),
      paid: (BigInt(selected.paid) + BigInt(form.amount)).toString(),
    });
    setNotice(
      formatMessage(
        t(
          action === "수납"
            ? "{0} 수납 전표를 전기했습니다."
            : "{0} 지급 전표를 전기했습니다.",
        ),
        [saved.number],
      ),
    );
    remote.reload();
    history.reload();
    return true;
  }

  useDraftGuard({
    dirty,
    busy,
    save,
    recovery: JSON.stringify(
      { ...form, 청구번호: selected?.reference },
      null,
      2,
    ),
  });
  return (
    <>
      <div className="inboxActions">
        <label className="workField">
          {t("거래 구분")}
          <select
            value={side}
            onChange={(event) => {
              const value = event.target.value as typeof side;
              request(() => {
                setSide(value);
                setPage(1);
                select();
              });
            }}
          >
            <option value="">{t("전체")}</option>
            <option value="AR">{t("매출채권")}</option>
            <option value="AP">{t("매입채무")}</option>
          </select>
        </label>
        <label className="financeCheckbox">
          <input
            type="checkbox"
            checked={openOnly}
            onChange={(event) => {
              const checked = event.target.checked;
              request(() => {
                setOpenOnly(checked);
                setPage(1);
                select();
              });
            }}
          />{" "}
          {t("미결만")}
        </label>
      </div>
      {notice && <p role="status">{notice}</p>}
      <GridLayout>
        <GridPanel title="채권/채무 (원)">
          {!remote.data ? (
            <FetchState {...remote} />
          ) : remote.data.rows.length ? (
            <>
              <Table
                headers={[
                  "청구번호",
                  "구분",
                  "거래처",
                  "청구일",
                  "청구 금액",
                  "반제액",
                  "크레딧 배부액",
                  "잔액",
                ]}
              >
                {remote.data.rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <ActionButton
                        aria-pressed={selected?.id === row.id}
                        onClick={() => request(() => select(row))}
                      >
                        {row.reference}
                      </ActionButton>
                    </td>
                    <td>{t(row.side === "AR" ? "채권" : "채무")}</td>
                    <td>{row.partyName}</td>
                    <td>{row.postingDate}</td>
                    <td className="financeAmount">{amount(row.amount)}</td>
                    <td className="financeAmount">{amount(row.paid)}</td>
                    <td className="financeAmount">{amount(row.credited)}</td>
                    <td className="financeAmount">{amount(row.balance)}</td>
                  </tr>
                ))}
              </Table>
            </>
          ) : (
            <p>{t("조회 조건에 맞는 청구가 없습니다.")}</p>
          )}
          {remote.data && (
            <Pages
              page={page}
              hasNext={remote.data.hasNext}
              change={(next) =>
                request(() => {
                  setPage(next);
                  select();
                })
              }
            />
          )}
        </GridPanel>
        <GridPanel title="수납/지급">
          {selected && remote.status !== 403 ? (
            <>
              <p>
                {selected.reference} / {selected.partyName} / {t("청구 전표")}{" "}
                {selected.number}
              </p>
              <p>
                {formatMessage(t("미결 잔액 {0}원"), [
                  amount(selected.balance),
                ])}
              </p>
              {selected.balance !== "0" && (
                <form
                  className="financeForm"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void save();
                  }}
                >
                  <TextField
                    label={action + "일"}
                    type="date"
                    min={selected.postingDate}
                    value={form.postingDate}
                    required
                    readOnly={busy}
                    onChange={(event) =>
                      update({ postingDate: event.target.value })
                    }
                  />
                  <TextField
                    label={action + " 금액 (원)"}
                    value={form.amount}
                    pattern="[1-9][0-9]{0,15}"
                    inputMode="numeric"
                    maxLength={16}
                    required
                    readOnly={busy}
                    onChange={(event) => update({ amount: event.target.value })}
                  />
                  <TextField
                    label="적요"
                    value={form.description}
                    maxLength={200}
                    required
                    readOnly={busy}
                    onChange={(event) =>
                      update({ description: event.target.value })
                    }
                  />
                  {error && (
                    <p role="alert" className="inboxError">
                      {t(error)}
                    </p>
                  )}
                  <div>
                    <ActionButton
                      primary
                      type="submit"
                      pending={busy}
                      pendingLabel={t("전기 중")}
                      disabled={!dirty}
                    >
                      {t(action + " 전기")}
                    </ActionButton>
                  </div>
                </form>
              )}
              {!history.data ? (
                <FetchState {...history} />
              ) : (
                history.data.length > 0 && (
                  <Table headers={["전표번호", "전기일", "적요", "금액 (원)"]}>
                    {history.data.map((row) => (
                      <tr key={row.id}>
                        <td>{row.number}</td>
                        <td>{row.postingDate}</td>
                        <td>{row.description}</td>
                        <td className="financeAmount">{amount(row.amount)}</td>
                      </tr>
                    ))}
                  </Table>
                )
              )}
            </>
          ) : (
            <p>{t("수납 또는 지급할 청구를 선택하세요.")}</p>
          )}
        </GridPanel>
      </GridLayout>
    </>
  );
}
