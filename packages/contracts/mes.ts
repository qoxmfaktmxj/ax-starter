import { z } from "zod";
import type { ManufacturingBom, ManufacturingRouting } from "./manufacturing";

const id = z.uuid();
const code = z.string().trim().min(1).max(40);
const name = z.string().trim().min(1).max(120);
const instruction = z.string().trim().max(1000);
const version = z.int().positive();
const amount = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/);
const quantity = amount.refine((value) => Number(value) > 0);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const times = {
  setupMinutes: z.int().min(0).max(1440),
  cycleSeconds: quantity,
  instruction,
};
const base = { orgId: id, requestId: id };
const master = {
  ...base,
  // 수정할 행. 새로 등록할 때는 비운다.
  edit: z.object({ id, rowVersion: version }).optional(),
  code,
  name,
  active: z.boolean(),
};

export const mesMasterCommand = z.discriminatedUnion("action", [
  z.object({ ...master, action: z.literal("process"), ...times }),
  z.object({
    ...master,
    action: z.literal("shift"),
    startsAt: clock,
    endsAt: clock,
    breakStartsAt: clock.optional(),
    breakEndsAt: clock.optional(),
    // 1은 월요일, 7은 일요일
    weekdays: z.array(z.int().min(1).max(7)).min(1).max(7),
  }),
  z.object({
    ...master,
    action: z.literal("reason"),
    kind: z.enum(["DEFECT", "STOP"]),
    loss: z.enum(["PLANNED", "BREAKDOWN", "SETUP", "WAIT"]).optional(),
  }),
  z.object({
    ...base,
    action: z.literal("equipment"),
    equipmentId: id,
    workCenterId: id.optional(),
  }),
  z.object({
    ...base,
    action: z.literal("lotRule"),
    itemId: id,
    rowVersion: version.optional(),
    prefix: z.string().trim().min(1).max(20),
    period: z.enum(["DAY", "MONTH", "YEAR"]),
    digits: z.int().min(2).max(6),
    shelfLifeDays: z.int().min(1).max(36500).optional(),
  }),
  z.object({
    ...base,
    action: z.literal("standard"),
    routingId: id,
    rowVersion: version.optional(),
    steps: z
      .array(
        z.object({ processId: id, ...times, materialIds: z.array(id).max(50) }),
      )
      .min(1)
      .max(30),
  }),
]);

export const mesOrderCommand = z.discriminatedUnion("action", [
  z.object({
    ...base,
    action: z.literal("release"),
    orderId: id,
    dueOn: z.iso.date().optional(),
  }),
  z.object({
    ...base,
    action: z.literal("withdraw"),
    orderId: id,
    rowVersion: version,
  }),
  z.object({
    ...base,
    action: z.literal("void"),
    eventId: id,
    rowVersion: version,
    note: z.string().trim().min(1).max(500),
  }),
  z.object({
    ...base,
    action: z.literal("receive"),
    orderId: id,
    rowVersion: version,
  }),
]);

// rowVersion은 작업지시의 버전이다. 공정이 순서대로 진행되므로 한 버전으로 충돌을 가린다.
const work = {
  ...base,
  operationId: id,
  rowVersion: version,
  worker: z.string().trim().max(20).optional(),
};
export const mesTerminalCommand = z.discriminatedUnion("action", [
  z.object({
    ...work,
    action: z.literal("start"),
    equipmentId: id.optional(),
  }),
  z.object({
    ...work,
    action: z.literal("resume"),
    equipmentId: id.optional(),
  }),
  z.object({
    ...work,
    action: z.literal("feed"),
    itemId: id,
    lotCode: z.string().trim().min(1).max(60),
    quantity,
  }),
  z.object({
    ...work,
    action: z.literal("report"),
    good: amount,
    scrap: amount,
    reasonId: id.optional(),
  }),
  z.object({
    ...work,
    action: z.literal("stop"),
    reasonId: id,
    note: z.string().trim().max(500),
    // 누르는 것을 잊었을 때만 보낸다. 마지막 시작이나 재개보다 앞설 수 없다.
    minutesAgo: z.int().min(0).max(20160).optional(),
  }),
  z.object({ ...work, action: z.literal("complete") }),
]);

export type MesMasterCommand = z.infer<typeof mesMasterCommand>;
export type MesOrderCommand = z.infer<typeof mesOrderCommand>;
export type MesTerminalCommand = z.infer<typeof mesTerminalCommand>;
export type MesLoss = "PLANNED" | "BREAKDOWN" | "SETUP" | "WAIT";
export type MesOperationState = "WAITING" | "RUNNING" | "STOPPED" | "DONE";
// READY는 모든 공정이 끝나 입고를 기다린다는 뜻이다.
export type MesOrderState = "WAITING" | "RUNNING" | "READY" | "CLOSED";
export type MesEventKind =
  | "START"
  | "FEED"
  | "REPORT"
  | "STOP"
  | "RESUME"
  | "COMPLETE";

