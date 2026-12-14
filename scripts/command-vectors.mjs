// 멱등 명령 해시 입력 벡터를 만든다. Rust 커널(crates/kernel/tests/command.rs)과 각 업무 모듈의 hash_input 시험이 읽는다.
// 사용법:
//   pnpm exec tsx scripts/command-vectors.mjs            # 모든 모듈과 커널 직렬화 벡터
//   pnpm exec tsx scripts/command-vectors.mjs projects   # 지정한 모듈만
// 각 호출 지점(모듈 계획 0.2절 표)의 실제 Zod 스키마로 본문을 파싱하고, 호출 지점과 같은 식으로 해시 입력을 만든 뒤
// approvals/service.ts의 digest(= sha256(JSON.stringify))와 JSON.stringify 결과를 함께 적는다.
// 본문은 스키마를 읽어 자동으로 만든다(한글과 앞뒤 공백, optional 생략, null, 배열 순서 반전, default, transform).
// DB, 네트워크, 비밀값을 쓰지 않는다. 모든 값은 가상 값이다.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { digest } from "../packages/server/approvals/service.ts";
import { quoteWithholding } from "../packages/server/payroll/withholding.ts";
import { policyEdit } from "../packages/contracts/approval-policies.ts";
import {
  decisionCommand,
  submitCommand,
  withdrawCommand,
} from "../packages/contracts/approvals.ts";
import { assetCommand } from "../packages/contracts/assets.ts";
import {
  benefitDecisionCommand,
  benefitPolicyCommand,
  benefitRequestCommand,
  benefitWithdrawCommand,
} from "../packages/contracts/benefits.ts";
import { chatCommand } from "../packages/contracts/chat.ts";
import { corporationCommand } from "../packages/contracts/corporations.ts";
import { workCalendarCommand } from "../packages/contracts/day-work.ts";
import { educationRequestSave } from "../packages/contracts/education-requests.ts";
import { batchSaveRequest } from "../packages/contracts/employees.ts";
import { exportRequest } from "../packages/contracts/exports.ts";
import {
  financeAccountSave,
  financeAllocateCredit,
  financeBankMatch,
  financeBankSave,
  financeClosePeriod,
  financeIssueCredit,
  financeJournalPost,
  financeJournalSave,
  financePurchaseInvoice,
  financeRefundCredit,
  financeReviewPeriod,
  financeSettle,
} from "../packages/contracts/finance.ts";
import { hrRegisterCommand } from "../packages/contracts/hr-register.ts";
import { inventoryLotCommand } from "../packages/contracts/inventory-lot.ts";
import { inventoryValuationCommand } from "../packages/contracts/inventory-valuation.ts";
import {
  applyLeaveAccrualCommand,
  reviewLeaveAccrualCommand,
} from "../packages/contracts/leave-accrual-workspace.ts";
import { leavePromotionCommand } from "../packages/contracts/leave-promotion.ts";
import { leaveCommand } from "../packages/contracts/leave.ts";
import { maintenanceCommand } from "../packages/contracts/maintenance.ts";
import { planningCommand } from "../packages/contracts/manufacturing-planning.ts";
import { manufacturingCommand } from "../packages/contracts/manufacturing.ts";
import { nationalHolidayCommand } from "../packages/contracts/national-holidays.ts";
import { nonconformanceCommand } from "../packages/contracts/nonconformance.ts";
import { departmentCommand } from "../packages/contracts/org-master.ts";
import { organizationUpdate } from "../packages/contracts/organization.ts";
import { payScheduleCommand } from "../packages/contracts/pay-schedule.ts";
import { payrollProfileCommand } from "../packages/contracts/payroll-profiles.ts";
import { payrollTaxProfileCommand } from "../packages/contracts/payroll-tax-profiles.ts";
import { payrollCommand } from "../packages/contracts/payroll.ts";
import { performanceCommand } from "../packages/contracts/performance.ts";
import { personnelCommand } from "../packages/contracts/personnel.ts";
import { projectCommand } from "../packages/contracts/projects.ts";
import { purchaseReturnCommand } from "../packages/contracts/purchase-return.ts";
import { rfqCommand, rfqCreate } from "../packages/contracts/purchasing-rfq.ts";
import {
  fulfillmentCommand,
  orderCommand,
  purchaseSave,
} from "../packages/contracts/purchasing.ts";
import { recruitmentCommand } from "../packages/contracts/recruiting.ts";
import { reorganizationCommand } from "../packages/contracts/reorganization.ts";
import {
  completeTrainingTarget,
  publishTrainingRequirement,
} from "../packages/contracts/required-training.ts";
import { retirementCommand } from "../packages/contracts/retirement.ts";
import { salesTaxInvoiceCommand } from "../packages/contracts/sales-tax-invoice.ts";
import { salesCommand } from "../packages/contracts/sales.ts";
import { severanceCommand } from "../packages/contracts/severance-workspace.ts";
import { subcontractCommand } from "../packages/contracts/subcontract.ts";
import {
  trainingCourseCommand,
  trainingOfferingCommand,
} from "../packages/contracts/training.ts";
import {
  assignWorkRegimeCommand,
  closeWorkRegimeCommand,
} from "../packages/contracts/work-regimes.ts";

const outDir = fileURLToPath(
  new URL("../crates/kernel/tests/fixtures/command-vectors/", import.meta.url),
);
const kernelOut = fileURLToPath(
  new URL("../crates/kernel/tests/fixtures/json-vectors.json", import.meta.url),
);

