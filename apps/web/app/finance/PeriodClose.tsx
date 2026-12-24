"use client";

import { useState } from "react";
import { financeMonth, type FinancePeriod } from "@/packages/contracts/finance";
import { ConfirmDialog } from "@/packages/ui/ConfirmDialog";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  SearchPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import { useDraftGuard, useSessionExpiry } from "../NavigationGuard";
import { FetchState, useMutation } from "../PageShell";
import { amount, api, Table, today } from "./controls";

const statusTitles = {
  OPEN: "열림",
  REVIEWED: "검토 완료",
  CLOSED: "마감 확정",
} as const;

export function PeriodClose({
  viewReports,
}: {
  viewReports: (month: string) => void;
}) {
  const { t, dateFormat } = useLanguage();
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const [query, setQuery] = useState(month);
  const [notice, setNotice] = useState("");
  const [confirming, setConfirming] = useState(false);
  const unauthorized = useSessionExpiry();
  const { busy, error, run, send, setError } = useMutation();
  const remote = useRemote<FinancePeriod>(
    api + "/periods?month=" + query,
    unauthorized,
  );
  const period = remote.data;
  useDraftGuard({ dirty: false, busy });
  const snapshot = period?.reviewed ?? period?.current;

  async function review() {
    if (!period) return;
    setNotice("");
    const saved = await run(() => send(api + "/periods", { month: query }));
    if (!saved) return;
    setNotice("마감 검토를 기록했습니다.");
    remote.reload();
  }

  async function close() {
    setConfirming(false);
    if (!period?.rowVersion || !period.canClose) return;
    setNotice("");
    const saved = await run(() =>
      send(api + "/periods/close", {
        month: query,
        rowVersion: period.rowVersion,
      }),
    );
    if (!saved) return;
    setNotice("회계기간 마감을 확정했습니다.");
    remote.reload();
  }

  return (
    <>
      <SearchPanel
        aria-label={t("회계기간 조회")}
        disabled={busy}
        onSubmit={(event) => {
          event.preventDefault();
          if (!financeMonth.safeParse(month).success) {
            setError("회계기간을 YYYY-MM 형식으로 선택하세요.");
            return;
          }
          setQuery(month);
          setNotice("");
          setError("");
          remote.reload();
        }}
      >
        <TextField
          label="회계기간"
          type="month"
          value={month}
          required
          disabled={busy}
          onChange={(event) => setMonth(event.target.value)}
        />
      </SearchPanel>
      {error && (
        <p role="alert" className="inboxError">
          {t(error)}
        </p>
      )}
      {notice && <p role="status">{t(notice)}</p>}
      {period && snapshot ? (
        <>
          <GridPanel title="마감 검토">
            <p>
              {period.month} / {t(statusTitles[period.status])} /{" "}
              {t("단일 원화 장부 기준")}
            </p>
            <p>{formatMessage(t("미전기 초안 {0}건"), [period.draftCount])}</p>
            {period.reviewedAt && (
              <p>
                {t("검토자")} {period.reviewedBy} /{" "}
                {dateFormat.format(new Date(period.reviewedAt))}
              </p>
            )}
            {period.closedAt && (
              <p>
                {t("확정자")} {period.closedBy} /{" "}
                {dateFormat.format(new Date(period.closedAt))}
              </p>
            )}
            {period.status !== "CLOSED" && (
              <p>
                {t("확정 후 이 기간의 전표는 저장하거나 전기할 수 없습니다.")}
              </p>
            )}
            <div className="inboxActions">
              {period.status !== "CLOSED" && (
                <>
                  <ActionButton
                    pending={busy}
                    disabled={period.draftCount > 0}
                    onClick={() => void review()}
                  >
                    {t("검토 기록")}
                  </ActionButton>
                  <ActionButton
                    primary
                    disabled={busy || !period.canClose}
                    onClick={() => setConfirming(true)}
                  >
                    {t("마감 확정")}
                  </ActionButton>
                </>
              )}
              <ActionButton
                disabled={busy}
                onClick={() => viewReports(period.month)}
              >
                {t("이 기간 시산표 보기")}
              </ActionButton>
            </div>
            {period.status === "REVIEWED" && !period.canClose && (
              <p>
                {t(
                  "검토자와 다른 업무 계정으로 확정하세요. 검토 후 원장이 바뀌면 다시 검토해야 합니다.",
                )}
              </p>
            )}
          </GridPanel>
          <GridPanel
            title={
              period.reviewed ? "마감 검토 증거 (원)" : "현재 기간 원장 (원)"
            }
          >
            <p>
              {formatMessage(t("전기 전표 {0}건 / 원장 {1}행"), [
                snapshot.journalCount,
                snapshot.ledgerCount,
              ])}
            </p>
            <Table headers={["계정코드", "차변", "대변"]}>
              {snapshot.accounts.map((row) => (
                <tr key={row.code}>
                  <th scope="row">{row.code}</th>
                  <td className="financeAmount">{amount(row.debit)}</td>
                  <td className="financeAmount">{amount(row.credit)}</td>
                </tr>
              ))}
              <tr className="financeTotal">
                <th scope="row">{t("합계")}</th>
                <td className="financeAmount">{amount(snapshot.debit)}</td>
                <td className="financeAmount">{amount(snapshot.credit)}</td>
              </tr>
            </Table>
          </GridPanel>
          <ConfirmDialog
            open={confirming}
            title={formatMessage(t("{0} 회계기간의 마감을 확정할까요?"), [
              period.month,
            ])}
            onConfirm={() => void close()}
            onCancel={() => setConfirming(false)}
          />
        </>
      ) : (
        <FetchState {...remote} />
      )}
    </>
  );
}
