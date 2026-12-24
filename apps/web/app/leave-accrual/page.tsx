"use client";

import { useState, type FormEvent } from "react";
import type { LeaveOverview, LeaveStatus } from "@/packages/contracts/leave";
import { leaveAccrualLabels } from "@/packages/contracts/leave-accrual";
import type { LeaveAccrualWorkspace } from "@/packages/contracts/leave-accrual-workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import { leaveWorkspace } from "../leaveWorkspace";
import { column, Table } from "@/packages/grid/Table";
import { useSessionExpiry, useGuardedNavigation } from "../NavigationGuard";
import { FetchState, PageShell, useMutation } from "../PageShell";
import { AccrualResult, AttendanceEvidence } from "./AccrualResult";
import { accrualEndpoint, ReviewForm, type Selection } from "./ReviewForm";
import { StaffPicker } from "./StaffPicker";
import "@/packages/ui/workspace/forms.css";
import "./leave-accrual.css";

type Staff = LeaveOverview["employees"][number];
type Preview = NonNullable<LeaveAccrualWorkspace["preview"]>;
const requestStatuses: Record<LeaveStatus, string> = {
  PENDING: "승인 대기 / 예약",
  APPROVED: "승인 / 사용",
  REJECTED: "반려",
  CANCELLED: "취소",
};
const sources = {
  MONTH_CLOSURE: "근태 마감 원장",
  HR: "인사 확인 증빙",
  UNCONFIRMED: "미확인",
} as const;

function Ledger({ ledger }: { ledger: LeaveAccrualWorkspace["ledger"] }) {
  const { t, language } = useLanguage();
  const number = new Intl.NumberFormat(language === "ko" ? "ko-KR" : "en-US");
  const totals: Array<[label: string, value: number]> = [
    ["부여 시간(분)", ledger.reduce((sum, row) => sum + row.minutes, 0)],
    ["예약 시간(분)", ledger.reduce((sum, row) => sum + row.pending, 0)],
    ["사용 시간(분)", ledger.reduce((sum, row) => sum + row.used, 0)],
    ["가용 시간(분)", ledger.reduce((sum, row) => sum + row.available, 0)],
    ["만료 시간(분)", ledger.reduce((sum, row) => sum + row.expired, 0)],
  ];
  return (
    <>
      <section className="inboxPanel" aria-label={t("연차 발생 잔량")}>
        <h2>{t("연차 발생 잔량")}</h2>
        <dl className="accrualTotals">
          {totals.map(([label, value]) => (
            <div key={label}>
              <dt>{t(label)}</dt>
              <dd>{number.format(value)}</dd>
            </div>
          ))}
        </dl>
      </section>
      <Table
        title="법정 연차 원장"
        columns={[
          column("kindLabel", "발생 구분"),
          { ...column("validFrom", "법정 발생일"), kind: "date" },
          { ...column("validThrough", "사용 기한"), kind: "date" },
          column("days", "부여 일수"),
          column("minutes", "부여 시간(분)"),
          column("manualOffsetMinutes", "기존 사용/이월 대사(분)"),
          column("manualTransferredMinutes", "기존 미사용 이전(분)"),
          column("pending", "예약 시간(분)"),
          column("used", "사용 시간(분)"),
          column("available", "가용 시간(분)"),
          column("expired", "만료 시간(분)"),
          column("policyCode", "기준 코드"),
        ]}
        rows={ledger.map((row) => ({
          ...row,
          kindLabel: t(leaveAccrualLabels[row.kind]),
          days: row.days ?? "-",
        }))}
      />
      <Table
        title="법정 연차 예약과 사용"
        columns={[
          { ...column("date", "휴가일"), kind: "date" },
          column("status", "상태"),
          column("minutes", "배정 시간(분)"),
          { ...column("validFrom", "법정 발생일"), kind: "date" },
          column("policyCode", "기준 코드"),
        ]}
        rows={ledger.flatMap((row) =>
          row.requests.map((entry) => ({
            ...entry,
            id: row.id + "/" + entry.id,
            status: t(requestStatuses[entry.status]),
            validFrom: row.validFrom,
            policyCode: row.policyCode,
          })),
        )}
      />
    </>
  );
}

