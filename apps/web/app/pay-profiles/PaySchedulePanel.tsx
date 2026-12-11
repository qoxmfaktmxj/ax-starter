"use client";
import { useState, type FormEvent } from "react";
import type { PayScheduleView } from "@/packages/contracts/pay-schedule";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  GridPanel,
  TextField,
  ActionButton,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { FetchState, useMutation } from "../purchasing/Workspace";
import "../benefits/benefits.css";

const url = "/api/payroll/schedules";
const adjustments = {
  NONE: "날짜 유지",
  PREVIOUS: "직전 근무일",
  NEXT: "다음 근무일",
} as const;
export function PaySchedulePanel() {
  const { t } = useLanguage(),
    navigate = usePurchaseNavigation(),
    unauthorized = usePurchaseExpiry(),
    write = useMutation();
  const [org, setOrg] = useState(""),
    [month, setMonth] = useState(""),
    [mode, setMode] = useState("END"),
    [dirty, setDirty] = useState(false),
    [notice, setNotice] = useState("");
  const params = new URLSearchParams();
  if (org) params.set("orgId", org);
  if (month) params.set("month", month);
  const remote = useRemote<PayScheduleView>(url + "?" + params, unauthorized);
  usePurchaseDraft({ dirty, busy: write.busy });
  const data = remote.data;
  if (!data) return <FetchState {...remote} />;
  const latest = data.rules.find((r) => !r.cancelled),
    period = month || data.today.slice(0, 7);
  const change = (fn: () => void) =>
    navigate(() => {
      setDirty(false);
      setMode("END");
      setNotice("");
      write.setError("");
      fn();
    });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!data?.orgId) return;
    const f = new FormData(e.currentTarget);
    void write.run(async () => {
      await write.send(url, {
        action: "create",
        orgId: data.orgId,
        previousId: latest?.id ?? null,
        label: f.get("label"),
        effectiveMonth: f.get("effectiveMonth"),
        day: mode === "END" ? null : Number(f.get("day")),
        monthOffset: Number(f.get("offset")),
        adjustment: f.get("adjustment"),
      });
      setDirty(false);
      setMode("END");
      setNotice("지급일 기준을 저장했습니다.");
      setMonth(String(f.get("effectiveMonth")));
      remote.reload();
    });
  }
  return (
    <>
      <div className="benefitForm">
        <label className="benefitControl">
          {t("조회 조직")}
          <select
            aria-label={t("조회 조직")}
            value={data.orgId ?? ""}
            onChange={(e) => {
              const id = e.target.value;
              change(() => setOrg(id));
            }}
          >
            {data.organizations.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
        <TextField
          label="지급일 조회 귀속월"
          type="month"
          value={period}
          onChange={(e) => {
            const value = e.target.value;
            if (value) change(() => setMonth(value));
          }}
        />
      </div>
      {notice && <p role="status">{t(notice)}</p>}
      {write.error && (
        <p role="alert" className="inboxError">
          {t(write.error)}
        </p>
      )}
      <div className="benefitColumns">
        <GridPanel title="귀속월 지급일">
          <div className="benefitForm">
            {data.suggestion ? (
              <>
                <strong>{data.suggestion.payDate}</strong>
                <span>{data.suggestion.label}</span>
                <span>
                  {t("보정 전 지급일")} / {data.suggestion.baseDate}
                </span>
              </>
            ) : (
              <p>{t("해당 귀속월에 적용되는 지급 기준이 없습니다.")}</p>
            )}
          </div>
          <ul className="inboxRows">
            {data.rules.map((r) => (
              <li className="benefitForm" key={r.id}>
                <strong>
                  {r.effectiveMonth} / {r.label}
                </strong>
                <span>
                  {t(r.monthOffset === 1 ? "다음 달" : "당월")} /{" "}
                  {r.day ?? t("월말")} / {t(adjustments[r.adjustment])}
                </span>
                {r.cancelled ? (
                  <span>{t("취소됨")}</span>
                ) : (
                  data.canWrite &&
                  latest?.id === r.id &&
                  r.effectiveMonth > data.today.slice(0, 7) && (
                    <ActionButton
                      disabled={write.busy || dirty}
                      onClick={() =>
                        void write.run(async () => {
                          await write.send(url, {
                            action: "cancel",
                            orgId: data.orgId,
                            id: r.id,
                          });
                          setNotice("예약한 지급 기준을 취소했습니다.");
                          remote.reload();
                        })
                      }
                    >
                      {t("지급 기준 예약 취소")}
                    </ActionButton>
                  )
                )}
              </li>
            ))}
          </ul>
        </GridPanel>
        {data.canWrite && data.orgId && (
          <GridPanel title="지급 기준 등록">
            <form
              className="benefitForm"
              onChange={() => setDirty(true)}
              onSubmit={submit}
            >
              <TextField
                label="기준 명칭"
                name="label"
                required
                maxLength={100}
              />
              <TextField
                label="적용 시작 귀속월"
                name="effectiveMonth"
                type="month"
                defaultValue={period}
                min={data.today.slice(0, 7)}
                required
              />
              <label className="benefitControl">
                {t("지급 월")}
                <select name="offset" aria-label={t("지급 월")}>
                  <option value="0">{t("당월")}</option>
                  <option value="1">{t("다음 달")}</option>
                </select>
              </label>
              <label className="benefitControl">
                {t("지급일 방식")}
                <select
                  aria-label={t("지급일 방식")}
                  value={mode}
                  onChange={(e) => setMode(e.target.value)}
                >
                  <option value="END">{t("월말")}</option>
                  <option value="DAY">{t("지정일")}</option>
                </select>
              </label>
              {mode === "DAY" && (
                <TextField
                  label="지정일"
                  type="number"
                  min={1}
                  max={31}
                  required
                  name="day"
                  hint="해당 월에 지정일이 없으면 말일을 사용합니다."
                />
              )}
              <label className="benefitControl">
                {t("휴일 보정")}
                <select name="adjustment" aria-label={t("휴일 보정")}>
                  {Object.entries(adjustments).map(([key, label]) => (
                    <option key={key} value={key}>
                      {t(label)}
                    </option>
                  ))}
                </select>
              </label>
              <p className="benefitHint">
                {t(
                  "토요일, 일요일과 조직 근무 달력을 적용합니다. 급여 확정에는 담당자가 확인한 지급일을 사용합니다.",
                )}
              </p>
              <ActionButton type="submit" primary disabled={write.busy}>
                {t("지급 기준 저장")}
              </ActionButton>
            </form>
          </GridPanel>
        )}
      </div>
    </>
  );
}
