"use client";

import { useState, type CSSProperties } from "react";
import type { MesMaster, MesPerformance } from "@/packages/contracts/mes";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridLayout,
  GridPanel,
} from "@/packages/ui/workspace/Workspace";
import { leaveWorkspace } from "../leaveWorkspace";
import { lossNames, useDuration, WorkState } from "../MesStatus";
import { useGuardedNavigation } from "../NavigationGuard";
import { FetchState } from "../PageShell";
import { useLive } from "../useLive";

const periods = [
  [1, "오늘"],
  [7, "최근 7일"],
  [30, "최근 30일"],
] as const;
const percent = (value: number | null) =>
  value === null ? "-" : (value * 100).toFixed(1) + "%";
/** 막대 길이. 값은 언제나 옆에 글자로 적으므로 100%를 넘는 막대는 끝에서 멈춘다. */
const bar = (ratio: number) =>
  ({ "--bar": Math.min(Math.max(ratio, 0), 1) * 100 + "%" }) as CSSProperties;

function Ranking({
  title,
  empty,
  rows,
}: {
  title: string;
  empty: string;
  rows: { id: string; name: string; detail: string; value: number }[];
}) {
  const { t } = useLanguage();
  const top = Math.max(...rows.map((row) => row.value)) || 1;
  return (
    <GridPanel title={title}>
      {rows.length ? (
        <ol className="mesRanking">
          {rows.map((row) => (
            <li key={row.id}>
              <span>{row.name}</span>
              <span>{row.detail}</span>
              <span className="mesBar" style={bar(row.value / top)} />
            </li>
          ))}
        </ol>
      ) : (
        <p>{t(empty)}</p>
      )}
    </GridPanel>
  );
}

/** 설비의 지금 상태와 기간별 효율, 정지와 불량 순위. */
export function Performance({
  orgId,
  workCenters,
}: {
  orgId: string;
  workCenters: MesMaster[];
}) {
  const { t } = useLanguage();
  const navigate = useGuardedNavigation();
  const duration = useDuration();
  const [days, setDays] = useState(1);
  const live = useLive<MesPerformance>(
    "/api/mes/performance?" +
      new URLSearchParams({ orgId, days: String(days) }),
    30,
  );
  const { data, at } = live;
  const go = (href: string, label: string) => (
    <div>
      <ActionButton onClick={() => navigate(() => leaveWorkspace(href))}>
        {t(label)}
      </ActionButton>
    </div>
  );
  return (
    <section className="lotWorkspace">
      <GridPanel title="설비 효율">
        <div className="manufacturingForm">
          <div className="inboxActions">
            {periods.map(([value, label]) => (
              <ActionButton
                key={value}
                aria-pressed={days === value}
                onClick={() => setDays(value)}
              >
                {t(label)}
              </ActionButton>
            ))}
            {data && <span>{data.from + " ~ " + data.to}</span>}
          </div>
          {live.error && <FetchState {...live} />}
          {!data ? (
            !live.error && <FetchState reload={live.reload} />
          ) : !data.equipment.length ? (
            <>
              <p role="status">
                {t(
                  "작업장에 연결한 설비가 없습니다. 설비를 연결하면 상태와 효율이 나옵니다.",
                )}
              </p>
              {go("/mes-master?tab=equipment", "설비 연결로 이동")}
            </>
          ) : (
            <>
              {data.equipment.every((row) => row.plannedSeconds === null) && (
                <>
                  <p role="status">
                    {t(
                      "사용 중인 근무조가 없어 가동률과 OEE를 계산하지 않았습니다.",
                    )}
                  </p>
                  {go("/mes-master?tab=shift", "근무조 등록으로 이동")}
                </>
              )}
              <div className="mesTable" tabIndex={0}>
                <table>
                  <thead>
                    <tr>
                      {[
                        "설비",
                        "작업장",
                        "지금 상태",
                        "가동/계획",
                        "양품/불량",
                        "가동률",
                        "성능",
                        "양품률",
                        "OEE",
                      ].map((label) => (
                        <th scope="col" key={label}>
                          {t(label)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.equipment.map((row) => (
                      <tr key={row.id}>
                        <td>{row.code + " / " + row.name}</td>
                        <td>
                          {
                            workCenters.find(
                              (center) => center.id === row.workCenterId,
                            )?.name
                          }
                        </td>
                        <td>
                          <WorkState state={row.state} />{" "}
                          {[
                            row.since &&
                              duration((at - Date.parse(row.since)) / 1000),
                            row.orderCode,
                            row.operation,
                            row.reason,
                          ]
                            .filter(Boolean)
                            .join(" / ")}
                        </td>
                        <td data-number="">
                          {duration(row.runSeconds) +
                            " / " +
                            (row.plannedSeconds === null
                              ? "-"
                              : duration(row.plannedSeconds))}
                        </td>
                        <td data-number="">
                          {formatDecimal(row.good) +
                            " / " +
                            formatDecimal(row.scrap)}
                        </td>
                        <td data-number="">{percent(row.availability)}</td>
                        <td data-number="">{percent(row.performance)}</td>
                        <td data-number="">{percent(row.quality)}</td>
                        <td data-number="">
                          {percent(row.oee)}
                          {row.oee !== null && (
                            <span className="mesBar" style={bar(row.oee)} />
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p>
                {t(
                  "가동률 = 가동 / 계획 시간, 성능 = 표준 시간 / 가동 시간, 양품률 = 양품 / 처리 수량, OEE = 세 값의 곱",
                )}
              </p>
            </>
          )}
        </div>
      </GridPanel>
      {data && data.equipment.length > 0 && (
        <GridLayout>
          <Ranking
            title="정지 시간 순위"
            empty="이 기간에 정지한 시간이 없습니다."
            rows={data.stops.map((row) => ({
              id: row.id,
              name: row.name + " (" + t(lossNames[row.loss]) + ")",
              detail:
                duration(row.seconds) +
                " / " +
                formatMessage(t("{0}회"), [row.count]),
              value: row.seconds,
            }))}
          />
          <Ranking
            title="불량 수량 순위"
            empty="이 기간에 보고한 불량이 없습니다."
            rows={data.defects.map((row) => ({
              id: row.id,
              name: row.name,
              detail:
                formatDecimal(row.quantity) +
                " / " +
                formatMessage(t("{0}회"), [row.count]),
              value: Number(row.quantity),
            }))}
          />
        </GridLayout>
      )}
    </section>
  );
}