function ApplyReview({
  review,
  onApplied,
}: {
  review: NonNullable<Preview["review"]>;
  onApplied: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [confirm, setConfirm] = useState(false);
  if (!review.canApply) return null;
  return (
    <section className="inboxPanel" aria-label={t("연차 발생 적용")}>
      <h2>{t("연차 발생 적용")}</h2>
      <p>
        {t("기존 사용/이월 대사(분)")} {review.manualOffsetMinutes} /{" "}
        {t("기존 미사용 이전(분)")} {review.manualTransferredMinutes}
      </p>
      {confirm && (
        <p>
          {t(
            "검토한 발생일, 사용 기한과 기존 부여 대사를 연차 원장에 기록합니다.",
          )}
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      <div className="inboxActions">
        {confirm ? (
          <>
            <ActionButton
              onClick={() => setConfirm(false)}
              disabled={mutation.busy}
            >
              {t("취소")}
            </ActionButton>
            <ActionButton
              primary
              pending={mutation.busy}
              onClick={() =>
                void mutation.run(async () => {
                  await mutation.send(accrualEndpoint + "/apply", {
                    reviewId: review.id,
                    version: review.version,
                  });
                  onApplied();
                })
              }
            >
              {t("원장 반영 확정")}
            </ActionButton>
          </>
        ) : (
          <ActionButton primary onClick={() => setConfirm(true)}>
            {t("연차 원장에 반영")}
          </ActionButton>
        )}
      </div>
    </section>
  );
}

function Desk() {
  const { t } = useLanguage();
  const unauthorized = useSessionExpiry();
  const navigate = useGuardedNavigation();
  const [view, setView] = useState<"self" | "manage">("self");
  const [canManage, setCanManage] = useState(false);
  const [staff, setStaff] = useState<Staff | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [kind, setKind] = useState<Selection["kind"]>("FIRST_YEAR_MONTHLY");
  const [notice, setNotice] = useState("");
  const [rewrite, setRewrite] = useState(false);
  const params = new URLSearchParams({ view });
  if (view === "manage" && selection) {
    params.set("employeeId", selection.employeeId);
    params.set("policyId", selection.policyId);
    params.set("kind", selection.kind);
    params.set("cycle", String(selection.cycle));
  }
  const request = useRemote<LeaveAccrualWorkspace>(
    accrualEndpoint + "?" + params,
    unauthorized,
  );
  const data = request.data;
  const manager = data?.canManage ?? canManage;
  const preview = data?.preview;
  function changeView(next: typeof view) {
    if (next === view) return;
    navigate(() => {
      setCanManage(manager);
      setView(next);
      setStaff(null);
      setSelection(null);
      setNotice("");
      setRewrite(false);
    });
  }
  function browse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!staff) return;
    const form = new FormData(event.currentTarget);
    const next = {
      employeeId: staff.id,
      policyId: String(form.get("policyId")),
      kind,
      cycle: Number(form.get("cycle")),
    };
    navigate(() => {
      setNotice("");
      setRewrite(false);
      if (JSON.stringify(selection) === JSON.stringify(next)) request.reload();
      else setSelection(next);
    });
  }
  return (
    <>
      {manager && (
        <nav className="inboxActions" aria-label={t("연차 발생 업무")}>
          <ActionButton
            aria-pressed={view === "self"}
            onClick={() => changeView("self")}
          >
            {t("내 연차 발생")}
          </ActionButton>
          <ActionButton
            aria-pressed={view === "manage"}
            onClick={() => changeView("manage")}
          >
            {t("사원 연차 발생")}
          </ActionButton>
        </nav>
      )}
      {!data && <FetchState {...request} />}
      {notice && <p role="status">{t(notice)}</p>}
      {view === "self" && data && (
        <>
          {data.employee && (
            <section className="inboxPanel">
              <h2>
                {data.employee.employeeNo} / {data.employee.name}
              </h2>
              <p>{data.employee.orgName}</p>
              <div className="inboxActions">
                <ActionButton onClick={request.reload}>
                  {t("새로고침")}
                </ActionButton>
                <ActionButton
                  primary
                  onClick={() => navigate(() => leaveWorkspace("/leave"))}
                >
                  {t("휴가 신청으로")}
                </ActionButton>
              </div>
            </section>
          )}
          <Ledger ledger={data.ledger} />
        </>
      )}
      {view === "manage" && (
        <>
          <section className="inboxPanel" aria-label={t("연차 발생 대상 조회")}>
            <h2>{t("연차 발생 대상 조회")}</h2>
            <StaffPicker
              value={staff?.employeeNo ?? ""}
              select={(chosen) =>
                navigate(() => {
                  setStaff(chosen);
                  setSelection(null);
                  setNotice("");
                  setRewrite(false);
                })
              }
            />
            {staff &&
              data &&
              (data.policies.length > 0 ? (
                <form
                  className="accrualForm accrualSelector"
                  onSubmit={browse}
                  key={staff.id}
                >
                  <div className="accrualFields">
                    <label className="workField">
                      {t("부여 기준")}
                      <select
                        name="policyId"
                        aria-label={t("부여 기준")}
                        required
                        defaultValue={selection?.policyId ?? ""}
                      >
                        <option value="" disabled>
                          {t("선택")}
                        </option>
                        {data.policies.map((policy) => (
                          <option value={policy.id} key={policy.id}>
                            {policy.year} / {policy.code} / {policy.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="workField">
                      {t("발생 구분")}
                      <select
                        aria-label={t("발생 구분")}
                        value={kind}
                        onChange={(event) =>
                          setKind(event.target.value as typeof kind)
                        }
                      >
                        {Object.entries(leaveAccrualLabels).map(
                          ([key, label]) => (
                            <option value={key} key={key}>
                              {t(label)}
                            </option>
                          ),
                        )}
                      </select>
                    </label>
                    <TextField
                      label="발생 차수"
                      name="cycle"
                      type="number"
                      min={1}
                      max={kind === "FIRST_YEAR_MONTHLY" ? 11 : 100}
                      defaultValue={selection?.cycle ?? 1}
                      required
                    />
                  </div>
                  <div>
                    <ActionButton type="submit" primary>
                      {t("발생 미리보기")}
                    </ActionButton>
                  </div>
                </form>
              ) : (
                <p>{t("휴가 화면에서 부여 기준을 먼저 등록하세요.")}</p>
              ))}
          </section>
          {data?.employee && (
            <section className="inboxPanel" aria-label={t("대상 사원 정보")}>
              <h2>
                {data.employee.employeeNo} / {data.employee.name}
              </h2>
              <p>
                {data.employee.orgName} / {t("입사일")} {data.employee.hireDate}
                {data.employee.retiredOn &&
                  " / " + t("퇴직일") + " " + data.employee.retiredOn}
              </p>
            </section>
          )}
          {preview && selection && (
            <>
              <AccrualResult
                result={preview.review?.result ?? preview.result}
              />
              <AttendanceEvidence months={preview.months} />
              {preview.review && (
                <section
                  className="inboxPanel"
                  aria-label={t("저장한 검토 근거")}
                >
                  <h2>{t("저장한 검토 근거")}</h2>
                  <p className="accrualExplanation">
                    {t("검토 메모")} / {preview.review.note}
                  </p>
                  <ul>
                    {preview.review.attendanceSources.map((source) => (
                      <li key={source.periodStart}>
                        {source.periodStart} ~ {source.periodEnd} /{" "}
                        {t(sources[source.source])}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {preview.existingEntitlementId ? (
                <p role="status">
                  {t("이 발생 구간은 이미 원장에 반영했습니다.")}
                </p>
              ) : !preview.review || rewrite ? (
                <ReviewForm
                  key={preview.version}
                  preview={preview}
                  selection={selection}
                  saved={() => {
                    setNotice("검토를 저장했습니다.");
                    setRewrite(false);
                    request.reload();
                  }}
                />
              ) : (
                <div>
                  <ActionButton onClick={() => setRewrite(true)}>
                    {t("검토 다시 작성")}
                  </ActionButton>
                </div>
              )}
              {preview.review && !rewrite && (
                <ApplyReview
                  key={preview.review.id}
                  review={preview.review}
                  onApplied={() => {
                    setNotice("연차 원장에 반영했습니다.");
                    request.reload();
                  }}
                />
              )}
              <Ledger ledger={data?.ledger ?? []} />
            </>
          )}
        </>
      )}
    </>
  );
}

export default function LeaveAccrualPage() {
  return (
    <PageShell
      title="연차 발생"
      permission="leave.self"
      currentHref="/leave-accrual"
    >
      <Desk />
    </PageShell>
  );
}
