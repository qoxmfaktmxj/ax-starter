"use client";

import {
  useLanguage,
  formatMessage,
} from "@/packages/ui/i18n/LanguageProvider";

import { useState, type FormEvent } from "react";
import {
  financeAccountTypes,
  financeMoney,
  type FinanceAccount,
  type FinanceAccountType,
  type FinanceJournal,
  type FinanceWorkspace,
  type FinanceReports,
  type FinanceLine,
  type FinanceTrialAmounts,
} from "@/packages/contracts/finance";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  SearchPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { FetchState, PageShell, useMutation } from "../PageShell";
import { Pages } from "@/packages/ui/workspace/Pages";
import {
  useDraftGuard,
  useSessionExpiry,
  useGuardedNavigation,
} from "../NavigationGuard";
import { useRemote } from "@/packages/ui/request";
import { clientUuid } from "../clientUuid";
import { amount, api, Table, today } from "./controls";
import { PurchaseInvoices, Receivables } from "./Receivables";
import { FinancialStatements } from "./FinancialStatements";
import { PeriodClose } from "./PeriodClose";
import { BankReconciliation } from "./BankReconciliation";
import { SalesCredits } from "./SalesCredits";
import "./finance.css";

const accountTypes: Record<FinanceAccountType, string> = {
  ASSET: "자산",
  LIABILITY: "부채",
  EQUITY: "자본",
  INCOME: "수익",
  EXPENSE: "비용",
};
type AccountInput = Omit<FinanceAccount, "id" | "rowVersion"> &
  Partial<Pick<FinanceAccount, "id" | "rowVersion">>;
const newAccount = (): AccountInput => ({
  code: "",
  name: "",
  type: "ASSET",
  active: true,
  isBank: false,
});
type EditableLine = FinanceLine & { key: string };
type JournalInput = Omit<FinanceJournal, "id" | "rowVersion" | "lines"> &
  Partial<Pick<FinanceJournal, "id" | "rowVersion">> & {
    lines: EditableLine[];
  };
const newLine = (): EditableLine => ({
  key: clientUuid(),
  accountId: "",
  debit: "",
  credit: "",
});
const newJournal = (): JournalInput => ({
  description: "",
  postingDate: today(),
  status: "DRAFT",
  number: "",
  lines: [newLine(), newLine()],
});
const asJournal = (journal: FinanceJournal): JournalInput => ({
  ...journal,
  lines: journal.lines.map((line) => ({ ...line, key: clientUuid() })),
});