// 경로와 재조회 값 등 본문 밖에서 해시에 들어가는 고정 값.
const PATH_ID = "c0000000-0000-4000-8000-000000000001";
const EMPLOYEE_ID = "c0000000-0000-4000-8000-000000000002";

// ---------- 스키마에서 본문 만들기 ----------

let seq = 0;
const uuid = (n) =>
  `a0000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const HEX64 =
  "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

// 날짜는 만들 때마다 하루씩 늘려 시작일과 종료일, 중복 금지 조건을 함께 맞춘다.
function dayOf(n) {
  return new Date(Date.UTC(2026, 0, 1 + (n % 300))).toISOString().slice(0, 10);
}
function stringCandidates() {
  const n = ++seq;
  return [
    ` 가상 값 ${n} `,
    uuid(n),
    dayOf(n),
    "2026-12-14",
    "2026-12",
    "2026-12-14T09:00:00.000Z",
    "2026-12-14T09:00:00Z",
    `${dayOf(n)}T09:00`,
    `${dayOf(n)}T09:00:00`,
    "2026",
    "09:00",
    `user${n}@example.invalid`,
    ` ab-${n} `,
    `AB_${n}`,
    `A${n}`,
    "ABC",
    "1000",
    "1",
    "0",
    "1000.00",
    "-1000",
    "10.5",
    "0.5",
    HEX64,
    "0123456789",
    "+821012345678",
    `<msg-${n}@example.invalid>`,
    "가",
    "a",
  ];
}
const NUMBERS = [1, 2, 3, 10, 100, 1000, 0, 0.5, 1.5, 12, 2026, 2147483647, -1];

const def = (s) => s._zod.def;
const ok = (s, v) => s.safeParse(v).success;
function pick(s, candidates) {
  for (const c of candidates) if (ok(s, c)) return c;
  return candidates[0];
}
function lengthBounds(d) {
  let min = 0;
  let max = Infinity;
  for (const c of d.checks ?? []) {
    const cd = c._zod.def;
    if (cd.check === "min_length") min = cd.minimum;
    if (cd.check === "max_length") max = cd.maximum;
    if (cd.check === "length_equals") min = max = cd.length;
  }
  return { min, max };
}

function gen(s) {
  const d = def(s);
  switch (d.type) {
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "readonly":
    case "catch":
    case "nonoptional":
      return gen(d.innerType);
    case "pipe": {
      const v = gen(d.in);
      if (ok(s, v)) return v;
      const inner = def(unwrap(d.in)).type;
      if (inner === "string") return pick(s, stringCandidates());
      if (inner === "number") return pick(s, NUMBERS);
      return v;
    }
    case "lazy":
      return gen(d.getter());
    case "object": {
      const out = {};
      for (const [k, v] of Object.entries(d.shape)) {
        const value = gen(v);
        if (value !== undefined) out[k] = value;
      }
      return repair((v) => ok(s, v), d.shape, out);
    }
    case "array": {
      const { min, max } = lengthBounds(d);
      const n = Math.min(Math.max(min, 2), max);
      return Array.from({ length: n }, () => gen(d.element));
    }
    case "tuple":
      return d.items.map(gen);
    case "union": {
      for (const o of d.options) {
        const v = gen(o);
        if (ok(o, v)) return v;
      }
      return gen(d.options[0]);
    }
    case "intersection":
      return { ...gen(d.left), ...gen(d.right) };
    case "string":
      return pick(s, stringCandidates());
    case "number": {
      const n = pick(s, NUMBERS);
      return d.coerce ? String(n) : n;
    }
    case "boolean":
      return true;
    case "literal":
      return d.values[0];
    case "enum":
      return Object.values(d.entries)[0];
    case "null":
      return null;
    case "undefined":
      return undefined;
    case "record":
      return {};
    default:
      return ` 가상 값 ${++seq} `;
  }
}

// 객체 단위 refine을 맞추려고 optional 키 제거, boolean 반전, enum과 숫자 후보, null을 한두 단계까지 시도한다.
function repair(test, shape, obj) {
  if (test(obj)) return obj;
  const tries = [];
  for (const [k, fs] of Object.entries(shape ?? {})) {
    const f = flags(fs);
    const u = def(unwrap(fs));
    if (f.optional || f.hasDefault)
      tries.push((o) => {
        const c = { ...o };
        delete c[k];
        return c;
      });
    if (u.type === "boolean") tries.push((o) => ({ ...o, [k]: !o[k] }));
    if (u.type === "enum")
      for (const v of Object.values(u.entries))
        tries.push((o) => ({ ...o, [k]: v }));
    if (u.type === "number")
      for (const n of NUMBERS) tries.push((o) => ({ ...o, [k]: n }));
    if (f.nullable) tries.push((o) => ({ ...o, [k]: null }));
  }
  for (const t of tries) {
    const c = t(obj);
    if (test(c)) return c;
  }
  for (const t1 of tries)
    for (const t2 of tries) {
      const c = t2(t1(obj));
      if (test(c)) return c;
    }
  return obj;
}

// 최상위 union과 intersection 안 union은 선택지마다 본문을 따로 만든다.
function branches(s) {
  const d = def(s);
  if (d.type === "union") return d.options.flatMap(branches);
  if (d.type === "pipe") return branches(d.in);
  if (d.type === "intersection") {
    const out = [];
    for (const l of branches(d.left))
      for (const r of branches(d.right)) out.push({ ...l, ...r });
    return out;
  }
  const base = gen(s);
  // action이 enum인 선택지는 값마다 operation이 다르므로 값마다 본문을 만든다.
  const action = d.type === "object" ? d.shape.action : undefined;
  if (action && def(unwrap(action)).type === "enum")
    return Object.values(def(unwrap(action)).entries).map((value) => ({
      ...base,
      action: value,
    }));
  return [base];
}

// ---------- 변형 ----------

function flags(s) {
  const f = { optional: false, nullable: false, hasDefault: false };
  let cur = s;
  for (;;) {
    const d = def(cur);
    if (d.type === "optional") f.optional = true;
    else if (d.type === "nullable") f.nullable = true;
    else if (d.type === "default" || d.type === "prefault") f.hasDefault = true;
    else if (!["readonly", "catch"].includes(d.type)) return f;
    cur = d.innerType;
  }
}
function unwrap(s) {
  let cur = s;
  for (;;) {
    const d = def(cur);
    if (
      [
        "optional",
        "nullable",
        "default",
        "prefault",
        "readonly",
        "catch",
        "nonoptional",
      ].includes(d.type)
    )
      cur = d.innerType;
    else if (d.type === "pipe") cur = d.in;
    else if (d.type === "lazy") cur = d.getter();
    else return cur;
  }
}
function shapeFor(s, value) {
  const u = unwrap(s);
  const d = def(u);
  if (d.type === "object") return d.shape;
  if (d.type === "intersection")
    return { ...shapeFor(d.left, value), ...shapeFor(d.right, value) };
  if (d.type === "union") {
    const hit = d.options.find((o) => ok(o, value)) ?? d.options[0];
    return shapeFor(hit, value);
  }
  return {};
}
function elementOf(s) {
  const d = def(unwrap(s));
  return d.type === "array" ? d.element : undefined;
}
function collect(s, value, path, out, depth = 0) {
  if (depth > 4 || !s) return;
  if (Array.isArray(value)) {
    if (value.length >= 2) out.push({ kind: "reverse", path });
    const el = elementOf(s);
    if (value.length && el) collect(el, value[0], [...path, 0], out, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    const shape = shapeFor(s, value);
    for (const [k, v] of Object.entries(value)) {
      const fs = shape[k];
      if (!fs) continue;
      const f = flags(fs);
      if (f.hasDefault) out.push({ kind: "default", path: [...path, k] });
      else if (f.optional) out.push({ kind: "omit", path: [...path, k] });
      if (f.nullable && v !== null)
        out.push({ kind: "null", path: [...path, k] });
      collect(fs, v, [...path, k], out, depth + 1);
    }
  }
}
function applyVariant(body, { kind, path }) {
  const copy = structuredClone(body);
  const parent = path.slice(0, -1).reduce((o, k) => o[k], copy);
  const last = path.at(-1);
  if (kind === "reverse") {
    const target = path.length ? parent[last] : copy;
    target.reverse();
  } else if (kind === "null") parent[last] = null;
  else delete parent[last];
  return copy;
}
const pathName = (path) =>
  path
    .map((k) => (typeof k === "number" ? `[${k}]` : `.${k}`))
    .join("")
    .slice(1) || "$";

// ---------- 호출 지점 목록 ----------

const parse = (schema) => (body) => schema.parse(body);
// safeParse 후 data를 쓰는 지점. 실패는 해시 대상이 아니다.
const safe = (schema) => (body) => {
  const r = schema.safeParse(body);
  if (!r.success) throw r.error;
  return r.data;
};
const whole = (d) => d;
const prefixed = (prefix) => (d) => prefix + d.action;
const fixed = (name) => () => name;

// module: TS packages/server 아래 디렉터리. kind: command(공통 command()), inline(command_results 직접), outside(command_results 밖).
const entries = [
  {
    module: "approvals",
    kind: "command",
    op: fixed("policy.publish"),
    site: "packages/server/approvals/policies.ts:219-228",
    composition: "policyEdit.extend({ requestId }).parse(body) 전체",
    schema: policyEdit.extend({ requestId: z.uuid() }),
    build: whole,
  },
  {
    module: "approvals",
    kind: "command",
    op: fixed("approval.decision"),
    site: "packages/server/approvals/service.ts:361-381",
    composition:
      "{ id: 경로 id, input: { ...decisionCommand.parse(body), action: 'decision' } }",
    schema: decisionCommand,
    parse: (b) => ({ ...decisionCommand.parse(b), action: "decision" }),
    build: (input, ctx) => ({ id: ctx.id, input }),
    ctx: { id: PATH_ID },
  },
  {
    module: "approvals",
    kind: "command",
    op: fixed("approval.withdraw"),
    site: "packages/server/approvals/service.ts:361-381",
    composition:
      "{ id: 경로 id, input: { ...withdrawCommand.parse(body), action: 'withdraw' } }",
    schema: withdrawCommand,
    parse: (b) => ({ ...withdrawCommand.parse(b), action: "withdraw" }),
    build: (input, ctx) => ({ id: ctx.id, input }),
    ctx: { id: PATH_ID },
  },
  {
    module: "assets",
    kind: "command",
    op: (d) => "assets." + d.type,
    site: "packages/server/assets/service.ts:137-148",
    composition: "assetCommand.parse(body) 전체",
    schema: assetCommand,
    build: whole,
  },
  {
    module: "attendance",
    kind: "command",
    op: fixed("attendance.calendar.save"),
    site: "packages/server/attendance/calendar.ts:102-119",
    composition: "workCalendarCommand.parse(body) 전체",
    schema: workCalendarCommand,
    build: whole,
  },
  {
    module: "attendance",
    kind: "command",
    op: fixed("attendance.calendar.national"),
    site: "packages/server/attendance/national-holidays.ts:194-207",
    composition: "nationalHolidayCommand.parse(body) 전체",
    schema: nationalHolidayCommand,
    build: whole,
  },
  {
    module: "attendance",
    kind: "command",
    op: fixed("attendance.regime.assign"),
    site: "packages/server/attendance/regimes.ts:273-287",
    composition: "assignWorkRegimeCommand.safeParse(body).data 전체",
    schema: assignWorkRegimeCommand,
    parse: safe(assignWorkRegimeCommand),
    build: whole,
  },
  {
    module: "attendance",
    kind: "command",
    op: fixed("attendance.regime.close"),
    site: "packages/server/attendance/regimes.ts:367-393",
    composition: "closeWorkRegimeCommand.safeParse(body).data 전체",
    schema: closeWorkRegimeCommand,
    parse: safe(closeWorkRegimeCommand),
    build: whole,
  },
  {
    module: "education-requests",
    kind: "command",
    op: fixed("education.submit"),
    site: "packages/server/education-requests/approval.ts:118-136",
    composition: "{ id: 경로 id, input: submitCommand.parse(body) }",
    schema: submitCommand,
    build: (input, ctx) => ({ id: ctx.id, input }),
    ctx: { id: PATH_ID },
  },
  ...[
    ["finance.bank.register", financeBankSave, "finance/bank.ts:181-189"],
    ["finance.bank.match", financeBankMatch, "finance/bank.ts:275-283"],
    ["finance.credit.issue", financeIssueCredit, "finance/credits.ts:275-283"],
    [
      "finance.credit.allocate",
      financeAllocateCredit,
      "finance/credits.ts:400-408",
    ],
    [
      "finance.credit.refund",
      financeRefundCredit,
      "finance/credits.ts:485-493",
    ],
    [
      "finance.period.review",
      financeReviewPeriod,
      "finance/periods.ts:182-190",
    ],
    ["finance.period.close", financeClosePeriod, "finance/periods.ts:224-232"],
    ["finance.account.save", financeAccountSave, "finance/service.ts:123-131"],
    ["finance.journal.save", financeJournalSave, "finance/service.ts:547-555"],
    ["finance.journal.post", financeJournalPost, "finance/service.ts:584-592"],
    [
      "finance.purchase.invoice",
      financePurchaseInvoice,
      "finance/settlements.ts:174-182",
    ],
    ["finance.settle", financeSettle, "finance/settlements.ts:397-405"],
  ].map(([name, schema, site]) => ({
    module: "finance",
    kind: "command",
    op: fixed(name),
    site: "packages/server/" + site,
    composition: "parse(body) 전체",
    schema,
    build: whole,
  })),
  {
    module: "leave",
    kind: "command",
    op: fixed("leave.statutory.review"),
    site: "packages/server/leave/accrual.ts:295-310",
    composition: "reviewLeaveAccrualCommand.safeParse(body).data 전체",
    schema: reviewLeaveAccrualCommand,
    parse: safe(reviewLeaveAccrualCommand),
    build: whole,
  },
  {
    module: "leave",
    kind: "command",
    op: fixed("leave.statutory.apply"),
    site: "packages/server/leave/accrual.ts:382-402",
    composition: "applyLeaveAccrualCommand.safeParse(body).data 전체",
    schema: applyLeaveAccrualCommand,
    parse: safe(applyLeaveAccrualCommand),
    build: whole,
  },
  {
    module: "leave",
    kind: "command",
    op: prefixed("leave.promotion."),
    site: "packages/server/leave/promotion.ts:495-555",
    composition: "leavePromotionCommand.safeParse(body).data 전체",
    schema: leavePromotionCommand,
    parse: safe(leavePromotionCommand),
    build: whole,
  },
  {
    module: "maintenance",
    kind: "command",
    op: prefixed("maintenance."),
    site: "packages/server/maintenance/service.ts:187-208",
    composition: "maintenanceCommand.parse(body) 전체",
    schema: maintenanceCommand,
    build: whole,
  },
  {
    module: "manufacturing",
    kind: "command",
    op: fixed("manufacturing.lot.open"),
    site: "packages/server/manufacturing/lot.ts:585-599",
    composition: "inventoryLotCommand.parse(body) 전체",
    schema: inventoryLotCommand,
    build: whole,
  },
  {
    module: "manufacturing",
    kind: "command",
    op: prefixed("manufacturing.nonconformance."),
    site: "packages/server/manufacturing/nonconformance.ts:392-467",
    composition: "nonconformanceCommand.parse(body) 전체",
    schema: nonconformanceCommand,
    build: whole,
  },
  {
    module: "manufacturing",
    kind: "command",
    op: prefixed("manufacturing.plan."),
    site: "packages/server/manufacturing/planning.ts:318-351",
    composition: "planningCommand.parse(body) 전체",
    schema: planningCommand,
    build: whole,
  },
  {
    module: "manufacturing",
    kind: "command",
    op: prefixed("manufacturing."),
    site: "packages/server/manufacturing/service.ts:638-657",
    composition: "manufacturingCommand.parse(body) 전체",
    schema: manufacturingCommand,
    build: whole,
  },
  {
    module: "manufacturing",
    kind: "command",
    op: fixed("manufacturing.valuation.open"),
    site: "packages/server/manufacturing/valuation.ts:310-328",
    composition: "inventoryValuationCommand.parse(body) 전체",
    schema: inventoryValuationCommand,
    build: whole,
  },
  {
    module: "org-master",
    kind: "command",
    op: prefixed("org.corporation."),
    site: "packages/server/org-master/corporations.ts:84-97",
    composition: "corporationCommand.safeParse(body).data 전체",
    schema: corporationCommand,
    parse: safe(corporationCommand),
    build: whole,
  },
  {
    module: "org-master",
    kind: "command",
    op: prefixed("org.reorganization."),
    site: "packages/server/org-master/reorganization.ts:429-442",
    composition: "reorganizationCommand.safeParse(body).data 전체",
    schema: reorganizationCommand,
    parse: safe(reorganizationCommand),
    build: whole,
  },
  {
    module: "org-master",
    kind: "command",
    op: fixed("org.master.save"),
    site: "packages/server/org-master/service.ts:72-86",
    composition: "departmentCommand.safeParse(body).data 전체",
    schema: departmentCommand,
    parse: safe(departmentCommand),
    build: whole,
  },
  {
    module: "payroll",
    kind: "command",
    op: prefixed("payroll.schedule."),
    site: "packages/server/payroll/pay-schedule.ts:156-173",
    composition: "payScheduleCommand.safeParse(body).data 전체",
    schema: payScheduleCommand,
    parse: safe(payScheduleCommand),
    build: whole,
  },
  {
    module: "payroll",
    kind: "command",
    op: prefixed("payroll."),
    site: "packages/server/payroll/service.ts:848-914, :642-649",
    composition:
      "payrollCommand.safeParse(body).data 전체. calculate이고 withholding에 inputs가 있으면 quoteWithholding 결과로 재구성한 증빙(:878-906)",
    schema: payrollCommand,
    parse: safe(payrollCommand),
    patch: payrollPatch,
    build: payrollRecorded,
  },
  {
    module: "payroll-tax-profiles",
    kind: "command",
    op: prefixed("payroll.taxProfile."),
    site: "packages/server/payroll-tax-profiles/service.ts:205-241",
    composition: "payrollTaxProfileCommand.safeParse(body).data 전체",
    schema: payrollTaxProfileCommand,
    parse: safe(payrollTaxProfileCommand),
    build: whole,
  },
  {
    module: "performance",
    kind: "command",
    op: prefixed("performance."),
    site: "packages/server/performance/service.ts:191-387",
    composition: "performanceCommand.safeParse(body).data 전체",
    schema: performanceCommand,
    parse: safe(performanceCommand),
    build: whole,
  },
  {
    module: "projects",
    kind: "command",
    op: prefixed("projects."),
    site: "packages/server/projects/service.ts:196-209",
    composition: "projectCommand.parse(body) 전체",
    schema: projectCommand,
    build: whole,
  },
  {
    module: "purchasing",
    kind: "command",
    op: fixed("purchase.return.create"),
    site: "packages/server/purchasing/returns.ts:266-285",
    composition: "purchaseReturnCommand.parse(body) 전체",
    schema: purchaseReturnCommand,
    build: whole,
  },
  {
    module: "purchasing",
    kind: "command",
    op: fixed("purchase.rfq.create"),
    site: "packages/server/purchasing/rfq.ts:119-131",
    composition:
      "{ approvalId, supplierIds: [...supplierIds].sort() } (UTF-16 코드 단위 기본 정렬)",
    schema: rfqCreate,
    build: (input) => ({
      approvalId: input.approvalId,
      supplierIds: [...input.supplierIds].sort(),
    }),
    extra: (base) => [
      {
        name: "mixed-case-sort",
        body: {
          ...base,
          supplierIds: [
            "b0000000-0000-4000-8000-000000000001",
            "B0000000-0000-4000-8000-000000000002",
            "a0000000-0000-4000-8000-000000000003",
            "A0000000-0000-4000-8000-000000000004",
          ],
        },
      },
    ],
  },
  {
    module: "purchasing",
    kind: "command",
    op: prefixed("purchase.rfq."),
    site: "packages/server/purchasing/rfq.ts:284-297",
    composition: "{ id: 경로 id, ...rfqCommand.parse(body) } (경로 id가 첫 키)",
    schema: rfqCommand,
    build: (input, ctx) => ({ id: ctx.id, ...input }),
    ctx: { id: PATH_ID },
  },
  {
    module: "purchasing",
    kind: "command",
    op: fixed("purchase.save"),
    site: "packages/server/purchasing/service.ts:103-115",
    composition: "purchaseSave.parse(body) 전체",
    schema: purchaseSave,
    build: whole,
  },
  {
    module: "purchasing",
    kind: "command",
    op: fixed("purchase.submit"),
    site: "packages/server/purchasing/service.ts:209-220",
    composition: "{ id: 경로 id, input: submitCommand.parse(body) }",
    schema: submitCommand,
    build: (input, ctx) => ({ id: ctx.id, input }),
    ctx: { id: PATH_ID },
  },
  {
    module: "purchasing",
    kind: "command",
    op: fixed("purchase.order.create"),
    site: "packages/server/purchasing/service.ts:442-458",
    composition:
      "{ id: 경로 id, supplierId, lines } (lines는 sourceLineId.localeCompare로 정렬한 parse 결과)",
    schema: orderCommand,
    build: (input, ctx) => ({
      id: ctx.id,
      supplierId: input.supplierId,
      lines: [...input.lines].sort((a, b) =>
        a.sourceLineId.localeCompare(b.sourceLineId),
      ),
    }),
    ctx: { id: PATH_ID },
    extra: (base) => [
      {
        name: "mixed-case-sort",
        body: {
          ...base,
          lines: [
            "B0000000-0000-4000-8000-000000000001",
            "a0000000-0000-4000-8000-000000000002",
            "AA000000-0000-4000-8000-000000000003",
            "aa000000-0000-4000-8000-000000000003",
            "0a000000-0000-4000-8000-000000000005",
          ].map((sourceLineId, i) => ({ sourceLineId, quantity: i + 1 })),
        },
      },
    ],
  },
  {
    module: "purchasing",
    kind: "command",
    op: (d) =>
      d.action === "confirm"
        ? "purchase.order.confirm"
        : "purchase.receipt.create",
    site: "packages/server/purchasing/service.ts:467-484",
    composition: "{ approvalId: 경로 id, ...fulfillmentCommand.parse(body) }",
    schema: fulfillmentCommand,
    build: (input, ctx) => ({ approvalId: ctx.id, ...input }),
    ctx: { id: PATH_ID },
  },
  {
    module: "retirement",
    kind: "command",
    op: prefixed("severance."),
    site: "packages/server/retirement/severance.ts:339-353",
    composition: "severanceCommand.safeParse(body).data 전체",
    schema: severanceCommand,
    parse: safe(severanceCommand),
    build: whole,
  },
  {
    module: "sales",
    kind: "command",
    op: prefixed("sales."),
    site: "packages/server/sales/service.ts:340-357",
    composition: "salesCommand.parse(body) 전체",
    schema: salesCommand,
    build: whole,
  },
  {
    module: "sales",
    kind: "command",
    op: prefixed("sales.taxInvoice."),
    site: "packages/server/sales/tax-invoices.ts:318-330",
    composition: "salesTaxInvoiceCommand.parse(body) 전체",
    schema: salesTaxInvoiceCommand,
    build: whole,
  },
  {
    module: "subcontract",
    kind: "command",
    op: prefixed("subcontract."),
    site: "packages/server/subcontract/service.ts:223-236",
    composition: "subcontractCommand.parse(body) 전체",
    schema: subcontractCommand,
    build: whole,
  },
  {
    module: "training",
    kind: "command",
    op: fixed("training.requirement.assign"),
    site: "packages/server/training/requirements.ts:121-138",
    composition: "publishTrainingRequirement.safeParse(body).data 전체",
    schema: publishTrainingRequirement,
    parse: safe(publishTrainingRequirement),
    build: whole,
  },
  {
    module: "training",
    kind: "command",
    op: fixed("training.target.complete"),
    site: "packages/server/training/requirements.ts:186-199",
    composition: "completeTrainingTarget.safeParse(body).data 전체",
    schema: completeTrainingTarget,
    parse: safe(completeTrainingTarget),
    build: whole,
  },
  {
    module: "training",
    kind: "command",
    op: fixed("training.course.save"),
    site: "packages/server/training/service.ts:141-155",
    composition: "trainingCourseCommand.safeParse(body).data 전체",
    schema: trainingCourseCommand,
    parse: safe(trainingCourseCommand),
    build: whole,
  },
  {
    module: "training",
    kind: "command",
    op: fixed("training.offering.save"),
    site: "packages/server/training/service.ts:190-205",
    composition: "trainingOfferingCommand.safeParse(body).data 전체",
    schema: trainingOfferingCommand,
    parse: safe(trainingOfferingCommand),
    build: whole,
  },
  // 인라인 멱등(command_results 직접 조회/저장)
  {
    module: "employees",
    kind: "inline",
    op: fixed("employee.batch"),
    site: "apps/web/app/api/employees/batch/route.ts:18, packages/server/employees/service.ts:222-224",
    composition: "batchSaveRequest.parse(body).changes 배열(요청 순서 그대로)",
    schema: batchSaveRequest,
    build: (request) => request.changes,
  },
  {
    module: "organization",
    kind: "inline",
    op: fixed("organization.update"),
    site: "apps/web/app/api/organization/route.ts:30, packages/server/organization/service.ts:254-257",
    composition: "[kind, targetId, employeeId, rowVersion]",
    schema: organizationUpdate,
    parse: safe(organizationUpdate),
    build: ({ kind, targetId, employeeId, rowVersion }) => [
      kind,
      targetId,
      employeeId,
      rowVersion,
    ],
  },
  {
    module: "hr-register",
    kind: "inline",
    op: fixed("hr.register"),
    site: "apps/web/app/api/hr-register/route.ts:35, packages/server/hr-register/service.ts:326-328",
    composition: "hrRegisterCommand.parse(body) 전체",
    schema: hrRegisterCommand,
    build: whole,
  },
  {
    module: "education-requests",
    kind: "inline",
    op: fixed("education.draft.save"),
    site: "packages/server/education-requests/service.ts:293-296",
    composition: "educationRequestSave.parse(body) 전체",
    schema: educationRequestSave,
    build: whole,
  },
  {
    module: "personnel",
    kind: "inline",
    op: fixed("personnel.change"),
    site: "apps/web/app/api/personnel/route.ts:35, packages/server/personnel/service.ts:326",
    composition: "personnelCommand.parse(body) 전체",
    schema: personnelCommand,
    build: whole,
  },
  {
    module: "recruiting",
    kind: "inline",
    op: fixed("recruiting.change"),
    site: "apps/web/app/api/recruiting/route.ts:35, packages/server/recruiting/service.ts:330-332",
    composition: "recruitmentCommand.parse(body) 전체",
    schema: recruitmentCommand,
    build: whole,
  },
  {
    module: "leave",
    kind: "inline",
    op: fixed("leave.change"),
    site: "apps/web/app/api/leave/route.ts:29, packages/server/leave/service.ts:874-876",
    composition: "leaveCommand.parse(body) 전체",
    schema: leaveCommand,
    build: whole,
  },
  {
    module: "payroll-profiles",
    kind: "inline",
    op: fixed("payroll.profile"),
    site: "apps/web/app/api/payroll-profiles/route.ts:35, packages/server/payroll-profiles/service.ts:270-274",
    composition:
      "payrollProfileCommand.parse(payrollProfileCommand.parse(body)) 전체(route와 service가 두 번 parse)",
    schema: payrollProfileCommand,
    parse: (b) => payrollProfileCommand.parse(payrollProfileCommand.parse(b)),
    build: whole,
  },
  {
    module: "retirement",
    kind: "inline",
    op: fixed("retirement.change"),
    site: "apps/web/app/api/retirement/route.ts:35, packages/server/retirement/service.ts:476-478",
    composition: "retirementCommand.parse(body) 전체",
    schema: retirementCommand,
    build: whole,
  },
  {
    module: "chat",
    kind: "inline",
    op: (d) => `chat.${d.action}`,
    site: "packages/server/chat/service.ts:470-481",
    composition: "[employeeId(재조회 계정 값), chatCommand.parse(body)]",
    schema: chatCommand,
    build: (cmd, ctx) => [ctx.employeeId, cmd],
    ctx: { employeeId: EMPLOYEE_ID },
  },
  // command_results 밖의 멱등
  {
    module: "benefits",
    kind: "outside",
    op: fixed("benefits.policy.save"),
    site: "packages/server/benefits/service.ts:321-323, :391-398",
    composition: "[cmd.id ?? '', cmd] (benefit_commands.signature)",
    schema: benefitPolicyCommand,
    parse: safe(benefitPolicyCommand),
    build: (cmd) => [cmd.id ?? "", cmd],
  },
  {
    module: "benefits",
    kind: "outside",
    op: fixed("benefits.request.submit"),
    site: "packages/server/benefits/service.ts:321-323, :491-498",
    composition: "[cmd.policyId, cmd] (benefit_commands.signature)",
    schema: benefitRequestCommand,
    parse: safe(benefitRequestCommand),
    build: (cmd) => [cmd.policyId, cmd],
  },
  {
    module: "benefits",
    kind: "outside",
    op: fixed("benefits.request.decide"),
    site: "packages/server/benefits/service.ts:321-323, :616-623",
    composition: "[경로 id, cmd] (benefit_commands.signature)",
    schema: benefitDecisionCommand,
    parse: safe(benefitDecisionCommand),
    build: (cmd, ctx) => [ctx.id, cmd],
    ctx: { id: PATH_ID },
  },
  {
    module: "benefits",
    kind: "outside",
    op: fixed("benefits.request.withdraw"),
    site: "packages/server/benefits/service.ts:321-323, :701-708",
    composition: "[경로 id, cmd] (benefit_commands.signature)",
    schema: benefitWithdrawCommand,
    parse: safe(benefitWithdrawCommand),
    build: (cmd, ctx) => [ctx.id, cmd],
    ctx: { id: PATH_ID },
  },
  {
    module: "exports",
    kind: "outside",
    op: fixed("export"),
    site: "apps/web/app/api/exports/route.ts:16, packages/server/exports/service.ts:22-30",
    composition: "{ format, query, selectedIds } (export_jobs.payload_hash)",
    schema: exportRequest,
    build: (r) => ({
      format: r.format,
      query: r.query,
      selectedIds: r.selectedIds,
    }),
  },
];

// payroll calculate: 수동 간이세액 입력은 서버 견적과 같아야 통과한다(service.ts:866-877).
function payrollPatch(body) {
  if (body.action !== "calculate" || !body.withholding?.inputs) return body;
  const quote = quoteWithholding(body.payDate, body.withholding.inputs);
  return {
    ...body,
    withholding: {
      ...body.withholding,
      expectedTax: quote.incomeTax,
      sourceSha256: quote.sourceSha256,
    },
  };
}
// packages/server/payroll/service.ts:856-906 recorded와 같은 식.
function payrollRecorded(data) {
  if (data.action !== "calculate") return data;
  const requested = data.withholding;
  const selected = requested && "inputs" in requested ? requested : undefined;
  const quote = selected
    ? quoteWithholding(data.payDate, selected.inputs)
    : undefined;
  const manualEvidence =
    quote && selected
      ? {
          itemCode: selected.itemCode,
          incomeTax: quote.incomeTax,
          rate: quote.rate,
          effectiveFrom: quote.effectiveFrom,
          sourceSha256: quote.sourceSha256,
          sourceUrl: quote.sourceUrl,
          source: "manual",
          ...(selected.overrideReason
            ? { overrideReason: selected.overrideReason }
            : {}),
        }
      : undefined;
  return {
    ...data,
    withholding: manualEvidence
      ? { ...manualEvidence, localTaxItemCode: selected?.localTaxItemCode }
      : data.withholding,
  };
}

// ---------- 실행 ----------

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function capture(entry, name, body) {
  const parsed = (entry.parse ?? parse(entry.schema))(body);
  const input = entry.build(parsed, entry.ctx ?? {});
  const serialized = JSON.stringify(input);
  const hash = digest(input);
  if (hash !== sha256(serialized)) throw new Error("digest mismatch");
  return {
    operation: entry.op(parsed),
    case: {
      name,
      body,
      ...(entry.ctx ? { ctx: entry.ctx } : {}),
      serialized,
      sha256: hash,
    },
  };
}

function run(entry) {
  const ops = new Map();
  const rejected = [];
  const add = (name, body) => {
    try {
      const { operation, case: c } = capture(entry, name, body);
      if (!ops.has(operation)) ops.set(operation, []);
      ops.get(operation).push(c);
    } catch (error) {
      rejected.push({
        name,
        error: String(error?.issues?.[0]?.message ?? error),
      });
    }
  };
  for (const [i, raw] of branches(entry.schema).entries()) {
    const parser = entry.parse ?? parse(entry.schema);
    const accepts = (v) => {
      try {
        parser(entry.patch ? entry.patch(v) : v);
        return true;
      } catch {
        return false;
      }
    };
    const fixedRaw = repair(accepts, shapeFor(entry.schema, raw), raw);
    const base = entry.patch ? entry.patch(fixedRaw) : fixedRaw;
    const tag = `b${i}`;
    if (
      !(() => {
        try {
          (entry.parse ?? parse(entry.schema))(base);
          return true;
        } catch (error) {
          rejected.push({
            name: `${tag}:base`,
            error: JSON.stringify(error?.issues ?? String(error)).slice(0, 400),
          });
          return false;
        }
      })()
    )
      continue;
    add(`${tag}:base`, base);
    const variants = [];
    collect(entry.schema, base, [], variants);
    for (const v of variants)
      add(`${tag}:${v.kind}:${pathName(v.path)}`, applyVariant(base, v));
    for (const x of entry.extra?.(base) ?? []) add(`${tag}:${x.name}`, x.body);
  }
  return { ops, rejected };
}

// 커널 직렬화 기본 벡터: Rust가 input을 serde_json으로 읽어 JSON.stringify와 같은 바이트를 내는지 본다.
function kernelVectors() {
  const inputs = [
    '{"b":1,"a":2,"c":{"z":null,"y":[3,2,1]}}',
    '{"text":"가상 값 \\"따옴표\\" \\\\ / \\u0000\\u0001\\u001f\\b\\f\\n\\r\\t\\u007f\\u2028\\u2029 😀 é"}',
    '{"empty":{},"list":[],"nested":[[1,[2,[]]],{"k":[{"x":"y"}]}]}',
    "[1.0,-0,-0.0,0.1,1.5,100,1e21,1e20,123456789012345678901234,1e-7,1.5e-7,0.000001,5e-324,1.7976931348623157e308]",
    "[9007199254740991,9007199254740993,-9007199254740993,18446744073709551615,-9223372036854775808,2147483647]",
    "[0.30000000000000004,1.25e+25,1E3,12.50,3.14159,123e-20,1.7e-6,2e-6,4.35,0.1e1]",
    '{"t":true,"f":false,"n":null,"s":"","k":"한글 키"}',
    '{"한글":"키","":"빈 키","a b":1}',
  ];
  return inputs.map((input) => {
    const serialized = JSON.stringify(JSON.parse(input));
    return { input, serialized, sha256: sha256(serialized) };
  });
}

const selected = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const modules = new Map();
let failed = false;
for (const entry of entries) {
  if (selected.length && !selected.includes(entry.module)) continue;
  const { ops, rejected } = run(entry);
  const baseRejected = rejected.filter((r) => r.name.endsWith(":base"));
  if (baseRejected.length)
    console.warn(`${entry.module} ${entry.site}: 기본 본문 거부`, baseRejected);
  if (!ops.size) {
    console.error(`${entry.module} ${entry.site}: 채집한 사례가 없습니다`);
    failed = true;
  }
  if (!modules.has(entry.module)) modules.set(entry.module, []);
  for (const [operation, cases] of ops)
    modules.get(entry.module).push({
      operation,
      kind: entry.kind,
      site: entry.site,
      composition: entry.composition,
      ...(entry.ctx ? { ctx: entry.ctx } : {}),
      cases,
      rejectedVariants: rejected
        .filter((r) => !r.name.endsWith(":base"))
        .map((r) => r.name),
    });
}
for (const [module, operations] of modules) {
  const file = `${outDir}${module}.json`;
  writeFileSync(
    file,
    JSON.stringify(
      { module, generatedBy: "scripts/command-vectors.mjs", operations },
      null,
      2,
    ) + "\n",
  );
  const cases = operations.reduce((n, o) => n + o.cases.length, 0);
  console.log(`${module}: operation ${operations.length}개, 사례 ${cases}개`);
}
if (!selected.length) {
  writeFileSync(kernelOut, JSON.stringify(kernelVectors(), null, 2) + "\n");
  console.log("kernel: json-vectors.json");
}
if (failed) process.exit(1);
