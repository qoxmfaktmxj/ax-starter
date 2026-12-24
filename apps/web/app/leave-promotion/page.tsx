"use client";

import { useCallback, useMemo, useState, type FormEvent } from "react";
import { leaveAccrualLabels } from "@/packages/contracts/leave-accrual";
import type {
  LeavePromotionAction,
  LeavePromotionLot,
  LeavePromotionNotice,
  LeavePromotionRule,
  LeavePromotionStatus,
  LeavePromotionUsage,
  LeavePromotionWorkspace,
} from "@/packages/contracts/leave-promotion";
import { shiftDay } from "@/packages/core/day-work";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import { column } from "@/packages/grid/Table";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { useSessionExpiry, useGuardedNavigation } from "../NavigationGuard";
import { FetchState, PageShell, useMutation } from "../PageShell";
import "@/packages/ui/workspace/forms.css";
import "./leave-promotion.css";

const endpoint = "/api/leave/promotion";
const actions: Record<LeavePromotionAction, string> = {
  FIRST_UPCOMING: "1차 촉구 예정",
  FIRST_DUE: "1차 촉구 기간",
  FIRST_LATE: "1차 촉구 기간 지남",
  AWAIT_PLAN: "사용 계획 회신 대기",
  SECOND_DUE: "2차 사용시기 지정 필요",
  SECOND_LATE: "2차 지정 기한 지남",
  COMPLETE: "절차 완료",
  NO_BALANCE: "미사용 연차 없음",
  EXPIRED: "사용 기한 만료",
};
const statuses: Record<LeavePromotionStatus, string> = {
  NOT_STARTED: "촉구 전",
  IN_PROGRESS: "진행 중",
  MET: "사용촉진 요건 충족",
  NOT_MET: "사용촉진 요건 미충족",
};
const rules: Record<LeavePromotionRule, string> = {
  ANNUAL: "1년 이상 근로자 (제61조제1항)",
  FIRST_YEAR: "1년 미만 근로자 (제61조제2항)",
  FIRST_YEAR_LATE: "1년 미만 근로자, 1차 촉구 후 발생분",
};
const steps = {
  FIRST: "1차 사용 촉구",
  SECOND: "2차 사용시기 지정",
} as const;

type Row = { date: string; minutes: string };
const sum = (rows: LeavePromotionUsage[]) =>
  rows.reduce((total, row) => total + row.minutes, 0);
const usageText = (rows: LeavePromotionUsage[]) =>
  rows.map((row) => row.date + " (" + row.minutes + ")").join(", ");

