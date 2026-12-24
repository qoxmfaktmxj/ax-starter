"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { SeveranceResult } from "@/packages/contracts/severance";
import type { SeveranceWorkspace } from "@/packages/contracts/severance-workspace";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { useRemote } from "@/packages/ui/request";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { Table, column } from "@/packages/grid/Table";
import { useSessionExpiry, useGuardedNavigation } from "../NavigationGuard";
import { FetchState, PageShell, useMutation } from "../PageShell";
import {
  EvidenceForm,
  exclusions,
  plans,
  additions,
  serviceReasons,
  serviceBases,
  severanceUrl,
  type Detail,
} from "./EvidenceForm";
import { SettlementPanel } from "./SettlementPanel";
import "@/packages/ui/workspace/forms.css";
import "./severance.css";

const statuses: Record<SeveranceResult["status"], string> = {
  CALCULATED: "산정 완료",
  INELIGIBLE: "지급 요건 미충족",
  REVIEW_REQUIRED: "추가 검토 필요",
};
const metrics = [
  ["serviceDays", "산입 계속근로일"],
  ["baseDays", "산정 대상 일수"],
  ["excludedDays", "평균임금 제외 일수"],
  ["averageDays", "평균임금 산정 일수"],
  ["ordinaryPeriodWages", "귀속 임금 합계(원)"],
  ["excludedWages", "제외 임금 합계(원)"],
  ["bonusIncluded", "산정 반영 상여금(원)"],
  ["annualLeaveAllowanceIncluded", "산정 반영 연차수당(원)"],
  ["averageDailyWage", "1일 평균임금(원)"],
  ["ordinaryDailyWage", "일 통상임금(원)"],
] as const;
const amount = (value: number | string | null | undefined) =>
  value == null ? "-" : formatDecimal(String(value));

function SavedEvidence({
  detail,
  draft,
}: {
  detail: Detail;
  draft: NonNullable<Detail["draft"]>;
}) {
  const { t } = useLanguage();
  const evidence = draft.evidence;
  return (
    <section className="inboxPanel" aria-label={t("저장한 산정 근거")}>
      <h2>{t("저장한 산정 근거")}</h2>
      <dl className="severanceFields severanceTotals">
        <div>
          <dt>{t("퇴직급여 제도")}</dt>
          <dd>{t(plans[evidence.plan])}</dd>
        </div>
        <div>
          <dt>{t("계속근로 확인 근거")}</dt>
          <dd>{evidence.serviceEvidenceRef ?? "-"}</dd>
        </div>
        <div>
          <dt>{t("4주 소정근로시간(분)")}</dt>
          <dd>{amount(evidence.scheduledMinutes4Weeks)}</dd>
        </div>
        {additions.map(
          ([key, label]) =>
            evidence[key] && (
              <div key={key}>
                <dt>{t(label)}</dt>
                <dd>
                  {amount(evidence[key].amount)} / {evidence[key].evidenceRef}
                </dd>
              </div>
            ),
        )}
      </dl>
      {evidence.serviceExclusions && evidence.serviceExclusions.length > 0 && (
        <Table
          title="저장한 계속근로 제외 근거"
          columns={[
            column("period", "계속근로 제외 기간"),
            column("reasonLabel", "계속근로 제외 사유"),
            column("basisLabel", "계속근로 제외 기준"),
            column("evidenceRef", "증빙 문서"),
          ]}
          rows={evidence.serviceExclusions.map((row, index) => ({
            ...row,
            id: String(index),
            period: row.from + " ~ " + row.to,
            reasonLabel: t(serviceReasons[row.reason]),
            basisLabel: t(serviceBases[row.basis]),
          }))}
        />
      )}
      <Table
        title="저장한 귀속 임금"
        columns={[
          column("period", "귀속 기간"),
          column("sourceLabel", "임금 원천"),
          column("amount", "금액(원)"),
          column("evidenceRef", "증빙 문서"),
          column("unpaid", "같은 기간의 미지급임금(원)"),
          column("unpaidRef", "미지급임금 증빙"),
        ]}
        rows={evidence.wagePeriods.map((wage, index) => ({
          ...wage,
          id: String(index),
          period: wage.from + " ~ " + wage.to,
          sourceLabel:
            wage.source === "DIRECT"
              ? t("직접 증빙")
              : t("확정 급여") +
                " / " +
                (detail.payroll.find((run) => run.id === wage.payrollRunId)
                  ?.month ?? wage.payrollRunId),
          amount: amount(wage.amount),
          unpaid:
            wage.source === "PAYROLL" ? amount(wage.unpaidWage?.amount) : "-",
          unpaidRef:
            wage.source === "PAYROLL"
              ? (wage.unpaidWage?.evidenceRef ?? "-")
              : "-",
        }))}
      />
      {evidence.excludedPeriods.length > 0 && (
        <Table
          title="저장한 평균임금 제외 근거"
          columns={[
            column("period", "귀속 기간"),
            column("label", "제외 사유"),
            column("amount", "금액(원)"),
            column("evidenceRef", "증빙 문서"),
          ]}
          rows={evidence.excludedPeriods.map((row, index) => ({
            ...row,
            id: String(index),
            period: row.from + " ~ " + row.to,
            label: t(exclusions[row.reason]),
            amount: amount(row.amount),
          }))}
        />
      )}
    </section>
  );
}

