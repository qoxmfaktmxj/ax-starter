"use client";

import { useRef, useState } from "react";
import {
  manualCalendarSource,
  type NationalHolidayBlock,
  type NationalHolidayCategory,
  type NationalHolidayPreview,
  type NationalHolidayPreviewRow,
  type NationalHolidayResult,
  type NationalHolidayStatus,
} from "@/packages/contracts/national-holidays";
import { nationalHolidayDataset } from "@/packages/core/national-holidays";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { postJson, useRemote } from "@/packages/ui/request";
import { clientUuid } from "../clientUuid";
import { calendarLabels } from "./WorkCalendarPanel";
import "./national-holidays.css";

const url = "/api/attendance/calendar/national-holidays";
const years = Object.keys(nationalHolidayDataset.years).map(Number);
const statusLabels: Record<NationalHolidayStatus, string> = {
  ADD: "추가",
  EXISTS: "이미 있음",
  CONFLICT: "충돌",
  BLOCKED: "마감됨",
  STALE: "이전 버전",
};
const categoryLabels: Record<NationalHolidayCategory, string> = {
  PUBLIC: "공휴일",
  SUBSTITUTE: "대체공휴일",
  ELECTION: "선거일",
  TEMPORARY: "임시공휴일",
};
const blockLabels: Record<NationalHolidayBlock, string> = {
  CLOSED: "근태 마감",
  PAYROLL: "급여 확정",
  LEAVE: "휴가 신청",
};

export function NationalHolidayPanel({
  initialYear,
  initialOrgId,
  onApplied,
}: {
  initialYear: number;
  initialOrgId: string | null;
  onApplied: () => void;
}) {
  const { t } = useLanguage();
  const [year, setYear] = useState(
    years.includes(initialYear) ? initialYear : years[0],
  );
  const [orgId, setOrgId] = useState(initialOrgId ?? "");
  const [state, setState] = useState({ busy: false, error: "", notice: "" });
  const running = useRef(false);
  const retry = useRef({ payload: "", requestId: "" });
  const result = useRemote<NationalHolidayPreview>(
    url + "?year=" + year + (orgId ? "&orgId=" + orgId : ""),
  );
  const data = result.data;
  const many = (data?.organizations.length ?? 0) > 1;

  function detail(row: NationalHolidayPreviewRow) {
    if (row.blocks) return row.blocks.map((b) => t(blockLabels[b])).join(", ");
    if (!row.existing) return "";
    const source =
      row.existing.source === manualCalendarSource
        ? t("수동 등록")
        : row.existing.source;
    return (
      t(calendarLabels[row.existing.kind]) +
      " " +
      row.existing.name +
      " / " +
      source
    );
  }
  async function apply() {
    if (!data || running.current) return;
    const payload = {
      year: data.year,
      orgId: data.orgId,
      datasetVersion: data.datasetVersion,
      version: data.version,
    };
    const hash = JSON.stringify(payload);
    if (retry.current.payload !== hash)
      retry.current = { payload: hash, requestId: clientUuid() };
    running.current = true;
    setState({ busy: true, error: "", notice: "" });
    try {
      const done = await postJson<NationalHolidayResult>(url, {
        ...payload,
        requestId: retry.current.requestId,
      });
      retry.current = { payload: "", requestId: "" };
      setState({
        busy: false,
        error: "",
        notice: formatMessage(t("국가 공휴일 {0}건을 반영했습니다."), [
          done.markIds.length,
        ]),
      });
      result.reload();
      onApplied();
    } catch (error) {
      setState({ busy: false, notice: "", error: (error as Error).message });
    } finally {
      running.current = false;
    }
  }

  return (
    <section className="nationalHolidays" aria-label={t("국가 공휴일 반영")}>
      <h3>{t("국가 공휴일 반영")}</h3>
      <div className="dayWorkControls">
        <label>
          {t("연도")}{" "}
          <select
            value={year}
            disabled={state.busy}
            onChange={(event) => {
              setYear(Number(event.target.value));
              setState({ busy: false, error: "", notice: "" });
            }}
          >
            {years.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        {many && (
          <label>
            {t("조직")}{" "}
            <select
              value={orgId}
              disabled={state.busy}
              onChange={(event) => {
                setOrgId(event.target.value);
                setState({ busy: false, error: "", notice: "" });
              }}
            >
              <option value="">{t("전체 조직")}</option>
              {data?.organizations.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <ActionButton disabled={state.busy} onClick={() => result.reload()}>
          {t("다시 미리 보기")}
        </ActionButton>
      </div>
      {state.notice && <p role="status">{state.notice}</p>}
      {(state.error || result.error) && (
        <p role="alert">{t(state.error || result.error || "")}</p>
      )}
      {!data && !result.error && <p role="status">{t("불러오는 중입니다.")}</p>}
      {data && (
        <>
          <p className="dayWorkNote">
            {t("데이터 버전")} {data.datasetVersion}.{" "}
            {t(
              "조직에 등록한 항목이 우선합니다. 근태 마감, 급여 확정, 휴가 신청이 있는 날짜는 바꾸지 않습니다.",
            )}
          </p>
          {data.gaps.map((gap) => (
            <p key={gap} className="dayWorkNote">
              {gap}
            </p>
          ))}
          <dl className="nationalHolidayCounts">
            {(Object.keys(statusLabels) as NationalHolidayStatus[]).map(
              (status) => (
                <div key={status}>
                  <dt>{t(statusLabels[status])}</dt>
                  <dd>{data.counts[status]}</dd>
                </div>
              ),
            )}
          </dl>
          <ActionButton
            primary
            pending={state.busy}
            disabled={!data.counts.ADD}
            onClick={() => void apply()}
          >
            {formatMessage(t("{0}건 반영"), [data.counts.ADD])}
          </ActionButton>
          {!data.rows.length ? (
            <p>{t("반영할 국가 공휴일이 없습니다.")}</p>
          ) : (
            <table className="nationalHolidayTable">
              <thead>
                <tr>
                  <th scope="col">{t("적용일")}</th>
                  {!data.orgId && <th scope="col">{t("조직")}</th>}
                  <th scope="col">{t("이름")}</th>
                  <th scope="col">{t("구분")}</th>
                  <th scope="col">{t("결과")}</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row) => (
                  <tr key={row.orgId + row.date} data-status={row.status}>
                    <th scope="row">{row.date}</th>
                    {!data.orgId && (
                      <td data-label={t("조직")}>{row.orgName}</td>
                    )}
                    <td data-label={t("이름")}>{row.name}</td>
                    <td data-label={t("구분")}>
                      {row.category ? t(categoryLabels[row.category]) : "-"}
                    </td>
                    <td data-label={t("결과")}>
                      <strong>{t(statusLabels[row.status])}</strong>
                      {detail(row) && <small>{detail(row)}</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