function UsageEditor({
  label,
  rows,
  change,
  min,
  max,
}: {
  label: string;
  rows: Row[];
  change: (rows: Row[]) => void;
  min: string;
  max: string;
}) {
  const { t } = useLanguage();
  const update = (index: number, patch: Partial<Row>) =>
    change(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  return (
    <fieldset className="promotionUsage">
      <legend>{t(label)}</legend>
      {rows.map((row, index) => (
        <div className="promotionUsageRow" key={index}>
          <TextField
            label="사용일"
            type="date"
            required
            min={min}
            max={max}
            value={row.date}
            onChange={(event) => update(index, { date: event.target.value })}
          />
          <TextField
            label="사용 시간(분)"
            type="number"
            required
            min={1}
            max={1440}
            value={row.minutes}
            onChange={(event) => update(index, { minutes: event.target.value })}
          />
          <ActionButton
            disabled={rows.length === 1}
            onClick={() => change(rows.filter((_, i) => i !== index))}
          >
            {t("행 삭제")}
          </ActionButton>
        </div>
      ))}
      <div>
        <ActionButton
          disabled={rows.length >= 60}
          onClick={() => change([...rows, { date: "", minutes: "480" }])}
        >
          {t("사용일 추가")}
        </ActionButton>
      </div>
    </fieldset>
  );
}

function NoticeHistory({
  notices,
  self,
  saved,
}: {
  notices: LeavePromotionNotice[];
  self: boolean;
  saved: (message: string) => void;
}) {
  const { t, dateFormat } = useLanguage();
  const mutation = useMutation();
  if (!notices.length) return <p>{t("발송한 사용촉진 통보가 없습니다.")}</p>;
  return (
    <ol className="promotionHistory">
      {mutation.error && (
        <li role="alert" className="inboxError">
          {t(mutation.error)}
        </li>
      )}
      {notices.map((notice) => (
        <li key={notice.id}>
          <h3>{t(steps[notice.step])}</h3>
          <dl className="manufacturingFields promotionFacts">
            <div>
              <dt>{t("발송 시각")}</dt>
              <dd>{dateFormat.format(new Date(notice.issuedAt))}</dd>
            </div>
            <div>
              <dt>{t("법정 기간")}</dt>
              <dd>
                {notice.windowStart} ~ {notice.windowEnd} /{" "}
                {t(notice.inWindow ? "기간 안 발송" : "기간 밖 발송")}
              </dd>
            </div>
            <div>
              <dt>{t("통보 당시 잔여(분)")}</dt>
              <dd>{notice.remainingMinutes}</dd>
            </div>
            {notice.planDueOn && (
              <div>
                <dt>{t("사용 계획 회신 기한")}</dt>
                <dd>{notice.planDueOn}</dd>
              </div>
            )}
            {notice.step === "SECOND" && (
              <div>
                <dt>{t("지정일(분)")}</dt>
                <dd>{usageText(notice.designations)}</dd>
              </div>
            )}
            {notice.outsideReason && (
              <div>
                <dt>{t("기간 밖 발송 사유")}</dt>
                <dd>{notice.outsideReason}</dd>
              </div>
            )}
            <div>
              <dt>{t("직원 열람 시각")}</dt>
              <dd>
                {notice.readAt
                  ? dateFormat.format(new Date(notice.readAt))
                  : t("미열람")}
              </dd>
            </div>
          </dl>
          {self && !notice.readAt && (
            <ActionButton
              primary
              pending={mutation.busy}
              onClick={() =>
                void mutation.run(async () => {
                  await mutation.send(endpoint, {
                    action: "acknowledge",
                    noticeId: notice.id,
                  });
                  saved("통보를 확인했습니다.");
                })
              }
            >
              {t("통보 내용 확인")}
            </ActionButton>
          )}
        </li>
      ))}
    </ol>
  );
}

function ActionForm({
  lot,
  today,
  self,
  saved,
}: {
  lot: LeavePromotionLot;
  today: string;
  self: boolean;
  saved: (message: string) => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [rows, setRows] = useState<Row[]>([{ date: "", minutes: "480" }]);
  const [reason, setReason] = useState("");
  const first = lot.notices.find((item) => item.step === "FIRST");
  const second = lot.notices.find((item) => item.step === "SECOND");
  const open = today >= lot.validFrom && today <= lot.validThrough;
  const kind = !open
    ? null
    : self
      ? first && !second && !lot.plan
        ? "submitPlan"
        : null
      : !first && lot.remainingMinutes > 0
        ? "issueFirst"
        : first &&
            !second &&
            (lot.nextAction === "SECOND_DUE" ||
              lot.nextAction === "SECOND_LATE")
          ? "issueSecond"
          : null;
  if (!kind) return null;
  const windowStart =
    kind === "issueSecond"
      ? lot.plan
        ? lot.plan.submittedOn
        : shiftDay(first!.planDueOn!, 1)
      : lot.schedule.firstStart;
  const windowEnd =
    kind === "issueSecond"
      ? lot.schedule.secondDeadline
      : lot.schedule.firstEnd;
  const outside =
    kind !== "submitPlan" && (today < windowStart || today > windowEnd);
  const entries = rows.map((row) => ({
    date: row.date,
    minutes: Number(row.minutes),
  }));
  const required =
    kind === "issueSecond"
      ? Math.max(
          0,
          lot.remainingMinutes - (lot.plan?.onTime ? lot.plan.minutes : 0),
        )
      : null;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body =
      kind === "issueFirst"
        ? { action: kind, entitlementId: lot.entitlementId }
        : kind === "submitPlan"
          ? {
              action: kind,
              entitlementId: lot.entitlementId,
              rowVersion: lot.rowVersion,
              entries,
            }
          : {
              action: kind,
              entitlementId: lot.entitlementId,
              rowVersion: lot.rowVersion,
              designations: entries,
            };
    void mutation.run(async () => {
      await mutation.send(
        endpoint,
        outside ? { ...body, outsideReason: reason } : body,
      );
      saved(
        kind === "issueFirst"
          ? "1차 사용 촉구를 발송했습니다."
          : kind === "submitPlan"
            ? "사용 계획을 제출했습니다."
            : "사용시기를 지정해 통보했습니다.",
      );
    });
  }
  const title =
    kind === "issueFirst"
      ? "1차 사용 촉구 발송"
      : kind === "submitPlan"
        ? "사용 계획 제출"
        : "2차 사용시기 지정";
  return (
    <form
      className="manufacturingForm promotionForm"
      onSubmit={submit}
      aria-label={t(title)}
    >
      <h3>{t(title)}</h3>
      {kind === "issueFirst" && (
        <p>
          {t(
            "미사용 연차를 알리고 10일 안에 사용 계획을 제출하도록 촉구합니다.",
          )}{" "}
          {t("잔여(분)")} {lot.remainingMinutes}
        </p>
      )}
      {kind === "submitPlan" && (
        <p>
          {t("사용 계획 회신 기한")} {first!.planDueOn} / {t("잔여(분)")}{" "}
          {lot.remainingMinutes}
        </p>
      )}
      {required !== null && (
        <p>
          {t("지정해야 할 시간(분)")} {required} / {t("잔여(분)")}{" "}
          {lot.remainingMinutes}
        </p>
      )}
      {kind !== "issueFirst" && (
        <>
          <UsageEditor
            label={kind === "submitPlan" ? "사용 계획" : "지정일"}
            rows={rows}
            change={setRows}
            min={today}
            max={lot.validThrough}
          />
          <p>
            {t("합계(분)")} {sum(entries.filter((row) => row.minutes > 0))}
          </p>
        </>
      )}
      {outside && (
        <TextField
          label="법정 기간 밖 발송 사유"
          hint="법정 기간 밖에 발송하면 사용촉진 요건을 충족하지 않습니다."
          required
          maxLength={300}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      )}
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      <div>
        <ActionButton type="submit" primary pending={mutation.busy}>
          {t(
            kind === "issueFirst"
              ? "1차 촉구 발송"
              : kind === "submitPlan"
                ? "계획 제출"
                : "지정 통보 발송",
          )}
        </ActionButton>
      </div>
    </form>
  );
}

function Detail({
  lot,
  today,
  self,
  saved,
}: {
  lot: LeavePromotionLot | undefined;
  today: string;
  self: boolean;
  saved: (message: string) => void;
}) {
  const { t } = useLanguage();
  if (!lot)
    return (
      <GridPanel title="사용촉진 상세">
        <p>{t("확인할 연차를 목록에서 선택하세요.")}</p>
      </GridPanel>
    );
  const facts: [string, string][] = [
    [
      "사원",
      lot.employee.employeeNo +
        " / " +
        lot.employee.name +
        " / " +
        lot.employee.orgName,
    ],
    ["적용 기준", t(rules[lot.schedule.rule])],
    ["사용 기간", lot.validFrom + " ~ " + lot.validThrough],
    ["부여(분)", String(lot.minutes)],
    ["잔여(분)", String(lot.remainingMinutes)],
    [
      "1차 촉구 법정 기간",
      lot.schedule.firstStart + " ~ " + lot.schedule.firstEnd,
    ],
    ["2차 지정 기한", lot.schedule.secondDeadline],
    ["진행 상태", t(statuses[lot.status])],
  ];
  return (
    <GridPanel title={t("사용촉진 상세") + " / " + lot.validThrough}>
      <div className="promotionDetail">
        <dl className="manufacturingFields promotionFacts">
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{t(label)}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <h3>{t("통보 이력")}</h3>
        <NoticeHistory notices={lot.notices} self={self} saved={saved} />
        {lot.plan && (
          <p>
            {t("사용 계획")} / {lot.plan.submittedOn} /{" "}
            {t(lot.plan.onTime ? "기한 안 제출" : "기한 후 제출")} /{" "}
            {usageText(lot.plan.entries)}
          </p>
        )}
        <ActionForm
          key={lot.entitlementId + ":" + lot.rowVersion}
          lot={lot}
          today={today}
          self={self}
          saved={saved}
        />
      </div>
    </GridPanel>
  );
}

function Desk() {
  const { t } = useLanguage();
  const unauthorized = useSessionExpiry();
  const navigate = useGuardedNavigation();
  const [view, setView] = useState<"self" | "manage">("self");
  const [stage, setStage] = useState<"due" | "all">("due");
  const [selectedId, setSelectedId] = useState("");
  const [notice, setNotice] = useState("");
  const remote = useRemote<LeavePromotionWorkspace>(
    endpoint + "?" + new URLSearchParams({ view, stage }),
    unauthorized,
  );
  const data = remote.data;
  const active = data?.view ?? view;
  const self = active === "self";
  const rows = useMemo(
    () =>
      (data?.lots ?? []).map((lot) => ({
        id: lot.entitlementId,
        employee: lot.employee.employeeNo + " / " + lot.employee.name,
        kind: t(leaveAccrualLabels[lot.kind]),
        validThrough: lot.validThrough,
        remaining: lot.remainingMinutes,
        next: t(actions[lot.nextAction]),
        dueOn: lot.dueOn ?? "-",
        status: t(statuses[lot.status]),
      })),
    [data, t],
  );
  const loadRows = useCallback(
    async (start: number, end: number) => ({
      rows: rows.slice(start, end),
      total: rows.length,
    }),
    [rows],
  );
  const columns: GridColumn[] = [
    ...(self ? [] : [column("employee", "사원")]),
    column("kind", "발생 구분"),
    { ...column("validThrough", "사용 기한"), kind: "date" },
    column("remaining", "잔여(분)"),
    column("next", "다음 처리"),
    { ...column("dueOn", "처리 기한"), kind: "date" },
    column("status", "진행 상태"),
  ];
  function switchView(next: typeof view) {
    if (next === active) return;
    navigate(() => {
      setView(next);
      setSelectedId("");
      setNotice("");
    });
  }
  function saved(message: string) {
    setNotice(message);
    remote.reload();
  }
  return (
    <>
      {data?.canManage && data.canSelf && (
        <nav className="inboxActions" aria-label={t("연차 사용촉진 업무")}>
          <ActionButton aria-pressed={self} onClick={() => switchView("self")}>
            {t("내 사용촉진 통보")}
          </ActionButton>
          <ActionButton
            aria-pressed={!self}
            onClick={() => switchView("manage")}
          >
            {t("사용촉진 관리")}
          </ActionButton>
        </nav>
      )}
      {!self && (
        <section
          className="inboxPanel promotionFilter"
          aria-label={t("사용촉진 대상 조건")}
        >
          <SelectField
            label="조회 대상"
            value={stage}
            options={[
              { id: "due", label: t("통보가 필요한 연차") },
              { id: "all", label: t("사용 기간 중인 전체 연차") },
            ]}
            onChange={(next) =>
              navigate(() => {
                setStage(next as typeof stage);
                setSelectedId("");
              })
            }
          />
        </section>
      )}
      {!data && <FetchState {...remote} />}
      {notice && <p role="status">{t(notice)}</p>}
      {data && (
        <GridLayout>
          <GridPanel title={self ? "내 연차 사용촉진" : "사용촉진 대상 연차"}>
            {rows.length ? (
              <div className="workspaceGridArea manufacturingGrid">
                <DataGrid
                  key={active + stage}
                  mode="browse"
                  label={t(self ? "내 연차 사용촉진" : "사용촉진 대상 연차")}
                  columns={columns}
                  loadRows={loadRows}
                  pageSize={10}
                  singleSelection
                  selectOnRowClick
                  onSelectedIdsChange={(ids) =>
                    navigate(() => {
                      setSelectedId(ids[0] ?? "");
                      setNotice("");
                    })
                  }
                />
              </div>
            ) : (
              <p className="manufacturingEmpty">
                {t(
                  self
                    ? "법정 연차 원장에 반영한 연차가 없습니다."
                    : "조건에 맞는 연차가 없습니다.",
                )}
              </p>
            )}
          </GridPanel>
          <Detail
            lot={data.lots.find((lot) => lot.entitlementId === selectedId)}
            today={data.today}
            self={self}
            saved={saved}
          />
        </GridLayout>
      )}
    </>
  );
}

export default function LeavePromotionPage() {
  return (
    <PageShell
      title="연차 사용촉진"
      permission="leave.self"
      currentHref="/leave-promotion"
    >
      <Desk />
    </PageShell>
  );
}