function Accounts({
  data,
  reload,
}: {
  data: FinanceWorkspace;
  reload: () => void;
}) {
  const { t } = useLanguage();
  const [form, setForm] = useState(newAccount);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState("");
  const { busy, error, run, send, setError } = useMutation();
  const request = useGuardedNavigation();
  const update = (fields: Partial<AccountInput>) => {
    setForm((value) => ({ ...value, ...fields }));
    setDirty(true);
    setNotice("");
  };
  async function save() {
    const result = await run(() =>
      send<FinanceAccount>(api + "/accounts", form),
    );
    if (!result) return false;
    setForm(result);
    setNotice("계정과목을 저장했습니다.");
    setDirty(false);
    reload();
    return true;
  }
  useDraftGuard({
    dirty,
    busy,
    save,
    recovery: JSON.stringify(form, null, 2),
  });
  function select(value: AccountInput) {
    request(() => {
      setForm(value);
      setDirty(false);
      setNotice("");
      setError("");
    });
  }
  return (
    <GridLayout>
      <GridPanel title="계정과목 목록">
        <div className="financePanelBody">
          <ActionButton onClick={() => select(newAccount())}>
            {t("새 계정과목")}
          </ActionButton>
          {data.accounts.length ? (
            <Table headers={["계정코드", "계정명", "분류", "사용 상태"]}>
              {data.accounts.map((row) => (
                <tr key={row.id}>
                  <td>
                    <ActionButton
                      className="financeRowSelect"
                      onClick={() => select(row)}
                      aria-pressed={form.id === row.id}
                    >
                      {row.code}
                    </ActionButton>
                  </td>
                  <td>{row.name}</td>
                  <td>
                    {t(row.isBank ? "은행 계정" : accountTypes[row.type])}
                  </td>
                  <td>{t(row.active ? "사용" : "중지")}</td>
                </tr>
              ))}
            </Table>
          ) : (
            <p>{t("등록된 계정과목이 없습니다.")}</p>
          )}
        </div>
      </GridPanel>
      <GridPanel title={form.id ? "계정과목 수정" : "계정과목 등록"}>
        <form
          className="financeForm financePanelBody"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <TextField
            label="계정코드"
            required
            inputMode="numeric"
            pattern="[0-9]{3,12}"
            maxLength={12}
            value={form.code}
            readOnly={!!form.id || busy}
            onChange={(event) => update({ code: event.target.value })}
          />
          <TextField
            label="계정명"
            required
            maxLength={100}
            value={form.name}
            readOnly={busy}
            onChange={(event) => update({ name: event.target.value })}
          />
          <label className="workField">
            {t("분류")}
            <select
              value={form.type}
              disabled={!!form.id || busy}
              onChange={(event) =>
                update({
                  type: event.target.value as FinanceAccountType,
                  isBank: event.target.value === "ASSET" && form.isBank,
                })
              }
            >
              {financeAccountTypes.map((type) => (
                <option key={type} value={type}>
                  {t(accountTypes[type])}
                </option>
              ))}
            </select>
          </label>
          {form.type === "ASSET" && form.code !== "1100" && (
            <label className="financeCheckbox">
              <input
                type="checkbox"
                checked={form.isBank}
                disabled={
                  busy ||
                  data.accounts.some((row) => row.id === form.id && row.isBank)
                }
                onChange={(event) => update({ isBank: event.target.checked })}
              />
              {t("은행 계정")}
            </label>
          )}
          <label className="financeCheckbox">
            <input
              type="checkbox"
              disabled={busy}
              checked={form.active}
              onChange={(event) => update({ active: event.target.checked })}
            />{" "}
            {t("사용")}
          </label>
          {error && (
            <p role="alert" className="inboxError">
              {t(error)}
            </p>
          )}
          {notice && <p role="status">{t(notice)}</p>}
          <div>
            <ActionButton
              primary
              type="submit"
              pending={busy}
              pendingLabel={t("저장 중")}
              disabled={!dirty}
            >
              {t("저장")}
            </ActionButton>
          </div>
        </form>
      </GridPanel>
    </GridLayout>
  );
}

