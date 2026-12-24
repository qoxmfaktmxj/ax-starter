"use client";

import { useState } from "react";
import type {
  FinanceAccount,
  FinanceBankCandidates,
  FinanceBankDirection,
  FinanceBankWorkspace,
} from "@/packages/contracts/finance";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  SearchPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import {
  useDraftGuard,
  useSessionExpiry,
  useGuardedNavigation,
} from "../NavigationGuard";
import { FetchState, useMutation } from "../PageShell";
import { Pages } from "@/packages/ui/workspace/Pages";
import { amount, api, Table, today } from "./controls";

const bankApi = api + "/bank";
const directionLabels = { DEPOSIT: "입금", WITHDRAWAL: "출금" } as const;
const initialForm = (date: string) => ({
  transactionDate: date,
  reference: "",
  direction: "DEPOSIT" as FinanceBankDirection,
  amount: "",
});

export function BankReconciliation({
  accounts,
}: {
  accounts: FinanceAccount[];
}) {
  const { t } = useLanguage();
  const bankAccounts = accounts.filter(({ isBank }) => isBank);
  const [filters, setFilters] = useState(() => ({
    accountId:
      (bankAccounts.find(({ active }) => active) ?? bankAccounts[0])?.id ?? "",
    from: today().slice(0, 7) + "-01",
    to: today(),
  }));
  const [query, setQuery] = useState(filters);
  const [form, setForm] = useState(() => initialForm(filters.to));
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState("");
  const [page, setPage] = useState(1);
  const [candidatePage, setCandidatePage] = useState(1);
  const [selectedId, setSelectedId] = useState("");
  const unauthorized = useSessionExpiry();
  const navigate = useGuardedNavigation();
  const { busy, error, run, send, setError } = useMutation();
  const remote = useRemote<FinanceBankWorkspace>(
    query.accountId
      ? bankApi + "?" + new URLSearchParams({ ...query, page: String(page) })
      : null,
    unauthorized,
  );
  const selected = remote.data?.rows.find((row) => row.id === selectedId);
  const candidates = useRemote<FinanceBankCandidates>(
    selected && !selected.ledgerId
      ? bankApi +
          "/match?" +
          new URLSearchParams({ id: selected.id, page: String(candidatePage) })
      : null,
    unauthorized,
  );
  const bankAccount = bankAccounts.find(({ id }) => id === query.accountId);

  function update(fields: Partial<typeof form>) {
    setForm({ ...form, ...fields });
    setDirty(true);
    setNotice("");
  }

  async function save() {
    if (!bankAccount?.active) return false;
    setNotice("");
    const saved = await run(() =>
      send<{ id: string }>(bankApi, { ...form, accountId: bankAccount.id }),
    );
    if (!saved) return false;
    setForm(initialForm(query.to));
    setDirty(false);
    setPage(1);
    setSelectedId("");
    setNotice("은행 거래를 등록했습니다.");
    remote.reload();
    return true;
  }

  function match(ledgerId: string) {
    if (!selected || selected.ledgerId) return;
    const { id, rowVersion } = selected;
    navigate(async () => {
      setNotice("");
      const matched = await run(() =>
        send(bankApi + "/match", { id, rowVersion, ledgerId }),
      );
      if (!matched) return;
      setNotice("은행 거래와 원장 행을 대사했습니다.");
      setDirty(false);
      setForm(initialForm(query.to));
      remote.reload();
    });
  }

  useDraftGuard({
    dirty,
    busy,
    save,
    recovery: JSON.stringify({ ...form, accountId: query.accountId }, null, 2),
  });
  const data = remote.data;
  if (!bankAccounts.length)
    return (
      <GridPanel title="은행 대사">
        <p>{t("계정과목에서 자산 계정을 은행 계정으로 지정하세요.")}</p>
      </GridPanel>
    );

  return (
    <>
      <SearchPanel
        aria-label={t("은행 대사 조회")}
        disabled={busy}
        onSubmit={(event) => {
          event.preventDefault();
          navigate(() => {
            setQuery(filters);
            setPage(1);
            setSelectedId("");
            setCandidatePage(1);
            setDirty(false);
            setNotice("");
            setError("");
            setForm(initialForm(filters.to));
            remote.reload();
          });
        }}
      >
        <label className="workField">
          {t("은행 계정")}
          <select
            value={filters.accountId}
            onChange={(event) =>
              setFilters({ ...filters, accountId: event.target.value })
            }
          >
            {bankAccounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.code} {account.name}
              </option>
            ))}
          </select>
        </label>
        <TextField
          label="시작일"
          type="date"
          required
          max={filters.to}
          value={filters.from}
          onChange={(event) =>
            setFilters({ ...filters, from: event.target.value })
          }
        />
        <TextField
          label="종료일"
          type="date"
          required
          min={filters.from}
          value={filters.to}
          onChange={(event) =>
            setFilters({ ...filters, to: event.target.value })
          }
        />
      </SearchPanel>
      {error && (
        <p role="alert" className="inboxError">
          {t(error)}
        </p>
      )}
      {notice && <p role="status">{t(notice)}</p>}
      {!data ? (
        <FetchState {...remote} />
      ) : (
        <>
          <GridPanel title="미대사 잔액 (원)">
            <p>
              {formatMessage(t("{0} 현재"), [query.to])} / {bankAccount?.code}{" "}
              {bankAccount?.name}
            </p>
            <Table headers={["구분", "미대사 건수", "입금", "출금", "순액"]}>
              {(
                [
                  ["은행 거래", data.bankUnmatched],
                  ["원장 행", data.ledgerUnmatched],
                ] as const
              ).map(([label, summary]) => (
                <tr key={label}>
                  <th scope="row">{t(label)}</th>
                  <td className="financeAmount">{summary.count}</td>
                  <td className="financeAmount">{amount(summary.deposit)}</td>
                  <td className="financeAmount">
                    {amount(summary.withdrawal)}
                  </td>
                  <td className="financeAmount">{amount(summary.net)}</td>
                </tr>
              ))}
              <tr className="financeTotal">
                <th scope="row" colSpan={4}>
                  {t("미대사 순차이")}
                </th>
                <td className="financeAmount">{amount(data.difference)}</td>
              </tr>
              <tr>
                <th scope="row" colSpan={4}>
                  {t("은행 계정 원장 잔액")}
                </th>
                <td className="financeAmount">{amount(data.ledgerBalance)}</td>
              </tr>
            </Table>
          </GridPanel>
          <GridLayout>
            <GridPanel title="은행 거래 목록">
              {data.rows.length ? (
                <Table
                  headers={[
                    "참조번호",
                    "거래일",
                    "입출금",
                    "금액 (원)",
                    "대사 상태",
                  ]}
                >
                  {data.rows.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <ActionButton
                          aria-pressed={selectedId === row.id}
                          disabled={busy}
                          onClick={() => {
                            setSelectedId(row.id);
                            setCandidatePage(1);
                            setNotice("");
                            setError("");
                          }}
                        >
                          {row.reference}
                        </ActionButton>
                      </td>
                      <td>{row.transactionDate}</td>
                      <td>{t(directionLabels[row.direction])}</td>
                      <td className="financeAmount">{amount(row.amount)}</td>
                      <td>
                        {t(
                          row.postingDate
                            ? row.postingDate <= query.to
                              ? "대사 완료"
                              : "기준일 이후 대사"
                            : "미대사",
                        )}
                      </td>
                    </tr>
                  ))}
                </Table>
              ) : (
                <p>{t("조회 조건에 맞는 은행 거래가 없습니다.")}</p>
              )}
              <Pages
                page={page}
                hasNext={data.hasNext}
                change={(next) => {
                  setSelectedId("");
                  setPage(next);
                }}
              />
            </GridPanel>
            <GridPanel title="은행 거래 등록">
              <p>
                {bankAccount?.code} {bankAccount?.name}
              </p>
              {bankAccount?.active ? (
                <form
                  className="financeForm"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void save();
                  }}
                >
                  <TextField
                    label="은행 거래일"
                    type="date"
                    required
                    min={query.from}
                    max={query.to}
                    value={form.transactionDate}
                    readOnly={busy}
                    onChange={(event) =>
                      update({ transactionDate: event.target.value })
                    }
                  />
                  <TextField
                    label="참조번호"
                    required
                    maxLength={100}
                    value={form.reference}
                    readOnly={busy}
                    onChange={(event) =>
                      update({ reference: event.target.value })
                    }
                  />
                  <label className="workField">
                    {t("입출금")}
                    <select
                      value={form.direction}
                      disabled={busy}
                      onChange={(event) =>
                        update({
                          direction: event.target.value as FinanceBankDirection,
                        })
                      }
                    >
                      <option value="DEPOSIT">{t("입금")}</option>
                      <option value="WITHDRAWAL">{t("출금")}</option>
                    </select>
                  </label>
                  <TextField
                    label="금액 (원)"
                    required
                    inputMode="numeric"
                    pattern="[1-9][0-9]{0,15}"
                    maxLength={16}
                    value={form.amount}
                    readOnly={busy}
                    onChange={(event) => update({ amount: event.target.value })}
                  />
                  <div>
                    <ActionButton
                      primary
                      type="submit"
                      pending={busy}
                      pendingLabel={t("저장 중")}
                      disabled={!dirty}
                    >
                      {t("은행 거래 저장")}
                    </ActionButton>
                  </div>
                </form>
              ) : (
                <p>{t("사용 중지 계정은 기존 거래만 대사할 수 있습니다.")}</p>
              )}
            </GridPanel>
          </GridLayout>
          <GridPanel title="전기 원장 행 연결">
            {!selected ? (
              <p>{t("대사할 은행 거래를 선택하세요.")}</p>
            ) : (
              <>
                <p>
                  {selected.reference} / {selected.transactionDate} /{" "}
                  {t(directionLabels[selected.direction])}{" "}
                  {amount(selected.amount)}
                </p>
                {selected.ledgerId ? (
                  <p>
                    {t("연결 전표")} {selected.journalNumber} / {t("전기일")}{" "}
                    {selected.postingDate}
                  </p>
                ) : !candidates.data ? (
                  <FetchState {...candidates} />
                ) : (
                  <>
                    {candidates.data.rows.length ? (
                      <Table
                        headers={[
                          "전표번호",
                          "전기일",
                          "분개 순번",
                          "적요",
                          "차변",
                          "대변",
                          "대사",
                        ]}
                      >
                        {candidates.data.rows.map((row) => (
                          <tr key={row.id}>
                            <td>{row.number}</td>
                            <td>{row.postingDate}</td>
                            <td>{row.ordinal}</td>
                            <td>{row.description}</td>
                            <td className="financeAmount">
                              {amount(row.debit)}
                            </td>
                            <td className="financeAmount">
                              {amount(row.credit)}
                            </td>
                            <td>
                              <ActionButton
                                disabled={busy}
                                onClick={() => match(row.id)}
                              >
                                {t("이 원장 행과 대사")}
                              </ActionButton>
                            </td>
                          </tr>
                        ))}
                      </Table>
                    ) : (
                      <p>
                        {t(
                          "계정, 방향, 금액이 일치하는 미대사 원장 행이 없습니다.",
                        )}
                      </p>
                    )}
                    <Pages
                      page={candidatePage}
                      hasNext={candidates.data.hasNext}
                      change={setCandidatePage}
                    />
                  </>
                )}
              </>
            )}
          </GridPanel>
        </>
      )}
    </>
  );
}