export type MesMaster = { id: string; code: string; name: string };
type Editable = MesMaster & { active: boolean; rowVersion: number };
type Times = {
  setupMinutes: number;
  cycleSeconds: string;
  instruction: string;
};
type Scope = {
  orgId: string | null;
  organizations: { id: string; name: string }[];
};
export type MesProcess = Editable & Times;
export type MesShift = Editable & {
  startsAt: string;
  endsAt: string;
  breakStartsAt: string | null;
  breakEndsAt: string | null;
  weekdays: number[];
};
export type MesReason = Editable & {
  kind: "DEFECT" | "STOP";
  loss: MesLoss | null;
};
export type MesLotRule = {
  prefix: string;
  period: "DAY" | "MONTH" | "YEAR";
  digits: number;
  shelfLifeDays: number | null;
  rowVersion: number;
};
export type MesStep = Times & { processId: string; materialIds: string[] };
export type MesRouting = {
  id: string;
  code: string;
  productId: string;
  operations: ManufacturingRouting["operations"];
  materials: ManufacturingBom["materials"];
  standard: { steps: MesStep[]; rowVersion: number } | null;
};
export type MesMasters = Scope & {
  processes: MesProcess[];
  shifts: MesShift[];
  reasons: MesReason[];
  equipment: (MesMaster & { workCenterId: string | null })[];
  items: (MesMaster & { lotRule: MesLotRule | null })[];
  workCenters: MesMaster[];
  routings: MesRouting[];
};

export type MesItem = MesMaster & { unit: string };
export type MesOperation = Times & {
  id: string;
  ordinal: number;
  name: string;
  workCenterId: string;
  state: MesOperationState;
  // 앞 공정이 끝났고 투입할 양품이 있다.
  ready: boolean;
  equipmentId: string | null;
  // 앞 공정이 끝나기 전에는 투입 수량을 알 수 없다.
  input: string | null;
  good: string;
  scrap: string;
  // 현재 상태가 시작된 시각과 정지 사유
  since: string | null;
  reason: string | null;
  startedAt: string | null;
  completedAt: string | null;
  materials: {
    itemId: string;
    code: string;
    name: string;
    unit: string;
    // 완제품 한 단위에 드는 양
    quantity: string;
    // 로트 추적 자재는 투입한 로트로, 나머지는 처리 수량으로 차감한다.
    tracked: boolean;
    fed: string;
  }[];
};
export type MesOrder = {
  id: string;
  code: string;
  item: MesItem;
  quantity: string;
  lotCode: string;
  dueOn: string | null;
  state: MesOrderState;
  rowVersion: number;
  releasedAt: string;
  closedAt: string | null;
  operations: MesOperation[];
};
export type MesOrders = Scope & {
  workCenters: MesMaster[];
  equipment: MesMaster[];
  // problem이 있으면 배포할 수 없다. 그 이유를 담는다.
  candidates: {
    id: string;
    code: string;
    item: MesItem;
    quantity: string;
    problem: string | null;
  }[];
  // 진행 중인 작업지시 전부와 최근 마감 50건
  orders: MesOrder[];
};
export type MesEvent = {
  id: string;
  operationId: string;
  kind: MesEventKind;
  at: string;
  equipment: string | null;
  // 사번을 적지 않았으면 로그인한 계정의 사원. 연결된 사원이 없으면 비운다.
  worker: string | null;
  reason: string | null;
  good: string;
  scrap: string;
  lot: string | null;
  quantity: string;
  note: string;
  voided: { at: string; note: string } | null;
};

export type MesEquipmentPerformance = MesMaster & {
  workCenterId: string;
  state: "RUNNING" | "STOPPED" | "IDLE";
  since: string | null;
  orderCode: string | null;
  operation: string | null;
  reason: string | null;
  // 근무조가 없으면 비운다.
  plannedSeconds: number | null;
  runSeconds: number;
  good: string;
  scrap: string;
  // 분모가 없거나 0이면 비운다.
  availability: number | null;
  performance: number | null;
  quality: number | null;
  oee: number | null;
};
export type MesPerformance = {
  from: string;
  to: string;
  equipment: MesEquipmentPerformance[];
  stops: {
    id: string;
    name: string;
    loss: MesLoss;
    count: number;
    seconds: number;
  }[];
  defects: { id: string; name: string; count: number; quantity: string }[];
};

export type MesTerminal = Scope & {
  workCenterId: string | null;
  workCenters: MesMaster[];
  // operationId는 이 설비에서 지금 가동 중인 작업이다.
  equipment: (MesMaster & { operationId: string | null })[];
  reasons: (MesMaster & { kind: "DEFECT" | "STOP" })[];
  operations: (MesOperation & {
    order: Omit<MesOrder, "operations">;
    // 작업지시의 전체 공정 수
    count: number;
  })[];
};
