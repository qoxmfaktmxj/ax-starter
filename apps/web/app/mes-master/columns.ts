import type { MesLotRule, MesMasters } from "@/packages/contracts/mes";
import { businessDate } from "@/packages/core/time-zone";
import type { GridColumn } from "@/packages/grid/DataGrid";
import { column } from "@/packages/grid/Table";
import { lossNames } from "../MesStatus";

// 처음 등록하는 순서다. 공정과 작업표준이 있어야 배포하고, 나머지는 현장 기록과 집계에 쓴다.
export const tabs = {
  process: "공정",
  standard: "작업표준",
  equipment: "설비",
  reason: "사유",
  shift: "근무조",
  lotRule: "로트 채번",
} as const;
export type Tab = keyof typeof tabs;
export type Translate = (text: string) => string;

export const weekdays = ["월", "화", "수", "목", "금", "토", "일"];
export const reasonKinds = { STOP: "정지", DEFECT: "불량" } as const;

/** 규칙대로 오늘 처음 발급하는 로트 번호. 실제 번호는 배포할 때 서버가 정한다. */
export function lotExample({
  prefix,
  period,
  digits,
}: Pick<MesLotRule, "prefix" | "period" | "digits">) {
  const today = businessDate().replaceAll("-", "").slice(2);
  const date = today.slice(0, { DAY: 6, MONTH: 4, YEAR: 2 }[period]);
  return prefix + date + "-" + "1".padStart(digits, "0");
}

const wide = (field: string, label: string, minWidth: number): GridColumn => ({
  ...column(field, label),
  minWidth,
});
const code = wide("code", "코드", 110);
const name = wide("name", "명칭", 140);
const active = wide("active", "사용 여부", 90);
export const columns: Record<Tab, GridColumn[]> = {
  process: [
    code,
    name,
    wide("setup", "준비(분)", 90),
    wide("cycle", "개당 표준(초)", 120),
    active,
  ],
  standard: [
    wide("code", "라우팅", 130),
    wide("item", "완제품", 200),
    wide("count", "공정 수", 80),
    wide("state", "작업표준", 100),
  ],
  equipment: [code, name, wide("workCenter", "작업장", 200)],
  reason: [
    wide("kind", "구분", 80),
    code,
    name,
    wide("loss", "손실 구분", 110),
    active,
  ],
  shift: [
    wide("code", "코드", 80),
    wide("name", "명칭", 100),
    wide("hours", "근무 시간", 120),
    wide("days", "요일", 150),
    active,
  ],
  lotRule: [
    wide("code", "품목 코드", 130),
    wide("name", "품목", 160),
    wide("example", "번호 예", 150),
    wide("shelf", "유효일수", 90),
  ],
};

const master = (row?: { code: string; name: string }) =>
  row ? row.code + " / " + row.name : "-";

export function rowsFor(tab: Tab, data: MesMasters, t: Translate) {
  const use = (value: boolean) => t(value ? "사용" : "사용 안 함");
  switch (tab) {
    case "process":
      return data.processes.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        setup: String(row.setupMinutes),
        cycle: row.cycleSeconds,
        active: use(row.active),
      }));
    case "standard":
      return data.routings.map((row) => ({
        id: row.id,
        code: row.code,
        item: master(data.items.find((item) => item.id === row.productId)),
        count: String(row.operations.length),
        state: t(row.standard ? "등록함" : "미등록"),
      }));
    case "equipment":
      return data.equipment.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        workCenter: master(
          data.workCenters.find((center) => center.id === row.workCenterId),
        ),
      }));
    case "reason":
      return data.reasons.map((row) => ({
        id: row.id,
        kind: t(reasonKinds[row.kind]),
        code: row.code,
        name: row.name,
        loss: row.loss ? t(lossNames[row.loss]) : "-",
        active: use(row.active),
      }));
    case "shift":
      return data.shifts.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        hours: row.startsAt + " ~ " + row.endsAt,
        days: row.weekdays.map((day) => t(weekdays[day - 1])).join(", "),
        active: use(row.active),
      }));
    case "lotRule":
      return data.items.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        example: row.lotRule
          ? lotExample(row.lotRule)
          : t("작업지시 코드 사용"),
        shelf: String(row.lotRule?.shelfLifeDays ?? "-"),
      }));
  }
}
