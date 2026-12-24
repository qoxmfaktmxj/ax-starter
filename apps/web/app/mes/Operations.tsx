"use client";

import type { MesOrder, MesOrders } from "@/packages/contracts/mes";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { useDuration, workState, WorkState } from "../MesStatus";

/** 공정별 상태와 수량, 투입한 자재. */
export function Operations({
  order,
  data,
  at,
}: {
  order: MesOrder;
  data: MesOrders;
  at: number;
}) {
  const { t } = useLanguage();
  const duration = useDuration();
  const name = (rows: { id: string; name: string }[], id: string | null) =>
    rows.find((row) => row.id === id)?.name;
  return (
    <section aria-label={t("공정")}>
      <h3>{t("공정")}</h3>
      <div className="mesTable" tabIndex={0}>
        <table>
          <thead>
            <tr>
              {[
                "공정",
                "작업장/설비",
                "상태",
                "받은 수량",
                "양품",
                "불량",
                "투입 자재",
              ].map((label) => (
                <th scope="col" key={label}>
                  {t(label)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {order.operations.map((row) => (
              <tr key={row.id}>
                <td>{row.ordinal + ". " + row.name}</td>
                <td>
                  {[
                    name(data.workCenters, row.workCenterId),
                    name(data.equipment, row.equipmentId),
                  ]
                    .filter(Boolean)
                    .join(" / ")}
                </td>
                <td>
                  <WorkState state={workState(row)} />{" "}
                  {(row.state === "RUNNING" || row.state === "STOPPED") &&
                    row.since &&
                    [duration((at - Date.parse(row.since)) / 1000), row.reason]
                      .filter(Boolean)
                      .join(" / ")}
                </td>
                <td data-number="">{formatDecimal(row.input ?? "-")}</td>
                <td data-number="">{formatDecimal(row.good)}</td>
                <td data-number="">{formatDecimal(row.scrap)}</td>
                <td>
                  {row.materials
                    .map(
                      (material) =>
                        material.name +
                        " " +
                        (material.tracked
                          ? formatDecimal(material.fed) + " " + material.unit
                          : t("자동 차감")),
                    )
                    .join(", ") || "-"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