function Result({
  detail,
  draft,
  edit,
  refresh,
  settled,
}: {
  detail: Detail;
  draft: NonNullable<Detail["draft"]>;
  edit: () => void;
  refresh: () => void;
  settled: () => void;
}) {
  const { t, dateFormat } = useLanguage();
  const mutation = useMutation();
  const [confirm, setConfirm] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const result = draft.result;
  return (
    <>
      <section className="inboxPanel" aria-label={t("퇴직금 산정 결과")}>
        <h2>{t("퇴직금 산정 결과")}</h2>
        <p>
          {t(statuses[result.status])}
          {draft.finalizedAt
            ? " / " +
              t("확정 완료") +
              " " +
              dateFormat.format(new Date(draft.finalizedAt))
            : " / " + t("산정 초안")}
        </p>
        <dl className="severanceFields severanceTotals">
          <div>
            <dt>{t("퇴직금 산정액(원)")}</dt>
            <dd>{amount(result.grossWon)}</dd>
          </div>
          <div>
            <dt>{t("적용 임금")}</dt>
            <dd>
              {result.basis
                ? t(result.basis === "AVERAGE" ? "평균임금" : "통상임금")
                : "-"}
            </dd>
          </div>
          {metrics.map(([key, label]) => (
            <div key={key}>
              <dt>{t(label)}</dt>
              <dd>{amount(result[key])}</dd>
            </div>
          ))}
          <div>
            <dt>{t("전체 재직일수")}</dt>
            <dd>{amount(result.totalServiceDays ?? result.serviceDays)}</dd>
          </div>
          <div>
            <dt>{t("계속근로 제외 일수")}</dt>
            <dd>
              {amount(
                result.serviceExcludedDays ??
                  (result.serviceDays == null ? null : 0),
              )}
            </dd>
          </div>
          <div>
            <dt>{t("적용 기준")}</dt>
            <dd>{result.ruleVersion}</dd>
          </div>
        </dl>
        {result.issues.length > 0 && (
          <ul aria-label={t("산정 검토 항목")}>
            {result.issues.map((issue, index) => (
              <li key={index}>{t(issue.message)}</li>
            ))}
          </ul>
        )}
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        {!draft.finalizedAt && (
          <div className="inboxActions">
            {!confirm && (
              <>
                <ActionButton onClick={edit}>
                  {t("근거 수정 및 재산정")}
                </ActionButton>
                {result.status === "CALCULATED" && (
                  <ActionButton primary onClick={() => setConfirm(true)}>
                    {t("퇴직금 산정 확정")}
                  </ActionButton>
                )}
              </>
            )}
            {confirm && (
              <>
                <label className="severanceCheck">
                  <input
                    type="checkbox"
                    checked={reviewed}
                    onChange={(event) => setReviewed(event.target.checked)}
                  />
                  {t("임금과 제외 기간, 적용 조건을 확인했습니다.")}
                </label>
                <ActionButton
                  onClick={() => {
                    setConfirm(false);
                    setReviewed(false);
                  }}
                  disabled={mutation.busy}
                >
                  {t("취소")}
                </ActionButton>
                <ActionButton
                  primary
                  pending={mutation.busy}
                  disabled={!reviewed}
                  onClick={() =>
                    void mutation.run(async () => {
                      await mutation.send(severanceUrl, {
                        action: "finalize",
                        caseId: detail.caseId,
                        rowVersion: draft.rowVersion,
                        reviewed: true,
                      });
                      refresh();
                    })
                  }
                >
                  {t("산정 확정 실행")}
                </ActionButton>
              </>
            )}
          </div>
        )}
      </section>
      <SettlementPanel detail={detail} draft={draft} refresh={settled} />
      <SavedEvidence detail={detail} draft={draft} />
    </>
  );
}

