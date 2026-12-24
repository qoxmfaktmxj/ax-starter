"use client";

import type {
  MesEvent,
  MesEventKind,
  MesOrder,
} from "@/packages/contracts/mes";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { FetchState } from "../PageShell";
import type { useLive } from "../useLive";

const kinds = {
  START: "작업 시작",
  FEED: "자재 투입",
  REPORT: "실적 보고",
  STOP: "작업 정지",
  RESUME: "작업 재개",
  COMPLETE: "공정 완료",
} satisfies Record<MesEventKind, string>;

/** 현장 기록. 고치지 않고 취소만 한다. */
export function Events({
  order,
  history,
  cancel,
}: {
  order: MesOrder;
  history: ReturnType<typeof useLive<MesEvent[]>>;
  cancel: (event: MesEvent) => void;
}) {
  const { t, dateFormat } = useLanguage();
  const events = history.last;
  // 서버와 같은 기준이다. 보고는 다음 공정이 시작되면, 모든 기록은 마감하면 취소할 수 없다.
  const cancellable = (event: MesEvent) => {
    if (order.state === "CLOSED" || event.voided) return false;
    if (event.kind === "FEED") return true;
    const position = order.operations.findIndex(
      (row) => row.id === event.operationId,
    );
    return (
      event.kind === "REPORT" &&
      order.operations
        .slice(position + 1)
        .every((row) => row.state === "WAITING")
    );
  };
  const content = (event: MesEvent) =>
    [
      event.kind === "REPORT" &&
        t("양품") +
          " " +
          formatDecimal(event.good) +
          ", " +
          t("불량") +
          " " +
          formatDecimal(event.scrap),
      event.kind === "FEED" &&
        (event.lot ?? "") + " " + formatDecimal(event.quantity),
      event.reason,
      event.note,
    ]
      .filter(Boolean)
      .join(" / ");
  return (
    <section aria-label={t("현장 기록")}>
      <h3>{t("현장 기록")}</h3>
      {history.error && <FetchState {...history} />}
      {!events ? (
        !history.error && <FetchState reload={history.reload} />
      ) : !events.length ? (
        <p>{t("아직 현장 기록이 없습니다.")}</p>
      ) : (
        <div className="mesTable" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {["시각", "공정", "구분", "내용", "설비", "작업자", "취소"].map(
                  (label) => (
                    <th scope="col" key={label}>
                      {t(label)}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <td>{dateFormat.format(new Date(event.at))}</td>
                  <td>
                    {
                      order.operations.find(
                        (row) => row.id === event.operationId,
                      )?.name
                    }
                  </td>
                  <td>{t(kinds[event.kind])}</td>
                  <td>
                    {event.voided ? <s>{content(event)}</s> : content(event)}
                  </td>
                  <td>{event.equipment ?? "-"}</td>
                  <td>{event.worker ?? "-"}</td>
                  <td>
                    {event.voided
                      ? t("취소함") + ": " + event.voided.note
                      : cancellable(event) && (
                          <ActionButton
                            size="compact"
                            onClick={() => cancel(event)}
                          >
                            {t("기록 취소")}
                          </ActionButton>
                        )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
