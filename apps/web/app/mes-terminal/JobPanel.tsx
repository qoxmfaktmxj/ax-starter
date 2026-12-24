"use client";

import { useState, type RefObject } from "react";
import type { MesTerminal } from "@/packages/contracts/mes";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { Notice } from "@/packages/ui/workspace/Notice";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import {
  remaining,
  shown,
  useDuration,
  workState,
  WorkState,
} from "../MesStatus";
import { useDraft } from "../PageShell";
import { JobDialog, type Ask } from "./JobDialog";
import type { Job } from "./JobList";

/** 선택한 작업의 상태와 수량, 현장 명령. */
export function JobPanel({
  job,
  data,
  at,
  machine,
  worker,
  heading,
  back,
  begin,
  settled,
  done,
}: {
  job: Job;
  data: MesTerminal;
  at: number;
  machine?: MesTerminal["equipment"][number];
  worker: string;
  heading: RefObject<HTMLHeadingElement | null>;
  back: () => void;
  begin: () => void;
  /** 성공과 실패 모두 최신 상태를 다시 읽는다. */
  settled: () => void;
  done: (message: string) => void;
}) {
  const { t, dateFormat } = useLanguage();
  const duration = useDuration();
  const { mutation, capture, clear } = useDraft();
  const [ask, setAsk] = useState<Ask & { open: boolean; nonce: number }>({
    kind: "report",
    open: false,
    nonce: 0,
  });
  const show = (next: Ask) => {
    begin();
    mutation.setError("");
    setAsk((last) => ({ ...next, open: true, nonce: last.nonce + 1 }));
  };
  const close = () => {
    clear();
    setAsk((last) => ({ ...last, open: false }));
  };
  const act = (command: object, message: string) => {
    begin();
    void mutation.run(async () => {
      try {
        await mutation.send("/api/mes/terminal", {
          orgId: data.orgId,
          operationId: job.id,
          rowVersion: job.order.rowVersion,
          worker: worker.trim() || undefined,
          ...command,
        });
      } finally {
        settled();
      }
      close();
      done(message);
      heading.current?.focus({ preventScroll: true });
    });
  };

  const { state, order } = job;
  const unit = " " + order.item.unit;
  const left = Number(remaining(job) ?? 0);
  const processed = Number(job.good) + Number(job.scrap);
  const working = state === "RUNNING" || state === "STOPPED";
  const station = data.equipment.find((row) => row.id === job.equipmentId);
  // 재개는 단말에서 고른 설비, 없으면 정지하기 전 설비에서 한다.
  const target = state === "STOPPED" ? (machine ?? station) : machine;
  const placed = !data.equipment.length || Boolean(target);
  const unfed = job.materials.find((row) => row.tracked && row.fed === "0");
  const hint =
    state === "WAITING" && !job.ready
      ? t("앞 공정을 완료하면 시작할 수 있습니다.")
      : (state === "WAITING" || state === "STOPPED") && !placed
        ? t("위에서 설비를 선택하세요.")
        : state === "DONE"
          ? t("완료한 공정입니다. 입고는 생산 담당이 생산 현황에서 처리합니다.")
          : working && job.ordinal > 1 && left > 0
            ? t("앞 공정에서 받은 수량을 모두 보고하면 완료할 수 있습니다.")
            : working && processed > 0 && unfed
              ? formatMessage(t("{0} 로트를 투입하면 완료할 수 있습니다."), [
                  unfed.name,
                ])
              : "";
  const completable =
    !(job.ordinal > 1 && left > 0) && !(processed > 0 && unfed);
  const facts: [string, string][] = [
    ["품목", order.item.code + " / " + order.item.name],
    ["로트 번호", order.lotCode],
    ["납기", order.dueOn ?? "-"],
    [
      "표준 시간",
      formatMessage(t("준비 {0}분, 개당 {1}초"), [
        job.setupMinutes,
        job.cycleSeconds,
      ]),
    ],
  ];
  const counts: [string, string][] = [
    ["남은 수량", remaining(job) ?? "-"],
    ["작업 수량", job.input ?? "-"],
    ["양품", job.good],
    ["불량", job.scrap],
  ];
  return (
    <section
      className="inboxPanel mesJob"
      aria-label={t("선택한 작업")}
      // 창의 입력도 여기로 올라온다. 세션이 끝나면 적던 값을 남긴다.
      onInput={({ target }) => {
        if (target instanceof HTMLInputElement && target.form)
          capture(target.form);
      }}
    >
      <div className="mesJobHead">
        <ActionButton className="mesJobBack" onClick={back}>
          {t("작업지시 목록")}
        </ActionButton>
        <h2 ref={heading} tabIndex={-1}>
          {order.code + " / " + job.ordinal + ". " + job.name}
        </h2>
        <WorkState state={workState(job)} />
        {working && job.since && (
          <span>
            {[
              duration((at - Date.parse(job.since)) / 1000),
              job.reason,
              station?.name,
            ]
              .filter(Boolean)
              .join(" / ")}
          </span>
        )}
        {state === "DONE" && job.completedAt && (
          <span>{dateFormat.format(new Date(job.completedAt))}</span>
        )}
      </div>
      <dl className="mesCounts">
        {counts.map(([label, value]) => (
          <div key={label}>
            <dt>{t(label)}</dt>
            <dd>
              {formatDecimal(value)}
              {value !== "-" && <small>{unit}</small>}
            </dd>
          </div>
        ))}
      </dl>
      {state !== "DONE" && (
        <div className="mesActions">
          {!working && (
            <ActionButton
              size="large"
              primary
              pending={mutation.busy}
              disabled={!job.ready || !placed}
              onClick={() =>
                act(
                  { action: "start", equipmentId: target?.id },
                  t("작업을 시작했습니다."),
                )
              }
            >
              {t("작업 시작")}
              {target && <small>{target.name}</small>}
            </ActionButton>
          )}
          {state === "STOPPED" && (
            <ActionButton
              size="large"
              primary={left > 0}
              pending={mutation.busy}
              disabled={!placed}
              onClick={() =>
                act(
                  { action: "resume", equipmentId: target?.id },
                  t("작업을 재개했습니다."),
                )
              }
            >
              {t("작업 재개")}
              {target && <small>{target.name}</small>}
            </ActionButton>
          )}
          {working && (
            <ActionButton
              size="large"
              primary={state === "RUNNING" && left > 0}
              disabled={mutation.busy || left <= 0}
              onClick={() => show({ kind: "report" })}
            >
              {t("실적 보고")}
            </ActionButton>
          )}
          {state === "RUNNING" && (
            <ActionButton
              size="large"
              disabled={mutation.busy}
              onClick={() => show({ kind: "stop" })}
            >
              {t("작업 정지")}
            </ActionButton>
          )}
          {working && (
            <ActionButton
              size="large"
              primary={left <= 0}
              disabled={mutation.busy || !completable}
              onClick={() => show({ kind: "complete" })}
            >
              {t("공정 완료")}
            </ActionButton>
          )}
        </div>
      )}
      {hint && <p>{hint}</p>}
      {!ask.open && <Notice tone="error">{t(mutation.error)}</Notice>}
      {job.materials.length > 0 && (
        <>
          <h3>{t("투입 자재")}</h3>
          <ul className="mesMaterials">
            {job.materials.map((row) => (
              <li key={row.itemId}>
                <span>
                  <strong>{row.name}</strong>
                  <br />
                  {row.code}
                </span>
                <span>
                  {t("필요") +
                    " " +
                    formatDecimal(
                      shown(
                        Number(row.quantity) *
                          Number(job.input ?? order.quantity),
                      ),
                    ) +
                    " " +
                    row.unit}
                  <br />
                  {row.tracked
                    ? t("투입") + " " + formatDecimal(row.fed) + " " + row.unit
                    : t("보고한 수량만큼 자동 차감")}
                </span>
                {row.tracked && (
                  <ActionButton
                    size="large"
                    primary={working && row.fed === "0"}
                    disabled={mutation.busy || state === "WAITING"}
                    aria-label={row.name + " " + t("로트 투입")}
                    onClick={() => show({ kind: "feed", material: row })}
                  >
                    {t("로트 투입")}
                  </ActionButton>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {job.instruction && (
        <>
          <h3>{t("작업 지시문")}</h3>
          <p className="mesInstruction">{job.instruction}</p>
        </>
      )}
      <dl className="manufacturingFields rfqFacts">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{t(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <JobDialog
        key={ask.nonce}
        ask={ask}
        job={job}
        reasons={data.reasons}
        act={act}
        frame={{
          open: ask.open,
          pending: mutation.busy,
          onCancel: close,
          returnFocusRef: heading,
        }}
        error={mutation.error}
      />
    </section>
  );
}