function Desk() {
  const { t, dateFormat } = useLanguage();
  const navigate = useGuardedNavigation();
  const unauthorized = useSessionExpiry();
  const [caseId, setCaseId] = useState("");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [edit, setEdit] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const initial = new URLSearchParams(window.location.search).get("caseId");
    if (
      initial &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(initial)
    )
      setCaseId(initial);
  }, []);
  const params = new URLSearchParams({ q: query, page: String(page) });
  if (caseId) params.set("caseId", caseId);
  const remote = useRemote<SeveranceWorkspace>(
    severanceUrl + "?" + params,
    unauthorized,
  );
  const data = remote.data;
  const detail = data?.detail;
  const options =
    data?.cases.map((row) => ({
      id: row.id,
      label:
        row.employeeNo +
        " / " +
        row.employeeName +
        " / " +
        row.orgName +
        " / " +
        row.retiredOn,
    })) ?? [];
  if (detail && !options.some((option) => option.id === detail.caseId))
    options.push({
      id: detail.caseId,
      label:
        t("선택된 퇴직 처리 건") +
        " / " +
        detail.employeeNo +
        " / " +
        detail.employeeName +
        " / " +
        detail.orgName +
        " / " +
        detail.retiredOn,
    });
  function searchCases(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = search.trim();
    navigate(() => {
      if (query === next && page === 1) remote.reload();
      setQuery(next);
      setPage(1);
    });
  }
  function selectPage(next: number) {
    navigate(() => setPage(next));
  }
  return (
    <>
      <section className="inboxPanel" aria-label={t("퇴직대상 선택")}>
        <form className="inboxActions" onSubmit={searchCases}>
          <TextField
            label="퇴직 사번 또는 이름"
            name="q"
            maxLength={80}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <ActionButton type="submit">{t("퇴직대상 검색")}</ActionButton>
        </form>
        {!data && <FetchState {...remote} />}
        {caseId && remote.error && (
          <div>
            <ActionButton onClick={() => navigate(() => setCaseId(""))}>
              {t("퇴직대상 다시 선택")}
            </ActionButton>
          </div>
        )}
        {data && (
          <>
            <p role="status">
              {formatMessage(t("퇴직대상 {0}건 / {1}페이지"), [
                data.total,
                data.page,
              ])}
            </p>
            <SelectField
              label="퇴직대상 사원"
              value={caseId}
              disabled={!options.length}
              options={options}
              onChange={(id) =>
                navigate(() => {
                  setCaseId(id);
                  setEdit(false);
                  setNotice("");
                })
              }
            />
            {/* 쪽 번호는 위 문구가 알려 주므로 Pages 대신 버튼만 둔다. */}
            {(data.page > 1 || data.hasNext) && (
              <nav className="inboxActions" aria-label={t("퇴직대상 페이지")}>
                <ActionButton
                  disabled={data.page <= 1}
                  onClick={() => selectPage(data.page - 1)}
                >
                  {t("이전")}
                </ActionButton>
                <ActionButton
                  disabled={!data.hasNext}
                  onClick={() => selectPage(data.page + 1)}
                >
                  {t("다음")}
                </ActionButton>
              </nav>
            )}
          </>
        )}
        <div>
          <ActionButton
            disabled={!data}
            onClick={() => navigate(remote.reload)}
          >
            {t("새로고침")}
          </ActionButton>
        </div>
        {data && !data.cases.length && (
          <p role="status">
            {t(
              query
                ? "검색 조건에 맞는 퇴직대상이 없습니다."
                : "확정된 퇴직 내역이 없습니다.",
            )}
          </p>
        )}
      </section>
      {notice && <p role="status">{t(notice)}</p>}
      {detail && (
        <>
          <section className="inboxPanel" aria-label={t("퇴직금 산정 기간")}>
            <h2>{t("퇴직금 산정 기간")}</h2>
            <p>
              {detail.employeeNo} / {detail.employeeName} / {detail.orgName}
            </p>
            <p>
              {t("입사일")} {detail.hireDate} / {t("마지막 재직일")}{" "}
              {detail.retiredOn}
            </p>
            {detail.window ? (
              <p>
                {t("평균임금 산정 기간")} {detail.window.periodStart} ~{" "}
                {detail.window.periodEnd}
              </p>
            ) : (
              <p role="alert">
                {t("평균임금 산정 기간의 원천 날짜를 확인하세요.")}
              </p>
            )}
          </section>
          {detail.payroll.length ? (
            <Table
              title="확정 급여 근거"
              columns={[
                column("month", "귀속월"),
                column("gross", "총지급액(원)"),
                column("closed", "급여 확정 시각"),
              ]}
              rows={detail.payroll.map((row) => ({
                ...row,
                gross: amount(row.gross),
                closed: dateFormat.format(new Date(row.finalizedAt)),
              }))}
            />
          ) : (
            <GridPanel title="확정 급여 근거">
              <p className="manufacturingEmpty">
                {t(
                  detail.draft
                    ? "산정 기간에 확정된 급여가 없어 직접 증빙으로 귀속 임금을 산정했습니다."
                    : "산정 기간에 확정된 급여가 없습니다. 귀속 임금은 직접 증빙으로 입력합니다.",
                )}
              </p>
            </GridPanel>
          )}
          {detail.draft && !edit && (
            <Result
              key={detail.draft.rowVersion}
              detail={detail}
              draft={detail.draft}
              edit={() => setEdit(true)}
              refresh={() => {
                setNotice("퇴직금 산정을 확정했습니다.");
                remote.reload();
              }}
              settled={() => {
                setNotice("퇴직소득세와 지급 전표를 확정했습니다.");
                remote.reload();
              }}
            />
          )}
          {detail.window &&
            !detail.draft?.finalizedAt &&
            (!detail.draft || edit) && (
              <EvidenceForm
                key={detail.caseId}
                detail={detail}
                range={detail.window}
                saved={() => {
                  setEdit(false);
                  setNotice("퇴직금 산정 결과를 저장했습니다.");
                  remote.reload();
                }}
              />
            )}
        </>
      )}
    </>
  );
}

export default function SeverancePage() {
  return (
    <PageShell
      title="퇴직금"
      currentHref="/severance"
      permission="retirement.manage"
    >
      <Desk />
    </PageShell>
  );
}
