"use client";

import type { MesTerminal } from "@/packages/contracts/mes";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { shown, workState, WorkState } from "../MesStatus";

export type Job = MesTerminal["operations"][number];

const rank = ["RUNNING", "STOPPED", "WAITING", "BLOCKED", "DONE"];
/** 지금 손댈 작업이 위로 온다. 같은 상태는 서버가 정한 납기 순서를 지킨다. */
export const inOrder = (jobs: Job[]) =>
  [...jobs].sort(
    (a, b) => rank.indexOf(workState(a)) - rank.indexOf(workState(b)),
  );

export function JobList({
  jobs,
  selected,
  open,
}: {
  jobs: Job[];
  selected: string;
  open: (id: string) => void;
}) {
  const { t } = useLanguage();
  return (
    <section className="inboxPanel mesJobs" aria-label={t("작업지시 목록")}>
      <ul className="inboxRows">
        {jobs.map((job) => (
          <li key={job.id}>
            <button
              type="button"
              aria-pressed={job.id === selected}
              onClick={() => open(job.id)}
            >
              <strong>{job.order.code}</strong>
              <WorkState state={workState(job)} />
              <span>
                {job.ordinal + "/" + job.count + " " + job.name}
                <br />
                {job.order.item.name}
              </span>
              <span className="mesJobCount">
                {formatDecimal(shown(Number(job.good) + Number(job.scrap))) +
                  " / " +
                  formatDecimal(job.input ?? job.order.quantity) +
                  " " +
                  job.order.item.unit}
                <br />
                {job.order.dueOn && t("납기") + " " + job.order.dueOn.slice(5)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