function Journals({
  data,
  reload,
  page,
  changePage,
}: {
  data: FinanceWorkspace;
  reload: () => void;
  page: number;
  changePage: (page: number) => void;
}) {
  const { t } = useLanguage();
  const [form, setForm] = useState(newJournal);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState("");
  const { busy, error, run, send, setError } = useMutation();
  const request = useGuardedNavigation();
  const editable = form.status === "DRAFT";
  const active = data.accounts.filter(
    (account) =>
      account.active &&
      !account.inventoryControlled &&
      !["1100", "2100"].includes(account.code),
  );
  const update = (fields: Partial<JournalInput>) => {
    setForm((value) => ({ ...value, ...fields }));
    setDirty(true);
    setNotice("");
  };
  function updateLine(key: string, fields: Partial<FinanceLine>) {
    update({
      lines: form.lines.map((line) =>
        line.key === key ? { ...line, ...fields } : line,
      ),
    });
  }
  function select(value: JournalInput) {
    request(() => {
      setForm(value);
      setDirty(false);
      setNotice("");
      setError("");
    });
  }
  async function save() {
    const { id, rowVersion, description, postingDate } = form;
    const lines = form.lines.map(({ accountId, debit, credit }) => ({
      accountId,
      debit: debit || "0",
      credit: credit || "0",
    }));
    if (
      lines.some(
        (line) =>
          !line.accountId ||
          [line.debit, line.credit].some(
            (value) => !financeMoney.safeParse(value).success,
          ),
      )
    ) {
      setError("분개 행의 계정과 금액을 확인하세요.");
      return false;
    }
    const result = await run(() =>
      send<FinanceJournal>(api + "/journals", {
        id,
        rowVersion,
        description,
        postingDate,
        lines,
      }),
    );
    if (!result) return false;
    setForm(asJournal(result));
    setNotice("전표 초안을 저장했습니다.");
    setDirty(false);
    changePage(1);
    reload();
    return true;
  }
  async function post() {
    const { id, rowVersion } = form;
    if (!id || !rowVersion || dirty || !editable) return;
    const result = await run(() =>
      send<FinanceJournal>(api + "/post", { id, rowVersion }),
    );
    if (!result) return;
    setForm(asJournal(result));
    setNotice("전표를 원장에 전기했습니다.");
    reload();
  }
  useDraftGuard({
    dirty,
    busy,
    save,
    recovery: JSON.stringify(form, null, 2),
  });
  const totals = form.lines.reduce(
    (total, line) => ({
      debit: total.debit + (/^\d+$/.test(line.debit) ? BigInt(line.debit) : 0n),
      credit:
        total.credit + (/^\d+$/.test(line.credit) ? BigInt(line.credit) : 0n),
    }),
    { debit: 0n, credit: 0n },
  );
  return (
    <GridLayout>
      <GridPanel title="전표 목록">
        <div className="financePanelBody">
          <ActionButton onClick={() => select(newJournal())}>
            {t("새 전표")}
          </ActionButton>
          {data.journals.length ? (
            <Table headers={["전표번호", "전기일", "적요", "상태"]}>
              {data.journals.map((row) => (
                <tr key={row.id}>
                  <td>
                    <ActionButton
                      className="financeRowSelect"
                      onClick={() => select(asJournal(row))}
                      aria-pressed={form.id === row.id}
                    >
                      {row.number}
                    </ActionButton>
                  </td>
                  <td>{row.postingDate}</td>
                  <td>{row.description}</td>
                  <td>{t(row.status === "POSTED" ? "전기 완료" : "초안")}</td>
                </tr>
              ))}
            </Table>
          ) : (
            <p>{t("등록된 전표가 없습니다.")}</p>
          )}
          <Pages page={page} hasNext={data.hasNext} change={changePage} />
        </div>
      </GridPanel>
      <GridPanel title={form.number || "새 전표 작성"}>
        <form
          className="financeForm financePanelBody"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {!active.length && editable && (
            <p>
              {t("전표를 작성하려면 사용 중인 계정과목을 먼저 등록하세요.")}
            </p>
          )}
          <TextField
            label="전기일"
            type="date"
            required
            value={form.postingDate}
            readOnly={!editable || busy}
            onChange={(event) => update({ postingDate: event.target.value })}
          />
          <TextField
            label="적요"
            required
            maxLength={200}
            value={form.description}
            readOnly={!editable || busy}
            onChange={(event) => update({ description: event.target.value })}
          />
          {form.lines.map((line, index) => {
            const choices = data.accounts.filter(
              (account) =>
                active.includes(account) || account.id === line.accountId,
            );
            return (
              <fieldset
                key={line.key}
                className="financeLine"
                disabled={!editable || busy}
              >
                <legend>{formatMessage(t("분개 {0}"), [index + 1])}</legend>
                <label className="workField">
                  {t("계정과목")}
                  <select
                    value={line.accountId}
                    required
                    onChange={(event) =>
                      updateLine(line.key, { accountId: event.target.value })
                    }
                  >
                    <option value="">{t("선택")}</option>
                    {choices.map((account) => (
                      <option value={account.id} key={account.id}>
                        {account.code} {account.name}
                        {account.active ? "" : " (" + t("중지") + ")"}
                      </option>
                    ))}
                  </select>
                </label>
                <TextField
                  label="차변 (원)"
                  inputMode="numeric"
                  maxLength={16}
                  pattern="0|[1-9][0-9]{0,15}"
                  value={line.debit}
                  onChange={(event) =>
                    updateLine(line.key, { debit: event.target.value })
                  }
                />
                <TextField
                  label="대변 (원)"
                  inputMode="numeric"
                  maxLength={16}
                  pattern="0|[1-9][0-9]{0,15}"
                  value={line.credit}
                  onChange={(event) =>
                    updateLine(line.key, { credit: event.target.value })
                  }
                />
                {editable && form.lines.length > 2 && (
                  <ActionButton
                    aria-label={formatMessage(t("분개 {0} 삭제"), [index + 1])}
                    onClick={() =>
                      update({
                        lines: form.lines.filter(
                          (item) => item.key !== line.key,
                        ),
                      })
                    }
                  >
                    {t("삭제")}
                  </ActionButton>
                )}
              </fieldset>
            );
          })}
          <p>
            {formatMessage(t("차변 합계 {0}원 / 대변 합계 {1}원"), [
              totals.debit.toLocaleString("ko-KR"),
              totals.credit.toLocaleString("ko-KR"),
            ])}
          </p>
          {error && (
            <p role="alert" className="inboxError">
              {t(error)}
            </p>
          )}
          {notice && <p role="status">{t(notice)}</p>}
          {editable && (
            <div className="inboxActions">
              <ActionButton
                disabled={busy || form.lines.length >= 100}
                onClick={() => update({ lines: [...form.lines, newLine()] })}
              >
                {t("분개 행 추가")}
              </ActionButton>
              <ActionButton
                primary
                type="submit"
                pending={busy}
                pendingLabel={t("처리 중")}
                disabled={!dirty || !active.length}
              >
                {t("초안 저장")}
              </ActionButton>
              <ActionButton
                onClick={() => void post()}
                disabled={!form.id || dirty || busy}
              >
                {t("전기")}
              </ActionButton>
            </div>
          )}
        </form>
      </GridPanel>
    </GridLayout>
  );
}

const trialColumns: [keyof FinanceTrialAmounts, string][] = [
  ["openingDebit", "기초 차변"],
  ["openingCredit", "기초 대변"],
  ["debit", "당기 차변"],
  ["credit", "당기 대변"],
  ["closingDebit", "기말 차변"],
  ["closingCredit", "기말 대변"],
];

function Reports({
  accounts,
  statements,
  month,
}: {
  accounts: FinanceAccount[];
  statements: boolean;
  month?: string;
}) {
  const { t } = useLanguage();
  const [filters, setFilters] = useState(() => {
    const start = month ? month + "-01" : today().slice(0, 4) + "-01-01";
    const last = new Date(start + "T00:00:00.000Z");
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    return {
      from: start,
      to: month ? last.toISOString().slice(0, 10) : today(),
      accountId: "",
    };
  });
  const [query, setQuery] = useState(filters);
  const [page, setPage] = useState(1);
  const unauthorized = useSessionExpiry();
  const search = new URLSearchParams({
    from: query.from,
    to: query.to,
    page: String(page),
  });
  if (query.accountId) search.set("accountId", query.accountId);
  const report = useRemote<FinanceReports>(
    api + "/reports?" + search,
    unauthorized,
  );
  const data = report.data;
  function reload(event: FormEvent) {
    event.preventDefault();
    setPage(1);
    setQuery(filters);
    report.reload();
  }
  return (
    <>
      <SearchPanel aria-label={t("회계 보고서 조회")} onSubmit={reload}>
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
        {!statements && (
          <label className="workField">
            {t("원장 계정")}
            <select
              value={filters.accountId}
              onChange={(event) =>
                setFilters({ ...filters, accountId: event.target.value })
              }
            >
              <option value="">{t("전체")}</option>
              {accounts.map((account) => (
                <option value={account.id} key={account.id}>
                  {account.code} {account.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </SearchPanel>
      {!data ? (
        <FetchState {...report} />
      ) : statements ? (
        <FinancialStatements
          data={data.statements}
          from={query.from}
          to={query.to}
        />
      ) : (
        <>
          <GridPanel title="총계정원장 (원)">
            {data.ledger.length ? (
              <Table
                headers={[
                  "전기일",
                  "전표번호",
                  "계정코드",
                  "계정명",
                  "적요",
                  "차변",
                  "대변",
                ]}
              >
                {data.ledger.map((row) => (
                  <tr key={row.id}>
                    <td>{row.postingDate}</td>
                    <td>{row.number}</td>
                    <td>{row.accountCode}</td>
                    <td>{row.accountName}</td>
                    <td>{row.description}</td>
                    <td className="financeAmount">{amount(row.debit)}</td>
                    <td className="financeAmount">{amount(row.credit)}</td>
                  </tr>
                ))}
              </Table>
            ) : (
              <p>{t("조회 조건에 맞는 원장이 없습니다.")}</p>
            )}
            <Pages page={page} hasNext={data.hasNext} change={setPage} />
          </GridPanel>
          <GridPanel title="합계잔액시산표 (원)">
            {data.trial.length ? (
              <Table
                headers={[
                  "계정코드",
                  "계정명",
                  ...trialColumns.map(([, title]) => title),
                ]}
              >
                {data.trial.map((row) => (
                  <tr key={row.id}>
                    <td>{row.code}</td>
                    <td>{row.name}</td>
                    {trialColumns.map(([key]) => (
                      <td className="financeAmount" key={key}>
                        {amount(row[key])}
                      </td>
                    ))}
                  </tr>
                ))}
                <tr>
                  <th scope="row" colSpan={2}>
                    {t("합계")}
                  </th>
                  {trialColumns.map(([key]) => (
                    <td className="financeAmount" key={key}>
                      {amount(data.totals[key])}
                    </td>
                  ))}
                </tr>
              </Table>
            ) : (
              <p>{t("종료일까지 전기한 내역이 없습니다.")}</p>
            )}
          </GridPanel>
        </>
      )}
    </>
  );
}

function Finance() {
  const { t } = useLanguage();
  const [view, setView] = useState<
    | "accounts"
    | "journals"
    | "reports"
    | "statements"
    | "period"
    | "bank"
    | "purchase"
    | "settlements"
    | "credits"
  >("journals");
  const [page, setPage] = useState(1);
  const [period, setPeriod] = useState<string>();
  const [cached, setCached] = useState<FinanceWorkspace>();
  const request = useGuardedNavigation();
  const unauthorized = useSessionExpiry();
  const remote = useRemote<FinanceWorkspace>(
    api + "?page=" + page,
    unauthorized,
  );
  if (remote.data && remote.data !== cached) setCached(remote.data);
  const current = remote.status === 403 ? undefined : (remote.data ?? cached);
  return (
    <>
      <nav
        className="inboxActions financeNavigation"
        aria-label={t("재무회계 업무")}
      >
        <ActionButton
          aria-pressed={view === "accounts"}
          onClick={() => request(() => setView("accounts"))}
        >
          {t("계정과목")}
        </ActionButton>
        <ActionButton
          aria-pressed={view === "journals"}
          onClick={() => request(() => setView("journals"))}
        >
          {t("전표")}
        </ActionButton>
        <ActionButton
          aria-pressed={view === "purchase"}
          onClick={() => request(() => setView("purchase"))}
        >
          {t("매입 청구")}
        </ActionButton>
        <ActionButton
          aria-pressed={view === "settlements"}
          onClick={() => request(() => setView("settlements"))}
        >
          {t("채권/채무")}
        </ActionButton>
        {current && (
          <ActionButton
            aria-pressed={view === "credits"}
            onClick={() => request(() => setView("credits"))}
          >
            {t("매출 크레딧")}
          </ActionButton>
        )}
        <ActionButton
          aria-pressed={view === "reports"}
          onClick={() => request(() => setView("reports"))}
        >
          {t("원장/시산표")}
        </ActionButton>
        <ActionButton
          aria-pressed={view === "statements"}
          onClick={() => request(() => setView("statements"))}
        >
          {t("재무제표")}
        </ActionButton>
        <ActionButton
          aria-pressed={view === "bank"}
          onClick={() => request(() => setView("bank"))}
        >
          {t("은행 대사")}
        </ActionButton>
        <ActionButton
          aria-pressed={view === "period"}
          onClick={() => request(() => setView("period"))}
        >
          {t("회계 마감")}
        </ActionButton>
      </nav>
      {!remote.data && <FetchState {...remote} />}
      {current && view === "accounts" && (
        <Accounts data={current} reload={remote.reload} />
      )}
      {current && view === "journals" && (
        <Journals
          data={current}
          reload={remote.reload}
          page={page}
          changePage={setPage}
        />
      )}
      {current && (view === "reports" || view === "statements") && (
        <Reports
          accounts={current.accounts}
          statements={view === "statements"}
          month={period}
        />
      )}
      {current && view === "period" && (
        <PeriodClose
          viewReports={(month) => {
            setPeriod(month);
            setView("reports");
          }}
        />
      )}
      {current && view === "purchase" && (
        <PurchaseInvoices accounts={current.accounts} />
      )}
      {current && view === "settlements" && <Receivables />}
      {current && view === "credits" && <SalesCredits />}
      {current && view === "bank" && (
        <BankReconciliation accounts={current.accounts} />
      )}
    </>
  );
}

export default function Page() {
  return (
    <PageShell
      title="재무회계"
      currentHref="/finance"
      permission="finance.manage"
    >
      <Finance />
    </PageShell>
  );
}
