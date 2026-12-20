import { createHash, randomUUID } from "node:crypto";
import {
  rfqFixture,
  type RfqAction,
  rfqOperation,
  rfqPath,
  returnPath,
  createdRfq,
  appliedRfq,
  savedReturn,
  verifyRfqCommand,
  createRfq,
  applyRfqCommand,
  rfqDetail,
} from "./fixtures/rfq";
import {
  manufacturingCommand,
  type ManufacturingCommand,
} from "../../packages/contracts/manufacturing";
import {
  Factory,
  manufacturingPath,
  executeManufacturing,
  savedManufacturing,
  type MakeInput,
  type FactoryUser,
} from "./fixtures/manufacturing";
import {
  purchaseFixture,
  purchasePath,
  reviewPurchase,
  checkPurchaseCommand,
  makeOrder,
  fulfillOrder,
  orderResult as issuedOrder,
  idResult as purchaseId,
  type PurchaseOperation,
} from "./fixtures/purchasing";
import { retirementCommand } from "../../packages/contracts/retirement";
import { severanceCommand } from "../../packages/contracts/severance-workspace";
import {
  retirementPath,
  severancePath,
  retirementReused,
  expectRetirement,
  expectSeverance,
  seedRetirement,
  removeSeverance,
  payoutAccounts,
  checkSource,
} from "./fixtures/retirement";
import {
  payrollCommand,
  type PayrollCommand,
} from "../../packages/contracts/payroll";
import type { WithholdingQuote } from "../../packages/contracts/payroll-withholding";
import {
  payrollUser as handoffPayrollUser,
  seedKnownSalaryProfiles as seedHandoffSalaries,
} from "./fixtures/payroll";
import {
  payrollRunFixture,
  checkPayrollCommand,
  runResult as payrollRunResult,
  batchResult as payrollBatchResult,
} from "./fixtures/payroll-runs";
import { inventoryValuationCommand } from "../../packages/contracts/inventory-valuation";
import {
  valuationPath,
  valuationAccounts,
  clearValuation,
  valuationFields,
} from "./fixtures/valuation";
import { assetCommand } from "../../packages/contracts/assets";
import { checkAssetCommand, cleanupAssetRows } from "./fixtures/assets";
import { accountId as assetAccountId } from "./fixtures/finance";

// 근태 인계 계정은 자산 권한이 없어 별도 전사 재무 계정에서 네 명령을 검증한다.
import {
  financeBankSave,
  financeBankMatch,
  financeIssueCredit,
  financeAllocateCredit,
  financeRefundCredit,
  financePurchaseInvoice,
  financeSettle,
} from "../../packages/contracts/finance";
import { accountId as flowAccount } from "./fixtures/finance";
import {
  assertKeys as assertFlowKeys,
  FinanceFlow,
  issued as flowIssued,
  journalResult as flowJournal,
} from "./fixtures/finance-flow";
import { payScheduleCommand } from "../../packages/contracts/pay-schedule";
import {
  maintenanceCommand,
  type MaintenanceAction,
} from "../../packages/contracts/maintenance";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  benefitPolicyCommand,
  benefitRequestCommand,
  benefitDecisionCommand,
  benefitWithdrawCommand,
} from "../../packages/contracts/benefits";
import {
  trainingCourseCommand,
  trainingOfferingCommand,
} from "../../packages/contracts/training";
import {
  publishTrainingRequirement,
  completeTrainingTarget,
} from "../../packages/contracts/required-training";
import {
  financeAccountSave,
  financeJournalSave,
  financeJournalPost,
  financeReviewPeriod,
  financeClosePeriod,
} from "../../packages/contracts/finance";
import { payrollTaxProfileCommand } from "../../packages/contracts/payroll-tax-profiles";
import { payrollProfileCommand } from "../../packages/contracts/payroll-profiles";
import { policyEdit } from "../../packages/contracts/approval-policies";
import {
  decisionCommand,
  submitCommand,
  withdrawCommand,
} from "../../packages/contracts/approvals";
import { educationRequestSave } from "../../packages/contracts/education-requests";
import {
  applicantId,
  managerId,
  expectCommand,
  review,
  saveDraft,
  submit,
  savedDraft,
  checkedApproval,
} from "./approval-fixtures";
import { chatCommand } from "../../packages/contracts/chat";
import { corporationCommand } from "../../packages/contracts/corporations";
import { workCalendarCommand } from "../../packages/contracts/day-work";
import { batchSaveRequest } from "../../packages/contracts/employees";
import { hrRegisterCommand } from "../../packages/contracts/hr-register";
import { leaveCommand } from "../../packages/contracts/leave";
import {
  reviewLeaveAccrualCommand,
  applyLeaveAccrualCommand,
} from "../../packages/contracts/leave-accrual-workspace";
import { leavePromotionCommand } from "../../packages/contracts/leave-promotion";
import { shiftDay } from "../../packages/core/day-work";
import { nationalHolidayCommand } from "../../packages/contracts/national-holidays";
import { departmentCommand } from "../../packages/contracts/org-master";
import { performanceCommand } from "../../packages/contracts/performance";
import { personnelCommand } from "../../packages/contracts/personnel";
import { projectCommand } from "../../packages/contracts/projects";
import { recruitmentCommand } from "../../packages/contracts/recruiting";
import { reorganizationCommand } from "../../packages/contracts/reorganization";
import {
  assignWorkRegimeCommand,
  closeWorkRegimeCommand,
} from "../../packages/contracts/work-regimes";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
} from "./harness";
import { salesCommand } from "../../packages/contracts/sales";
import { salesTaxInvoiceCommand } from "../../packages/contracts/sales-tax-invoice";
import { planningCommand } from "../../packages/contracts/manufacturing-planning";
import { nonconformanceCommand } from "../../packages/contracts/nonconformance";
import { subcontractCommand } from "../../packages/contracts/subcontract";
import { inventoryLotCommand } from "../../packages/contracts/inventory-lot";
import upstreams from "./upstreams.json";

// 멱등 명령 회귀(모듈 계획 0.6절 (6)). 전환 기간에는 Next와 Rust 사이 인계를 검사했고,
// Task 10.4에서 Next를 지운 뒤에는 같은 사례를 caddy(포털 경유, upstream 헤더 검사 포함)와
// rust(api:8081 직접) 사이에서 실행한다. 처리한 요청을 다시 보내면 저장 결과를 그대로 돌려주고,
// 같은 요청을 동시에 보내도 업무 행 변경과 성공 감사는 caddy 단독 실행에서 기록한 건수와 같아야 한다.

const ORG_A = "11111111-1111-4111-8111-111111111111";
const OWNER = "00000000-0000-4000-8000-000000000001";
const WORKER = "00000000-0000-4000-8000-000000000002";
const PATH = "/api/projects";
const ROUNDS = 20;
type Side = "caddy" | "rust";

const routes: Record<string, string> = upstreams.routes;
const onRust = (path: string) => (routes[path] ?? upstreams.default) === "rust";

const created = z.object({ id: z.uuid() }).strict();
const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();

let manager: Client;
let actorId: string;

function post(side: Side, body: unknown) {
  return api.via(side, manager).request("POST", PATH, body);
}

// operation 하나의 업무 효과. 행 수와 행 버전 합, 성공 감사, 저장 결과 수.
async function effects(operation: string) {
  const { rows } = await db.query(
    `select
       (select count(*) from projects where created_by = $1)::int as projects,
       (select count(*) from project_tasks where created_by = $1)::int as tasks,
       (select coalesce(sum(row_version), 0) from project_tasks where created_by = $1)::int as versions,
       (select count(*) from project_time_entries where created_by = $1)::int as times,
       (select count(*) from audit_events
          where actor_id = $1 and action = $2 and outcome = 'SUCCESS')::int as audits,
       (select count(*) from command_results
          where actor_id = $1 and operation = $2)::int as results`,
    [actorId, operation],
  );
  return rows[0] as Record<string, number>;
}
function delta(before: Record<string, number>, after: Record<string, number>) {
  return Object.fromEntries(
    Object.entries(after).map(([k, v]) => [k, v - (before[k] ?? 0)]),
  );
}

async function storedHash(operation: string, requestId: string) {
  const { rows } = await db.query(
    `select payload_hash from command_results
      where actor_id = $1 and operation = $2 and idempotency_key = $3`,
    [actorId, operation, requestId],
  );
  return rows[0]?.payload_hash as string | undefined;
}

// 응답의 상태와 본문만 비교한다(correlationId는 요청마다 다르다).
function outcome(res: ApiResponse) {
  if (res.status === 200) return { status: 200, body: created.parse(res.body) };
  const { code, message } = problem.parse(res.body);
  return { status: res.status, body: { code, message } };
}

async function create(body: Record<string, unknown>) {
  const res = await post("caddy", body);
  expect(res.status).toBe(200);
  return created.parse(res.body).id;
}

let projectId: string;
async function newTask() {
  return create({
    action: "task",
    requestId: randomUUID(),
    orgId: ORG_A,
    projectId,
    title: "인계 시험 작업",
    ownerId: OWNER,
  });
}
async function doingTask() {
  const taskId = await newTask();
  await create({
    action: "status",
    requestId: randomUUID(),
    orgId: ORG_A,
    taskId,
    rowVersion: 1,
    status: "DOING",
  });
  return taskId;
}

// operation마다 요청 ID를 받아 본문을 만드는 준비 함수와, 같은 요청 ID로 보낼 다른 본문.
type Case = {
  operation: string;
  prepare: () => Promise<(requestId: string) => Record<string, unknown>>;
  changed: (body: Record<string, unknown>) => Record<string, unknown>;
};
const today = new Date().toISOString().slice(0, 10);
const cases: Case[] = [
  {
    operation: "projects.project",
    prepare: async () => (requestId) => ({
      action: "project",
      requestId,
      orgId: ORG_A,
      title: "  인계 시험 프로젝트  ",
      ownerId: OWNER,
      budget: "100000",
    }),
    changed: (body) => ({ ...body, budget: "200000" }),
  },
  {
    operation: "projects.task",
    prepare: async () => (requestId) => ({
      action: "task",
      requestId,
      orgId: ORG_A,
      projectId,
      title: "인계 시험 작업",
      ownerId: OWNER,
    }),
    changed: (body) => ({ ...body, title: "다른 작업" }),
  },
  {
    operation: "projects.status",
    // 요청마다 TODO 상태의 새 작업이 필요하다.
    prepare: async () => {
      const taskId = await newTask();
      return (requestId) => ({
        action: "status",
        requestId,
        orgId: ORG_A,
        taskId,
        rowVersion: 1,
        status: "DOING",
      });
    },
    changed: (body) => ({ ...body, status: "DONE" }),
  },
  {
    operation: "projects.time",
    prepare: async () => {
      const taskId = await doingTask();
      return (requestId) => ({
        action: "time",
        requestId,
        orgId: ORG_A,
        taskId,
        employeeId: WORKER,
        date: today,
        minutes: 45,
        hourlyRate: "40001",
      });
    },
    changed: (body) => ({ ...body, minutes: 30 }),
  },
];

// Caddy 단독 실행에서 기록한 operation별 업무 효과와 동시 요청 응답 상태.
const baseline = new Map<
  string,
  { effect: Record<string, number>; statuses: number[] }
>();

beforeAll(async () => {
  const username = `handoff-${randomUUID().slice(0, 8)}`;
  manager = await api.createUser({
    username,
    role: "SALES_MANAGER",
    orgId: ORG_A,
    dataScope: "ORG",
  });
  const { rows } = await db.query(
    `select id from app_users where issuer = 'local-password' and subject = $1`,
    [username],
  );
  actorId = rows[0].id;
  projectId = await create({
    action: "project",
    requestId: randomUUID(),
    orgId: ORG_A,
    title: "인계 시험 기준 프로젝트",
    ownerId: OWNER,
    budget: "1000",
  });
});

afterAll(async () => {
  if (actorId) {
    await db.query(`delete from project_time_entries where created_by = $1`, [
      actorId,
    ]);
    await db.query(`delete from project_tasks where created_by = $1`, [
      actorId,
    ]);
    await db.query(`delete from projects where created_by = $1`, [actorId]);
    await db.query(`delete from command_results where actor_id = $1`, [
      actorId,
    ]);
  }
  await api.cleanup();
});

describe("Caddy 단독 기준", () => {
  for (const c of cases)
    it(`${c.operation}: 재전송, 동시 요청, 다른 본문`, async () => {
      // 1회 실행의 업무 효과와 TS가 저장한 해시(= sha256(JSON.stringify(Zod 파싱 결과))).
      const single = await c.prepare();
      const requestId = randomUUID();
      const before = await effects(c.operation);
      const first = await post("caddy", single(requestId));
      expect(first.status).toBe(200);
      const effect = delta(before, await effects(c.operation));
      expect(effect.audits).toBe(1);
      expect(effect.results).toBe(1);
      expect(await storedHash(c.operation, requestId)).toBe(
        createHash("sha256")
          .update(JSON.stringify(projectCommand.parse(single(requestId))))
          .digest("hex"),
      );
      const again = await post("caddy", single(requestId));
      expect(outcome(again)).toEqual(outcome(first));
      expect(delta(before, await effects(c.operation))).toEqual(effect);

      // Caddy끼리 동시 요청: actor 잠금으로 직렬화되어 둘 다 같은 성공 응답이다.
      const pair = await c.prepare();
      const pairId = randomUUID();
      const pairBefore = await effects(c.operation);
      const [a, b] = await Promise.all([
        post("caddy", pair(pairId)),
        post("caddy", pair(pairId)),
      ]);
      expect(outcome(a)).toEqual(outcome(b));
      expect(delta(pairBefore, await effects(c.operation))).toEqual(effect);
      baseline.set(c.operation, { effect, statuses: [a.status, b.status] });

      const reused = await post("caddy", c.changed(single(requestId)));
      expect(reused.status).toBe(409);
      expect(outcome(reused).body).toEqual({
        code: "IDEMPOTENCY_KEY_REUSED",
        message: "같은 요청 ID의 내용이 다릅니다.",
      });
    });

  // TS는 z.uuid()가 받는 대문자 요청 ID를 원문 그대로 키에 저장한다.
  it("대문자 요청 ID는 원문 그대로 키가 된다", async () => {
    const body = await cases[0].prepare();
    const requestId = randomUUID().toUpperCase();
    const first = await post("caddy", body(requestId));
    expect(first.status).toBe(200);
    const { rows } = await db.query(
      `select idempotency_key from command_results
        where actor_id = $1 and operation = 'projects.project' and upper(idempotency_key) = $2`,
      [actorId, requestId],
    );
    expect(rows.map((r) => r.idempotency_key)).toEqual([requestId]);
    expect(outcome(await post("caddy", body(requestId)))).toEqual(
      outcome(first),
    );
  });
});

describe.skipIf(!onRust(PATH))(
  "Caddy와 Rust 인계 (projects가 rust일 때)",
  () => {
    it("Caddy가 /api/projects를 rust로 보낸다", async () => {
      const res = await manager.request("GET", `${PATH}?orgId=${ORG_A}`);
      expect(res.status).toBe(200);
      expectUpstream(res, PATH);
    });

    it("Caddy가 저장한 대문자 요청 ID를 Rust가 그대로 찾는다", async () => {
      const { effect } = baseline.get("projects.project") ?? {};
      expect(effect).toBeDefined();
      const body = await cases[0].prepare();
      const requestId = randomUUID().toUpperCase();
      const before = await effects("projects.project");
      const first = await post("caddy", body(requestId));
      const replay = await post("rust", body(requestId));
      expect(outcome(replay)).toEqual(outcome(first));
      expect(delta(before, await effects("projects.project"))).toEqual(effect);
    });

    for (const c of cases) {
      it(`${c.operation}: Caddy가 처리한 요청 ID를 Rust에 재전송`, async () => {
        const { effect } = baseline.get(c.operation) ?? {};
        expect(effect).toBeDefined();
        const body = await c.prepare();
        const requestId = randomUUID();
        const before = await effects(c.operation);
        const first = await post("caddy", body(requestId));
        const replay = await post("rust", body(requestId));
        expect(outcome(replay)).toEqual(outcome(first));
        expect(delta(before, await effects(c.operation))).toEqual(effect);

        const reused = await post("rust", c.changed(body(requestId)));
        expect(reused.status).toBe(409);
        expect(outcome(reused).body).toEqual({
          code: "IDEMPOTENCY_KEY_REUSED",
          message: "같은 요청 ID의 내용이 다릅니다.",
        });
      });

      it(`${c.operation}: 같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
        const recorded = baseline.get(c.operation);
        expect(recorded).toBeDefined();
        for (let round = 0; round < ROUNDS; round++) {
          const body = await c.prepare();
          const requestId = randomUUID();
          const before = await effects(c.operation);
          const [a, b] = await Promise.all([
            post("caddy", body(requestId)),
            post("rust", body(requestId)),
          ]);
          expect(recorded?.statuses).toContain(a.status);
          expect(recorded?.statuses).toContain(b.status);
          expect(outcome(a)).toEqual(outcome(b));
          expect(delta(before, await effects(c.operation))).toEqual(
            recorded?.effect,
          );
        }
      }, 120_000);
    }
  },
);

// 메일 보내기(mail/service.ts sendMail). command_results 대신 sent_mail(owner_id, request_id)가 멱등 키다.
// 다른 내용은 409 IDEMPOTENCY_KEY_REUSED "같은 요청 ID의 메일 내용이 다릅니다."이고, 동시 재전송은 actor
// 잠금으로 직렬화되어 한 건만 SMTP로 보낸다. 늦게 온 쪽은 저장된 행을 돌려주므로 state가 submitting이거나
// accepted일 수 있다(mail/service.ts:122). 받는 사람은 다른 시험이 읽지 않는 시험 사서함이다.
const MAIL_PATH = "/api/mail";
const MAIL_SENDER = "education-reviewer";
const mailRow = z
  .object({
    id: z.uuid(),
    subject: z.string(),
    date: z.string(),
    address: z.string(),
    state: z.enum(["submitting", "accepted", "failed", "unknown"]),
  })
  .strict();
let mailer: Client;
let mailerId: string;
const mailRequests: string[] = [];
const mailStates = new Set<string>();

function mailBody(requestId: string) {
  mailRequests.push(requestId);
  return {
    requestId,
    recipient: "partner@partner.example.test",
    subject: "인계 시험 메일 " + requestId,
    body: "요청 ID 인계 시험",
  };
}
function sendMail(side: Side, body: unknown) {
  return api.via(side, mailer).request("POST", MAIL_PATH, body);
}
// 발신 행 수, 그 행의 성공 감사 수, 최종 상태.
async function mailEffects(requestId: string) {
  const { rows } = await db.query(
    `select m.id, m.state,
            (select count(*) from audit_events a
              where a.action = 'mail.send' and a.outcome = 'SUCCESS'
                and a.subject_ids @> jsonb_build_array(m.id::text))::int as audits
       from sent_mail m where m.owner_id = $1 and m.request_id = $2`,
    [mailerId, requestId],
  );
  return rows.map((r) => ({ state: r.state, audits: r.audits }));
}
const once = [{ state: "accepted", audits: 1 }];
function mailOutcome(res: ApiResponse) {
  if (res.status !== 200) return outcome(res);
  const { state, ...rest } = mailRow.parse(res.body);
  mailStates.add(state);
  return { status: 200, body: rest };
}

describe("mail.send: sent_mail 요청 ID", () => {
  beforeAll(async () => {
    mailer = await api.as(MAIL_SENDER);
    const { rows } = await db.query(
      `select id from app_users where issuer = 'local-password' and subject = $1`,
      [MAIL_SENDER],
    );
    mailerId = rows[0].id;
  });
  afterAll(async () => {
    await db.query(
      `delete from sent_mail where owner_id = $1 and request_id = any($2::uuid[])`,
      [mailerId, mailRequests],
    );
  });

  it("Caddy 단독: 재전송, 동시 요청, 다른 본문", async () => {
    const body = mailBody(randomUUID());
    const first = await sendMail("caddy", body);
    expect(first.status).toBe(200);
    expect(mailRow.parse(first.body).state).toBe("accepted");
    const again = await sendMail("caddy", body);
    expect(mailOutcome(again)).toEqual(mailOutcome(first));
    expect(await mailEffects(body.requestId)).toEqual(once);

    const pair = mailBody(randomUUID());
    const [a, b] = await Promise.all([
      sendMail("caddy", pair),
      sendMail("caddy", pair),
    ]);
    expect(mailOutcome(a)).toEqual(mailOutcome(b));
    expect(await mailEffects(pair.requestId)).toEqual(once);

    const reused = await sendMail("caddy", { ...body, subject: "다른 제목" });
    expect(outcome(reused)).toEqual({
      status: 409,
      body: {
        code: "IDEMPOTENCY_KEY_REUSED",
        message: "같은 요청 ID의 메일 내용이 다릅니다.",
      },
    });
  });

  describe.skipIf(!onRust(MAIL_PATH))(
    "Caddy와 Rust 인계 (mail이 rust일 때)",
    () => {
      it("Caddy가 보낸 요청 ID를 Rust에 재전송하면 저장된 행을 돌려준다", async () => {
        const body = mailBody(randomUUID().toUpperCase());
        const first = await sendMail("caddy", body);
        const replay = await sendMail("rust", body);
        expect(replay.status).toBe(200);
        expect(mailRow.parse(replay.body)).toEqual(mailRow.parse(first.body));
        expect(await mailEffects(body.requestId)).toEqual(once);
        const reused = await sendMail("rust", { ...body, body: "다른 본문" });
        expect(outcome(reused)).toEqual({
          status: 409,
          body: {
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "같은 요청 ID의 메일 내용이 다릅니다.",
          },
        });
      });

      it(`같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
        for (let round = 0; round < ROUNDS; round++) {
          const body = mailBody(randomUUID());
          const [a, b] = await Promise.all([
            sendMail("caddy", body),
            sendMail("rust", body),
          ]);
          expect(mailOutcome(a)).toEqual(mailOutcome(b));
          expect(await mailEffects(body.requestId)).toEqual(once);
        }
        expect(
          [...mailStates].every((s) => ["submitting", "accepted"].includes(s)),
        ).toBe(true);
      }, 120_000);
    },
  );
});

// 채팅 명령(chat/service.ts changeChat). command_results 인라인 멱등이다. 해시는 sha256(JSON.stringify(
// [재조회 employeeId, chatCommand.parse(body)]))이고, 다른 본문은 409 CONFLICT "이미 사용한 요청 ID입니다."다.
// 같은 계정의 동시 요청은 app_users FOR UPDATE 행 잠금으로 직렬화되어 늦은 쪽이 저장 결과를 돌려준다.
// 시험 전용 조직, 직원 세 명, 계정 하나(HR_ADMIN, 보관 설정 권한)를 만든다.
const CHAT_PATH = "/api/chat";
const CHAT_TAG = "chat36h";
const CHAT_USER = "api-handoff-chat";
const chatReply = z
  .object({
    roomId: z.uuid().optional(),
    seq: z.number().int().optional(),
    days: z.number().int().optional(),
    version: z.number().int().optional(),
  })
  .strict();
let chatter: Client;
let chatterId: string;
let chatPeople: string[] = [];
let chatRetention: { days: number; version: number; expired_through: Date };

function chatPost(side: Side, body: unknown) {
  return api.via(side, chatter).request("POST", CHAT_PATH, body);
}
function chatOutcome(res: ApiResponse) {
  if (res.status === 200)
    return { status: 200, body: chatReply.parse(res.body) };
  return outcome(res);
}
async function chatEffects(operation: string) {
  const { rows } = await db.query(
    `select
       (select count(*) from chat_members where employee_id = $3)::int as rooms,
       (select count(*) from chat_members m
          where m.room_id in (select room_id from chat_members where employee_id = $3))::int as members,
       (select count(*) from chat_messages where sender_id = $3)::int as messages,
       (select coalesce(sum(notification_version), 0) from chat_members where employee_id = $3)::int as notifications,
       (select version from chat_retention where id = 1)::int as retention,
       (select count(*) from audit_events
          where actor_id = $1 and action = $2 and outcome = 'SUCCESS')::int as audits,
       (select count(*) from command_results
          where actor_id = $1 and operation = $2)::int as results`,
    [chatterId, operation, chatPeople[0]],
  );
  return rows[0] as Record<string, number>;
}
async function chatRoom() {
  const res = await chatPost("caddy", {
    action: "create",
    requestId: randomUUID(),
    title: "인계 기준 방",
    employeeIds: [chatPeople[1]],
  });
  expect(res.status).toBe(200);
  return chatReply.parse(res.body).roomId!;
}
async function chatCleanup() {
  await db.query(
    `delete from chat_rooms where id in (
       select m.room_id from chat_members m join employees e on e.id = m.employee_id
        where e.employee_no like $1)`,
    [`${CHAT_TAG}%`],
  );
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = $1)`,
    [CHAT_USER],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = $1`,
    [CHAT_USER],
  );
  await db.query(`delete from "user" where username = $1`, [CHAT_USER]);
  await db.query(`delete from employees where employee_no like $1`, [
    `${CHAT_TAG}%`,
  ]);
  await db.query(`delete from organizations where code = $1`, [
    CHAT_TAG.toUpperCase(),
  ]);
}
const chatCases: Case[] = [
  {
    operation: "chat.create",
    prepare: async () => (requestId) => ({
      action: "create",
      requestId,
      title: " 인계 시험 방 ",
      employeeIds: [chatPeople[2], chatPeople[1]],
    }),
    changed: (body) => ({ ...body, title: "다른 방" }),
  },
  {
    operation: "chat.invite",
    prepare: async () => {
      const roomId = await chatRoom();
      return (requestId) => ({
        action: "invite",
        requestId,
        roomId,
        employeeIds: [chatPeople[2]],
        history: "all",
      });
    },
    changed: (body) => ({ ...body, history: "sinceInvite" }),
  },
  {
    operation: "chat.send",
    prepare: async () => {
      const roomId = await chatRoom();
      return (requestId) => ({
        action: "send",
        requestId,
        roomId,
        body: "인계 시험 메시지",
      });
    },
    changed: (body) => ({ ...body, body: "다른 메시지" }),
  },
  {
    operation: "chat.notifications",
    prepare: async () => {
      const roomId = await chatRoom();
      return (requestId) => ({
        action: "notifications",
        roomId,
        requestId,
        mode: "mentions",
        version: 1,
      });
    },
    changed: (body) => ({ ...body, mode: "off" }),
  },
  {
    operation: "chat.retention",
    // 요청마다 현재 보관 설정 버전이 필요하다. 일수는 0으로 두어 다른 시험의 대화를 가리지 않는다.
    prepare: async () => {
      const { rows } = await db.query(
        `select version from chat_retention where id = 1`,
      );
      const version = rows[0].version as number;
      return (requestId) => ({
        action: "retention",
        requestId,
        days: 0,
        version,
      });
    },
    changed: (body) => ({ ...body, days: 30 }),
  },
];
const chatBaseline = new Map<
  string,
  { effect: Record<string, number>; statuses: number[] }
>();

describe("chat: command_results 인라인 요청 ID", () => {
  beforeAll(async () => {
    await chatCleanup();
    chatRetention = (
      await db.query(
        `select days, version, expired_through from chat_retention where id = 1`,
      )
    ).rows[0];
    const org = randomUUID();
    await db.query(
      `insert into organizations (id, code, name) values ($1, $2, '인계 채팅 조직')`,
      [org, CHAT_TAG.toUpperCase()],
    );
    chatPeople = [0, 1, 2].map(() => randomUUID());
    for (const [i, id] of chatPeople.entries())
      await db.query(
        `insert into employees (id, employee_no, name, org_id, hire_date, email)
         values ($1, $2, $3, $4, '2026-01-01', $5)`,
        [
          id,
          `${CHAT_TAG}${i}`,
          `인계채팅${i}`,
          org,
          `${CHAT_TAG}${i}@example.invalid`,
        ],
      );
    chatter = await api.createUser({
      username: CHAT_USER,
      role: "HR_ADMIN",
      orgId: org,
      dataScope: "SELF",
      employeeId: chatPeople[0],
    });
    // 나머지 두 직원도 채팅 계정이 있어야 초대할 수 있다(로그인은 하지 않는다).
    for (const i of [1, 2])
      await db.query(
        `insert into app_users (issuer, subject, employee_id, org_id, role_code, data_scope)
         values ('local-password', $1, $2, $3, 'PURCHASER', 'SELF')`,
        [`${CHAT_USER}-${i}`, chatPeople[i], org],
      );
    const { rows } = await db.query(
      `select id from app_users where issuer = 'local-password' and subject = $1`,
      [CHAT_USER],
    );
    chatterId = rows[0].id;
  });
  afterAll(async () => {
    await db.query(
      `update chat_retention set days = $1, version = $2, expired_through = $3 where id = 1`,
      [
        chatRetention.days,
        chatRetention.version,
        chatRetention.expired_through,
      ],
    );
    await db.query(
      `delete from app_users where issuer = 'local-password' and subject = any($1)`,
      [[1, 2].map((i) => `${CHAT_USER}-${i}`)],
    );
    await chatCleanup();
  });

  for (const c of chatCases)
    it(`Caddy 단독 ${c.operation}: 재전송, 동시 요청, 다른 본문`, async () => {
      const single = await c.prepare();
      const requestId = randomUUID();
      const before = await chatEffects(c.operation);
      const first = await chatPost("caddy", single(requestId));
      expect(first.status).toBe(200);
      const effect = delta(before, await chatEffects(c.operation));
      expect(effect.audits).toBe(1);
      expect(effect.results).toBe(1);
      const { rows } = await db.query(
        `select payload_hash from command_results
          where actor_id = $1 and operation = $2 and idempotency_key = $3`,
        [chatterId, c.operation, requestId],
      );
      expect(rows[0]?.payload_hash).toBe(
        createHash("sha256")
          .update(
            JSON.stringify([
              chatPeople[0],
              chatCommand.parse(single(requestId)),
            ]),
          )
          .digest("hex"),
      );
      const again = await chatPost("caddy", single(requestId));
      expect(chatOutcome(again)).toEqual(chatOutcome(first));
      expect(delta(before, await chatEffects(c.operation))).toEqual(effect);

      const pair = await c.prepare();
      const pairId = randomUUID();
      const pairBefore = await chatEffects(c.operation);
      const [a, b] = await Promise.all([
        chatPost("caddy", pair(pairId)),
        chatPost("caddy", pair(pairId)),
      ]);
      expect(chatOutcome(a)).toEqual(chatOutcome(b));
      expect(delta(pairBefore, await chatEffects(c.operation))).toEqual(effect);
      chatBaseline.set(c.operation, { effect, statuses: [a.status, b.status] });

      const reused = await chatPost("caddy", c.changed(single(requestId)));
      expect(chatOutcome(reused)).toEqual({
        status: 409,
        body: { code: "CONFLICT", message: "이미 사용한 요청 ID입니다." },
      });
    });

  describe.skipIf(!onRust(CHAT_PATH))(
    "Caddy와 Rust 인계 (chat이 rust일 때)",
    () => {
      it("Caddy가 /api/chat을 rust로 보낸다", async () => {
        const res = await chatter.request("GET", `${CHAT_PATH}?view=rooms`);
        expect(res.status).toBe(200);
        expectUpstream(res, CHAT_PATH);
      });

      it("Caddy가 저장한 대문자 요청 ID를 Rust가 그대로 찾는다", async () => {
        const { effect } = chatBaseline.get("chat.create") ?? {};
        expect(effect).toBeDefined();
        const body = await chatCases[0].prepare();
        const requestId = randomUUID().toUpperCase();
        const before = await chatEffects("chat.create");
        const first = await chatPost("caddy", body(requestId));
        const replay = await chatPost("rust", body(requestId));
        expect(chatOutcome(replay)).toEqual(chatOutcome(first));
        expect(delta(before, await chatEffects("chat.create"))).toEqual(effect);
      });

      for (const c of chatCases) {
        it(`${c.operation}: Caddy가 처리한 요청 ID를 Rust에 재전송`, async () => {
          const { effect } = chatBaseline.get(c.operation) ?? {};
          expect(effect).toBeDefined();
          const body = await c.prepare();
          const requestId = randomUUID();
          const before = await chatEffects(c.operation);
          const first = await chatPost("caddy", body(requestId));
          const replay = await chatPost("rust", body(requestId));
          expect(chatOutcome(replay)).toEqual(chatOutcome(first));
          expect(delta(before, await chatEffects(c.operation))).toEqual(effect);
          const reused = await chatPost("rust", c.changed(body(requestId)));
          expect(chatOutcome(reused)).toEqual({
            status: 409,
            body: { code: "CONFLICT", message: "이미 사용한 요청 ID입니다." },
          });
        });

        it(`${c.operation}: 같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
          const recorded = chatBaseline.get(c.operation);
          expect(recorded).toBeDefined();
          for (let round = 0; round < ROUNDS; round++) {
            const body = await c.prepare();
            const requestId = randomUUID();
            const before = await chatEffects(c.operation);
            const [a, b] = await Promise.all([
              chatPost("caddy", body(requestId)),
              chatPost("rust", body(requestId)),
            ]);
            expect(recorded?.statuses).toContain(a.status);
            expect(recorded?.statuses).toContain(b.status);
            expect(chatOutcome(a)).toEqual(chatOutcome(b));
            expect(delta(before, await chatEffects(c.operation))).toEqual(
              recorded?.effect,
            );
          }
        }, 120_000);
      }
    },
  );
});

// 조직(Task 4.1). organization.update는 command_results 인라인 멱등이다(organization/service.ts:255-298).
// 해시는 sha256(JSON.stringify([kind, targetId, employeeId, rowVersion]))이고 다른 본문은 409
// IDEMPOTENCY_KEY_REUSED "같은 요청 ID에 다른 내용이 있습니다"다. 같은 계정의 동시 요청은 app_users FOR UPDATE
// 행 잠금으로 직렬화된다. 감사 action은 organization.account 또는 organization.manager다.
// org.master.save와 org.corporation.*는 공통 command()다(actor 잠금, 같은 해시는 저장 결과).
// org.reorganization.*(Task 4.2)도 공통 command()다. 예약 개편안은 부서 저장의 예약 검사에 걸리지 않도록
// 상위 부서 없는 신설만 담는다.
// 시험 전용 조직, 법인, 계정의 코드와 issuer, 개편안 제목은 HOFF 접두사로 만들고 끝나면 지운다.
const ORG_USER = "api-handoff-org";
const ORG_TAG = "HOFF";
type OrgCase = {
  operation: string;
  action: string;
  path: string;
  prepare: () => Promise<(requestId: string) => Record<string, unknown>>;
  changed: (body: Record<string, unknown>) => Record<string, unknown>;
  digest: (body: Record<string, unknown>) => string;
  reused: { code: string; message: string };
};
let orgClient: Client;
let orgActor: string;
let orgHome: string;
let orgEmployee: string;
const sha256 = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const tag = () => `${ORG_TAG}-${randomUUID().slice(0, 8).toUpperCase()}`;

function orgPost(side: Side, path: string, body: unknown) {
  return api.via(side, orgClient).request("POST", path, body);
}
function orgOutcome(res: ApiResponse) {
  if (res.status === 200) return { status: 200, body: res.body };
  return outcome(res);
}
async function orgEffects(c: OrgCase) {
  const { rows } = await db.query(
    `select
       (select coalesce(sum(row_version), 0) from app_users where issuer like $3)::int as accounts,
       (select count(*) from organizations where code like $4)::int as orgs,
       (select coalesce(sum(row_version), 0) from organizations where code like $4)::int as orgVersions,
       (select count(*) from hr_corporations where code like $4)::int as corporations,
       (select coalesce(sum(row_version), 0) from hr_corporations where code like $4)::int as corporationVersions,
       (select count(*) from hr_corporation_assignments a join organizations o on o.id = a.org_id
          where o.code like $4)::int as assignments,
       (select count(*) from hr_corporation_assignments a join organizations o on o.id = a.org_id
          where o.code like $4 and a.cancelled_at is not null)::int as cancelled,
       (select count(*) from hr_reorganizations where title like $6)::int as plans,
       (select coalesce(sum(row_version), 0) from hr_reorganizations where title like $6)::int as planVersions,
       (select count(*) from hr_reorganization_changes c join hr_reorganizations r on r.id = c.plan_id
          where r.title like $6)::int as planChanges,
       (select count(*) from audit_events
          where actor_id = $1 and action = $2 and outcome = 'SUCCESS')::int as audits,
       (select count(*) from command_results
          where actor_id = $1 and operation = $5)::int as results`,
    [
      orgActor,
      c.action,
      `${ORG_USER}%`,
      `${ORG_TAG}-%`,
      c.operation,
      `${ORG_TAG} %`,
    ],
  );
  return rows[0] as Record<string, number>;
}
async function orgRow(code: string) {
  const { rows } = await db.query(
    `insert into organizations (code, name) values ($1, '인계 조직') returning id`,
    [code],
  );
  return rows[0].id as string;
}
async function corporationRow(code: string) {
  const { rows } = await db.query(
    `insert into hr_corporations (code, name) values ($1, '인계 법인') returning id`,
    [code],
  );
  return rows[0].id as string;
}
async function planRow(status: "DRAFT", change?: Record<string, unknown>) {
  const { rows } = await db.query(
    `insert into hr_reorganizations (title, effective_on, status, created_by)
     values ($1, '2099-04-01', $2, $3) returning id`,
    [`${ORG_TAG} 인계 예약`, status, orgActor],
  );
  const id = rows[0].id as string;
  if (change)
    await db.query(
      `insert into hr_reorganization_changes (plan_id, seq, change) values ($1, 0, $2)`,
      [id, change],
    );
  return id;
}
async function orgCleanup() {
  const plans = `select id from hr_reorganizations where title like $1`;
  await db.query(
    `delete from hr_reorganization_changes where plan_id in (${plans})`,
    [`${ORG_TAG} %`],
  );
  await db.query(`delete from hr_reorganizations where title like $1`, [
    `${ORG_TAG} %`,
  ]);
  const orgs = `select id from organizations where code like $1`;
  const like = [`${ORG_TAG}-%`];
  await db.query(
    `delete from hr_corporation_assignments where org_id in (${orgs})`,
    like,
  );
  await db.query(`delete from hr_corporations where code like $1`, like);
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = $1)`,
    [ORG_USER],
  );
  await db.query(
    `delete from app_users where (issuer = 'local-password' and subject = $1)
        or issuer like $2`,
    [ORG_USER, `${ORG_USER}-%`],
  );
  await db.query(`delete from "user" where username = $1`, [ORG_USER]);
  await db.query(
    `update organizations set manager_employee_id = null, parent_id = null
      where code like $1`,
    like,
  );
  await db.query(`delete from employees where org_id in (${orgs})`, like);
  await db.query(`delete from organizations where code like $1`, like);
}
const updateReused = {
  code: "IDEMPOTENCY_KEY_REUSED",
  message: "같은 요청 ID에 다른 내용이 있습니다",
};
const commandReused = {
  code: "IDEMPOTENCY_KEY_REUSED",
  message: "같은 요청 ID의 내용이 다릅니다.",
};
const updateDigest = (b: Record<string, unknown>) =>
  sha256([b.kind, b.targetId, b.employeeId, b.rowVersion]);
const orgCases: OrgCase[] = [
  {
    operation: "organization.update",
    action: "organization.account",
    path: "/api/organization",
    // 요청마다 행 버전 1의 새 계정이 필요하다. issuer를 달리해 같은 사원을 연결해도 ALREADY_LINKED가 아니다.
    prepare: async () => {
      const { rows } = await db.query(
        `insert into app_users (issuer, subject, org_id, role_code, data_scope)
         values ($1, 'handoff', $2, 'ORG_MANAGER', 'ORG') returning id`,
        [`${ORG_USER}-${randomUUID()}`, orgHome],
      );
      const targetId = rows[0].id as string;
      return (requestId) => ({
        requestId,
        kind: "account",
        targetId,
        employeeId: orgEmployee,
        rowVersion: 1,
      });
    },
    changed: (body) => ({ ...body, employeeId: null }),
    digest: updateDigest,
    reused: updateReused,
  },
  {
    operation: "organization.update",
    action: "organization.manager",
    path: "/api/organization",
    prepare: async () => {
      const targetId = await orgRow(tag());
      const { rows } = await db.query(
        `insert into employees (employee_no, name, org_id, hire_date)
         values ($1, '인계 조직장', $2, '2026-01-01') returning id`,
        [tag(), targetId],
      );
      const employeeId = rows[0].id as string;
      return (requestId) => ({
        requestId,
        kind: "manager",
        targetId,
        employeeId,
        rowVersion: 1,
      });
    },
    changed: (body) => ({ ...body, employeeId: null }),
    digest: updateDigest,
    reused: updateReused,
  },
  {
    operation: "org.master.save",
    action: "org.master.save",
    path: "/api/org-master",
    prepare: async () => {
      const code = tag();
      return (requestId) => ({
        requestId,
        id: null,
        rowVersion: null,
        code: ` ${code} `,
        name: " 인계 부서 ",
        parentId: orgHome,
      });
    },
    changed: (body) => ({ ...body, name: "다른 부서" }),
    digest: (body) => sha256(departmentCommand.parse(body)),
    reused: commandReused,
  },
  {
    operation: "org.corporation.save",
    action: "org.corporation.save",
    path: "/api/org-master/corporations",
    prepare: async () => {
      const code = tag();
      return (requestId) => ({
        action: "save",
        requestId,
        id: null,
        rowVersion: null,
        code,
        name: " 인계 법인 ",
        businessNumber: null,
      });
    },
    changed: (body) => ({ ...body, name: "다른 법인" }),
    digest: (body) => sha256(corporationCommand.parse(body)),
    reused: commandReused,
  },
  {
    operation: "org.corporation.assign",
    action: "org.corporation.assign",
    path: "/api/org-master/corporations",
    prepare: async () => {
      const orgId = await orgRow(tag());
      const corporationId = await corporationRow(tag());
      return (requestId) => ({
        action: "assign",
        requestId,
        orgId,
        corporationId,
        startsOn: "2099-01-01",
        reason: " 인계 배정 ",
        previousId: null,
      });
    },
    changed: (body) => ({ ...body, startsOn: "2099-02-01" }),
    digest: (body) => sha256(corporationCommand.parse(body)),
    reused: commandReused,
  },
  {
    operation: "org.corporation.cancel",
    action: "org.corporation.cancel",
    path: "/api/org-master/corporations",
    prepare: async () => {
      const orgId = await orgRow(tag());
      const corporationId = await corporationRow(tag());
      const { rows } = await db.query(
        `insert into hr_corporation_assignments (org_id, corporation_id, starts_on, reason, registered_by)
         values ($1, $2, '2099-01-01', '인계 예약', $3) returning id`,
        [orgId, corporationId, orgActor],
      );
      const assignmentId = rows[0].id as string;
      return (requestId) => ({
        action: "cancel",
        requestId,
        orgId,
        assignmentId,
      });
    },
    changed: (body) => ({ ...body, orgId: randomUUID() }),
    digest: (body) => sha256(corporationCommand.parse(body)),
    reused: commandReused,
  },
  {
    operation: "org.reorganization.save",
    action: "org.reorganization.save",
    path: "/api/org-master/reorganizations",
    prepare: async () => {
      const orgId = randomUUID();
      const code = tag();
      return (requestId) => ({
        action: "save",
        requestId,
        id: null,
        rowVersion: null,
        title: ` ${ORG_TAG} 인계 개편 `,
        effectiveOn: "2099-04-01",
        reasonId: null,
        changes: [
          {
            kind: "CREATE",
            orgId,
            code: ` ${code} `,
            name: " 인계 신설 ",
            parentId: null,
          },
        ],
      });
    },
    changed: (body) => ({ ...body, title: `${ORG_TAG} 다른 개편` }),
    digest: (body) => sha256(reorganizationCommand.parse(body)),
    reused: commandReused,
  },
  {
    operation: "org.reorganization.confirm",
    action: "org.reorganization.confirm",
    path: "/api/org-master/reorganizations",
    prepare: async () => {
      const id = await planRow("DRAFT", {
        kind: "CREATE",
        orgId: randomUUID(),
        code: tag(),
        name: "인계 예약 신설",
        parentId: null,
      });
      return (requestId) => ({
        action: "confirm",
        requestId,
        id,
        rowVersion: 1,
      });
    },
    changed: (body) => ({ ...body, rowVersion: 2 }),
    digest: (body) => sha256(reorganizationCommand.parse(body)),
    reused: commandReused,
  },
  {
    operation: "org.reorganization.cancel",
    action: "org.reorganization.cancel",
    path: "/api/org-master/reorganizations",
    prepare: async () => {
      const id = await planRow("DRAFT");
      return (requestId) => ({
        action: "cancel",
        requestId,
        id,
        rowVersion: 1,
      });
    },
    changed: (body) => ({ ...body, rowVersion: 2 }),
    digest: (body) => sha256(reorganizationCommand.parse(body)),
    reused: commandReused,
  },
];
const orgBaseline = new Map<
  OrgCase,
  { effect: Record<string, number>; statuses: number[] }
>();

describe("org: 조직, 조직 기준, 법인 요청 ID", () => {
  beforeAll(async () => {
    await orgCleanup();
    orgHome = await orgRow(`${ORG_TAG}-HOME`);
    const { rows } = await db.query(
      `insert into employees (employee_no, name, org_id, hire_date)
       values ($1, '인계 사원', $2, '2026-01-01') returning id`,
      [`${ORG_TAG}-EMP`, orgHome],
    );
    orgEmployee = rows[0].id;
    orgClient = await api.createUser({
      username: ORG_USER,
      role: "HR_ADMIN",
      orgId: orgHome,
      dataScope: "ALL",
    });
    orgActor = (
      await db.query(
        `select id from app_users where issuer = 'local-password' and subject = $1`,
        [ORG_USER],
      )
    ).rows[0].id;
  });
  afterAll(orgCleanup);

  for (const c of orgCases)
    it(`Caddy 단독 ${c.action}: 재전송, 동시 요청, 다른 본문`, async () => {
      const single = await c.prepare();
      const requestId = randomUUID();
      const before = await orgEffects(c);
      const first = await orgPost("caddy", c.path, single(requestId));
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const effect = delta(before, await orgEffects(c));
      expect(effect.audits).toBe(1);
      expect(effect.results).toBe(1);
      const { rows } = await db.query(
        `select payload_hash from command_results
          where actor_id = $1 and operation = $2 and idempotency_key = $3`,
        [orgActor, c.operation, requestId],
      );
      expect(rows[0]?.payload_hash).toBe(c.digest(single(requestId)));
      const again = await orgPost("caddy", c.path, single(requestId));
      expect(orgOutcome(again)).toEqual(orgOutcome(first));
      expect(delta(before, await orgEffects(c))).toEqual(effect);

      const pair = await c.prepare();
      const pairId = randomUUID();
      const pairBefore = await orgEffects(c);
      const [a, b] = await Promise.all([
        orgPost("caddy", c.path, pair(pairId)),
        orgPost("caddy", c.path, pair(pairId)),
      ]);
      expect(orgOutcome(a)).toEqual(orgOutcome(b));
      expect(delta(pairBefore, await orgEffects(c))).toEqual(effect);
      orgBaseline.set(c, { effect, statuses: [a.status, b.status] });

      const reused = await orgPost(
        "caddy",
        c.path,
        c.changed(single(requestId)),
      );
      expect(orgOutcome(reused)).toEqual({ status: 409, body: c.reused });
    });

  for (const c of orgCases)
    describe.skipIf(!onRust(c.path))(
      `Caddy와 Rust 인계 ${c.action} (${c.path}가 rust일 때)`,
      () => {
        it("Caddy가 저장한 대문자 요청 ID를 Rust가 그대로 찾고 다른 본문은 409다", async () => {
          const { effect } = orgBaseline.get(c) ?? {};
          expect(effect).toBeDefined();
          const body = await c.prepare();
          const requestId = randomUUID().toUpperCase();
          const before = await orgEffects(c);
          const first = await orgPost("caddy", c.path, body(requestId));
          const replay = await orgPost("rust", c.path, body(requestId));
          expect(orgOutcome(replay)).toEqual(orgOutcome(first));
          expect(delta(before, await orgEffects(c))).toEqual(effect);
          const reused = await orgPost(
            "rust",
            c.path,
            c.changed(body(requestId)),
          );
          expect(orgOutcome(reused)).toEqual({ status: 409, body: c.reused });
        });

        it(`같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
          const recorded = orgBaseline.get(c);
          expect(recorded).toBeDefined();
          for (let round = 0; round < ROUNDS; round++) {
            const body = await c.prepare();
            const requestId = randomUUID();
            const before = await orgEffects(c);
            const [a, b] = await Promise.all([
              orgPost("caddy", c.path, body(requestId)),
              orgPost("rust", c.path, body(requestId)),
            ]);
            expect(recorded?.statuses).toContain(a.status);
            expect(recorded?.statuses).toContain(b.status);
            expect(orgOutcome(a)).toEqual(orgOutcome(b));
            expect(delta(before, await orgEffects(c))).toEqual(
              recorded?.effect,
            );
          }
        }, 120_000);
      },
    );
});

// employee.batch(Task 4.3)는 command_results 인라인 멱등이다. 해시 입력은 batchSaveRequest.parse(body).changes,
// 다른 해시는 409 IDEMPOTENCY_KEY_REUSED "같은 요청 ID에 다른 내용이 있습니다"다. 같은 계정의 동시 요청은
// 요청 ID의 SHA-256 advisory 잠금과 app_users FOR UPDATE로 직렬화된다. 사원 경로는 접두사 /api/employees로
// 전환한다. 시험 조직 코드와 사번은 HOFE 접두사로 만들고 끝나면 지운다.
const EMP_USER = "api-handoff-emp";
const EMP_TAG = "HOFE";
const EMP_ROUTE = "/api/employees";
const EMP_PATH = "/api/employees/batch";
let empClient: Client;
let empActor: string;
let empOrg: string;
type EmpCase = {
  name: string;
  prepare: () => Promise<(requestId: string) => Record<string, unknown>>;
  changed: (body: Record<string, unknown>) => Record<string, unknown>;
};
const empNo = () => `${EMP_TAG}-${randomUUID().slice(0, 8).toUpperCase()}`;
function empPost(side: Side, body: unknown) {
  return api.via(side, empClient).request("POST", EMP_PATH, body);
}
async function empEffects() {
  const { rows } = await db.query(
    `select
       (select count(*) from employees where org_id = $2)::int as employees,
       (select coalesce(sum(row_version), 0) from employees where org_id = $2)::int as versions,
       (select count(*) from employees where org_id = $2 and deleted_at is not null)::int as deleted,
       (select count(*) from payroll_profiles where org_id = $2)::int as profiles,
       (select count(*) from audit_events
          where actor_id = $1 and action = 'employee.batch' and outcome = 'SUCCESS')::int as audits,
       (select count(*) from command_results
          where actor_id = $1 and operation = 'employee.batch')::int as results`,
    [empActor, empOrg],
  );
  return rows[0] as Record<string, number>;
}
async function empRow() {
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date)
     values ($1, '인계 사원', $2, '2026-01-01') returning id`,
    [empNo(), empOrg],
  );
  return rows[0].id as string;
}
async function empCleanup() {
  const orgs = `select id from organizations where code like $1`;
  const like = [`${EMP_TAG}-%`];
  await db.query(
    `delete from payroll_profiles where org_id in (${orgs})`,
    like,
  );
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = $1)`,
    [EMP_USER],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = $1`,
    [EMP_USER],
  );
  await db.query(`delete from "user" where username = $1`, [EMP_USER]);
  await db.query(`delete from employees where org_id in (${orgs})`, like);
  await db.query(`delete from organizations where code like $1`, like);
}
const empCases: EmpCase[] = [
  {
    name: "등록",
    prepare: async () => {
      const employeeNo = empNo();
      return (requestId) => ({
        requestId,
        changes: [
          {
            kind: "insert",
            clientRowId: "handoff-new",
            values: {
              employeeNo,
              name: "인계 등록",
              orgId: empOrg,
              position: "",
              hireDate: "2026-01-01",
              status: "ACTIVE",
              email: "",
              monthlySalary: "3000000",
            },
          },
        ],
      });
    },
    changed: (body) => ({
      ...body,
      changes: (body.changes as Record<string, unknown>[]).map((c) => ({
        ...c,
        clientRowId: "handoff-other",
      })),
    }),
  },
  {
    name: "수정과 삭제",
    prepare: async () => {
      const updated = await empRow();
      const removed = await empRow();
      return (requestId) => ({
        requestId,
        changes: [
          {
            kind: "update",
            rowId: updated,
            rowVersion: 1,
            values: { position: "인계 수정" },
          },
          { kind: "delete", rowId: removed, rowVersion: 1 },
        ],
      });
    },
    changed: (body) => ({
      ...body,
      changes: [...(body.changes as unknown[])].reverse(),
    }),
  },
];
const empBaseline = new Map<
  EmpCase,
  { effect: Record<string, number>; statuses: number[] }
>();

describe("employee.batch: command_results 인라인 요청 ID", () => {
  beforeAll(async () => {
    await empCleanup();
    empOrg = (
      await db.query(
        `insert into organizations (code, name) values ($1, '인계 사원 조직') returning id`,
        [`${EMP_TAG}-HOME`],
      )
    ).rows[0].id;
    empClient = await api.createUser({
      username: EMP_USER,
      role: "HR_ADMIN",
      orgId: empOrg,
      dataScope: "ALL",
    });
    empActor = (
      await db.query(
        `select id from app_users where issuer = 'local-password' and subject = $1`,
        [EMP_USER],
      )
    ).rows[0].id;
  });
  afterAll(empCleanup);

  for (const c of empCases)
    it(`Caddy 단독 ${c.name}: 재전송, 동시 요청, 다른 본문`, async () => {
      const single = await c.prepare();
      const requestId = randomUUID();
      const before = await empEffects();
      const first = await empPost("caddy", single(requestId));
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const effect = delta(before, await empEffects());
      expect(effect.audits).toBe(1);
      expect(effect.results).toBe(1);
      const { rows } = await db.query(
        `select payload_hash from command_results
          where actor_id = $1 and operation = 'employee.batch' and idempotency_key = $2`,
        [empActor, requestId],
      );
      expect(rows[0]?.payload_hash).toBe(
        sha256(batchSaveRequest.parse(single(requestId)).changes),
      );
      const again = await empPost("caddy", single(requestId));
      expect(orgOutcome(again)).toEqual(orgOutcome(first));
      expect(delta(before, await empEffects())).toEqual(effect);

      const pair = await c.prepare();
      const pairId = randomUUID();
      const pairBefore = await empEffects();
      const [a, b] = await Promise.all([
        empPost("caddy", pair(pairId)),
        empPost("caddy", pair(pairId)),
      ]);
      expect(orgOutcome(a)).toEqual(orgOutcome(b));
      expect(delta(pairBefore, await empEffects())).toEqual(effect);
      empBaseline.set(c, { effect, statuses: [a.status, b.status] });

      const reused = await empPost("caddy", c.changed(single(requestId)));
      expect(orgOutcome(reused)).toEqual({ status: 409, body: updateReused });
    });

  for (const c of empCases)
    describe.skipIf(!onRust(EMP_ROUTE))(
      `Caddy와 Rust 인계 employee.batch ${c.name} (${EMP_ROUTE}가 rust일 때)`,
      () => {
        it("Caddy가 저장한 대문자 요청 ID를 Rust가 그대로 찾고 다른 본문은 409다", async () => {
          const { effect } = empBaseline.get(c) ?? {};
          expect(effect).toBeDefined();
          const body = await c.prepare();
          const requestId = randomUUID().toUpperCase();
          const before = await empEffects();
          const first = await empPost("caddy", body(requestId));
          const replay = await empPost("rust", body(requestId));
          expect(orgOutcome(replay)).toEqual(orgOutcome(first));
          expect(delta(before, await empEffects())).toEqual(effect);
          const reused = await empPost("rust", c.changed(body(requestId)));
          expect(orgOutcome(reused)).toEqual({
            status: 409,
            body: updateReused,
          });
        });

        it(`같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
          const recorded = empBaseline.get(c);
          expect(recorded).toBeDefined();
          for (let round = 0; round < ROUNDS; round++) {
            const body = await c.prepare();
            const requestId = randomUUID();
            const before = await empEffects();
            const [a, b] = await Promise.all([
              empPost("caddy", body(requestId)),
              empPost("rust", body(requestId)),
            ]);
            expect(recorded?.statuses).toContain(a.status);
            expect(recorded?.statuses).toContain(b.status);
            expect(orgOutcome(a)).toEqual(orgOutcome(b));
            expect(delta(before, await empEffects())).toEqual(recorded?.effect);
          }
        }, 120_000);
      },
    );
});

// hr.register와 personnel.change(Task 4.4)는 command_results 인라인 멱등이다. 해시 입력은 각각
// hrRegisterCommand.parse(body), personnelCommand.parse(body) 전체다. 다른 해시는 hr.register가 409
// IDEMPOTENCY_KEY_REUSED "같은 요청 ID에 다른 내용이 있습니다", personnel.change가 409 PERSONNEL_CONFLICT
// "요청 ID가 다른 내용에 사용되었습니다."다. 같은 계정의 동시 요청은 app_users FOR NO KEY UPDATE 행 잠금으로
// 직렬화된다(advisory 잠금 없음). 시험 조직 코드, 사번, 기준 코드는 HOFH 접두사로 만들고 끝나면 지운다.
const HR_USER = "api-handoff-hr";
const HR_TAG = "HOFH";
type HrCase = {
  operation: string;
  action: string;
  path: string;
  prepare: () => Promise<(requestId: string) => Record<string, unknown>>;
  changed: (body: Record<string, unknown>) => Record<string, unknown>;
  digest: (body: Record<string, unknown>) => string;
  reused: { code: string; message: string };
};
let hrClient: Client;
let hrActor: string;
let hrHome: string;
let hrMoved: string;
let hrReason: string;
let hrToday: string;
const hrTag = () => `${HR_TAG}-${randomUUID().slice(0, 8).toUpperCase()}`;
function hrPost(side: Side, path: string, body: unknown) {
  return api.via(side, hrClient).request("POST", path, body);
}
async function hrEffects(c: HrCase) {
  const employees = `select id from employees where org_id in (
    select id from organizations where code like $3)`;
  const { rows } = await db.query(
    `select
       (select count(*) from hr_basis where code like $3)::int as basis,
       (select count(*) from hr_appointments where employee_id in (${employees}))::int as appointments,
       (select coalesce(sum(row_version), 0) from employees where id in (${employees}))::int as versions,
       (select count(*) from personnel_records where employee_id in (${employees}))::int as records,
       (select coalesce(sum(row_version), 0) from personnel_records
          where employee_id in (${employees}))::int as recordVersions,
       (select count(*) from audit_events
          where actor_id = $1 and action = $2 and outcome = 'SUCCESS')::int as audits,
       (select count(*) from command_results
          where actor_id = $1 and operation = $4)::int as results`,
    [hrActor, c.action, `${HR_TAG}-%`, c.operation],
  );
  return rows[0] as Record<string, number>;
}
async function hrEmployee() {
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date, position)
     values ($1, '인계 인사 사원', $2, '2020-01-01', '담당') returning id`,
    [hrTag(), hrHome],
  );
  return rows[0].id as string;
}
async function hrCleanup() {
  const employees = `select id from employees where org_id in (
    select id from organizations where code like $1)`;
  const like = [`${HR_TAG}-%`];
  await db.query(
    `delete from personnel_records where employee_id in (${employees})`,
    like,
  );
  await db.query(
    `delete from hr_appointments where employee_id in (${employees})`,
    like,
  );
  await db.query(`delete from hr_basis where code like $1`, like);
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = $1)`,
    [HR_USER],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = $1`,
    [HR_USER],
  );
  await db.query(`delete from "user" where username = $1`, [HR_USER]);
  await db.query(`delete from employees where id in (${employees})`, like);
  await db.query(`delete from organizations where code like $1`, like);
}
const personnelReused = {
  code: "PERSONNEL_CONFLICT",
  message: "요청 ID가 다른 내용에 사용되었습니다.",
};
const hrDigest = (b: Record<string, unknown>) =>
  sha256(hrRegisterCommand.parse(b));
const personnelDigest = (b: Record<string, unknown>) =>
  sha256(personnelCommand.parse(b));
const career = {
  kind: "CAREER",
  employer: "인계 근무처",
  position: "담당",
  from: "2016-01-01",
  to: null,
};
const hrCases: HrCase[] = [
  {
    operation: "hr.register",
    action: "hr.register.basis.create",
    path: "/api/hr-register",
    prepare: async () => {
      const code = hrTag().toLowerCase();
      return (requestId) => ({
        action: "createBasis",
        requestId,
        kind: "GRADE",
        code: ` ${code} `,
        name: "인계 직급",
      });
    },
    changed: (body) => ({ ...body, name: "다른 직급" }),
    digest: hrDigest,
    reused: updateReused,
  },
  {
    operation: "hr.register",
    action: "hr.register.appointment.apply",
    path: "/api/hr-register",
    prepare: async () => {
      const employeeId = await hrEmployee();
      return (requestId) => ({
        action: "applyAppointment",
        requestId,
        employeeId,
        rowVersion: 1,
        effectiveDate: hrToday,
        orgId: hrMoved,
        gradeId: null,
        positionId: null,
        reasonId: hrReason,
      });
    },
    changed: (body) => ({ ...body, rowVersion: 2 }),
    digest: hrDigest,
    reused: updateReused,
  },
  {
    operation: "personnel.change",
    action: "personnel.create",
    path: "/api/personnel",
    prepare: async () => {
      const employeeId = await hrEmployee();
      return (requestId) => ({
        action: "create",
        requestId,
        employeeId,
        details: { ...career, employer: " 인계 근무처 " },
        source: "EMPLOYEE_STATEMENT",
      });
    },
    changed: (body) => ({ ...body, source: "HR_RECORD" }),
    digest: personnelDigest,
    reused: personnelReused,
  },
  {
    operation: "personnel.change",
    action: "personnel.approve",
    path: "/api/personnel",
    prepare: async () => {
      const employeeId = await hrEmployee();
      const { rows } = await db.query(
        `insert into personnel_records (employee_id, kind, details, source, created_by)
         values ($1, 'CAREER', $2, 'HR_RECORD', $3) returning id`,
        [employeeId, career, hrActor],
      );
      const recordId = rows[0].id as string;
      return (requestId) => ({
        action: "approve",
        requestId,
        recordId,
        rowVersion: 1,
      });
    },
    changed: (body) => ({ ...body, action: "discard" }),
    digest: personnelDigest,
    reused: personnelReused,
  },
];
const hrBaseline = new Map<
  HrCase,
  { effect: Record<string, number>; statuses: number[] }
>();

describe("hr.register, personnel.change: command_results 인라인 요청 ID", () => {
  beforeAll(async () => {
    await hrCleanup();
    const org = async (code: string, name: string) =>
      (
        await db.query(
          `insert into organizations (code, name) values ($1, $2) returning id`,
          [code, name],
        )
      ).rows[0].id as string;
    hrHome = await org(`${HR_TAG}-HOME`, "인계 인사 조직");
    hrMoved = await org(`${HR_TAG}-MOVED`, "인계 발령 조직");
    hrReason = (
      await db.query(
        `insert into hr_basis (kind, code, name) values ('REASON', $1, '인계 사유') returning id`,
        [`${HR_TAG}-REASON`],
      )
    ).rows[0].id;
    hrClient = await api.createUser({
      username: HR_USER,
      role: "HR_ADMIN",
      orgId: hrHome,
      dataScope: "ALL",
    });
    hrActor = (
      await db.query(
        `select id from app_users where issuer = 'local-password' and subject = $1`,
        [HR_USER],
      )
    ).rows[0].id;
    const register = await api
      .via("caddy", hrClient)
      .request("GET", "/api/hr-register");
    expect(register.status).toBe(200);
    hrToday = (register.body as { effectiveDate: string }).effectiveDate;
  });
  afterAll(hrCleanup);

  for (const c of hrCases)
    it(`Caddy 단독 ${c.action}: 재전송, 동시 요청, 다른 본문`, async () => {
      const single = await c.prepare();
      const requestId = randomUUID();
      const before = await hrEffects(c);
      const first = await hrPost("caddy", c.path, single(requestId));
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const effect = delta(before, await hrEffects(c));
      expect(effect.audits).toBe(1);
      expect(effect.results).toBe(1);
      const { rows } = await db.query(
        `select payload_hash from command_results
          where actor_id = $1 and operation = $2 and idempotency_key = $3`,
        [hrActor, c.operation, requestId],
      );
      expect(rows[0]?.payload_hash).toBe(c.digest(single(requestId)));
      const again = await hrPost("caddy", c.path, single(requestId));
      expect(orgOutcome(again)).toEqual(orgOutcome(first));
      expect(delta(before, await hrEffects(c))).toEqual(effect);

      const pair = await c.prepare();
      const pairId = randomUUID();
      const pairBefore = await hrEffects(c);
      const [a, b] = await Promise.all([
        hrPost("caddy", c.path, pair(pairId)),
        hrPost("caddy", c.path, pair(pairId)),
      ]);
      expect(orgOutcome(a)).toEqual(orgOutcome(b));
      expect(delta(pairBefore, await hrEffects(c))).toEqual(effect);
      hrBaseline.set(c, { effect, statuses: [a.status, b.status] });

      const reused = await hrPost(
        "caddy",
        c.path,
        c.changed(single(requestId)),
      );
      expect(orgOutcome(reused)).toEqual({ status: 409, body: c.reused });
    });

  for (const c of hrCases)
    describe.skipIf(!onRust(c.path))(
      `Caddy와 Rust 인계 ${c.action} (${c.path}가 rust일 때)`,
      () => {
        it("Caddy가 저장한 대문자 요청 ID를 Rust가 그대로 찾고 다른 본문은 409다", async () => {
          const { effect } = hrBaseline.get(c) ?? {};
          expect(effect).toBeDefined();
          const body = await c.prepare();
          const requestId = randomUUID().toUpperCase();
          const before = await hrEffects(c);
          const first = await hrPost("caddy", c.path, body(requestId));
          const replay = await hrPost("rust", c.path, body(requestId));
          expect(orgOutcome(replay)).toEqual(orgOutcome(first));
          expect(delta(before, await hrEffects(c))).toEqual(effect);
          const reused = await hrPost(
            "rust",
            c.path,
            c.changed(body(requestId)),
          );
          expect(orgOutcome(reused)).toEqual({ status: 409, body: c.reused });
        });

        it(`같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
          const recorded = hrBaseline.get(c);
          expect(recorded).toBeDefined();
          for (let round = 0; round < ROUNDS; round++) {
            const body = await c.prepare();
            const requestId = randomUUID();
            const before = await hrEffects(c);
            const [a, b] = await Promise.all([
              hrPost("caddy", c.path, body(requestId)),
              hrPost("rust", c.path, body(requestId)),
            ]);
            expect(recorded?.statuses).toContain(a.status);
            expect(recorded?.statuses).toContain(b.status);
            expect(orgOutcome(a)).toEqual(orgOutcome(b));
            expect(delta(before, await hrEffects(c))).toEqual(recorded?.effect);
          }
        }, 120_000);
      },
    );
});

// recruiting.change(Task 4.5)는 command_results 인라인 멱등이다. 해시 입력은 recruitmentCommand.parse(body)
// 전체이고 다른 해시는 409 RECRUITMENT_CONFLICT "요청 ID가 다른 내용에 사용되었습니다."다. 같은 계정의 동시 요청은
// app_users FOR NO KEY UPDATE 행 잠금으로 직렬화된다. 입사(hire)는 그 안에서 `recruiting:<email>` advisory 잠금도
// 잡는다. performance.*(Task 4.5)는 공통 command()이고 해시 입력은 performanceCommand.safeParse().data 전체다
// (approvalWrite의 actor 잠금). 시험 조직 코드, 공고 코드, 사번은 RHOF 접두사로 만들고 끝나면 지운다.
const RP_TAG = "RHOF";
const RP_USERS = {
  recruiter: "api-handoff-rct",
  manager: "api-handoff-prf",
  evaluator: "api-handoff-eval",
};
type RpCase = {
  operation: string;
  action: string;
  path: string;
  user: keyof typeof RP_USERS;
  prepare: () => Promise<(requestId: string) => Record<string, unknown>>;
  changed: (body: Record<string, unknown>) => Record<string, unknown>;
  digest: (body: Record<string, unknown>) => string;
  reused: { code: string; message: string };
};
const rpClients: Record<keyof typeof RP_USERS, Client> = {} as never;
const rpActors: Record<keyof typeof RP_USERS, string> = {} as never;
let rpHome: string;
let rpToday: string;
let rpEvaluatorNo: string;
let rpEvaluator: string;
const rpTag = () => `${RP_TAG}-${randomUUID().slice(0, 8).toUpperCase()}`;
function rpPost(side: Side, c: RpCase, body: unknown) {
  return api.via(side, rpClients[c.user]).request("POST", c.path, body);
}
async function rpEffects(c: RpCase) {
  const postings = `select id from recruitment_postings where code like $3`;
  const orgs = `select id from organizations where code like $3`;
  const { rows } = await db.query(
    `select
       (select count(*) from recruitment_postings where code like $3)::int as postings,
       (select count(*) from recruitment_candidates where posting_id in (${postings}))::int as candidates,
       (select coalesce(sum(row_version), 0) from recruitment_candidates
          where posting_id in (${postings}))::int as candidateVersions,
       (select count(*) from employees where employee_no like $3)::int as employees,
       (select count(*) from performance_cycles where org_id in (${orgs}))::int as cycles,
       (select coalesce(sum(row_version), 0) from performance_cycles
          where org_id in (${orgs}))::int as cycleVersions,
       (select count(*) from performance_reviews where org_id in (${orgs}))::int as reviews,
       (select coalesce(sum(row_version), 0) from performance_reviews
          where org_id in (${orgs}))::int as reviewVersions,
       (select count(*) from audit_events
          where actor_id = $1 and action = $2 and outcome = 'SUCCESS')::int as audits,
       (select count(*) from command_results
          where actor_id = $1 and operation = $4)::int as results`,
    [rpActors[c.user], c.action, `${RP_TAG}-%`, c.operation],
  );
  return rows[0] as Record<string, number>;
}
async function rpEmployee(name: string) {
  const employeeNo = rpTag();
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date)
     values ($1, $2, $3, '2020-01-01') returning id`,
    [employeeNo, name, rpHome],
  );
  return { id: rows[0].id as string, employeeNo };
}
const rpCriteria = [{ name: "인계 기준", description: "인계 설명" }];
async function rpCycle(beginsOn: string, endsOn: string) {
  const { rows } = await db.query(
    `insert into performance_cycles (org_id, title, begins_on, ends_on, criteria)
     values ($1, '인계 평가', $2, $3, $4) returning id`,
    [rpHome, beginsOn, endsOn, JSON.stringify(rpCriteria)],
  );
  return rows[0].id as string;
}
async function rpReview(submitted: boolean) {
  const cycleId = await rpCycle(rpToday, rpToday);
  const target = await rpEmployee("인계 평가 대상");
  const { rows } = await db.query(
    `insert into performance_reviews
       (cycle_id, org_id, employee_id, evaluator_id, snapshot, result, submitted_at, row_version)
     values ($1, $2, $3, $4, $5, $6, case when $7 then now() end, case when $7 then 2 else 1 end)
     returning id`,
    [
      cycleId,
      rpHome,
      target.id,
      rpEvaluator,
      JSON.stringify({
        title: "인계 평가",
        beginsOn: rpToday,
        endsOn: rpToday,
        criteria: rpCriteria,
        employeeNo: target.employeeNo,
        employeeName: "인계 평가 대상",
        evaluatorNo: rpEvaluatorNo,
        evaluatorName: "인계 평가자",
      }),
      submitted ? JSON.stringify({ scores: [3], feedback: "인계 의견" }) : null,
      submitted,
    ],
  );
  return rows[0].id as string;
}
async function rpCleanup() {
  const orgs = `select id from organizations where code like $1`;
  const postings = `select id from recruitment_postings where code like $1`;
  const like = [`${RP_TAG}-%`];
  const names = Object.values(RP_USERS);
  await db.query(
    `delete from performance_reviews where org_id in (${orgs})`,
    like,
  );
  await db.query(
    `delete from performance_cycles where org_id in (${orgs})`,
    like,
  );
  await db.query(
    `delete from recruitment_candidates where posting_id in (${postings})`,
    like,
  );
  await db.query(`delete from recruitment_postings where code like $1`, like);
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = any($1))`,
    [names],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = any($1)`,
    [names],
  );
  await db.query(`delete from "user" where username = any($1)`, [names]);
  await db.query(
    `delete from employees where employee_no like $1 or org_id in (${orgs})`,
    like,
  );
  await db.query(`delete from organizations where code like $1`, like);
}
const recruitingReused = {
  code: "RECRUITMENT_CONFLICT",
  message: "요청 ID가 다른 내용에 사용되었습니다.",
};
const recruitingDigest = (b: Record<string, unknown>) =>
  sha256(recruitmentCommand.parse(b));
const performanceDigest = (b: Record<string, unknown>) =>
  sha256(performanceCommand.parse(b));
const rpCases: RpCase[] = [
  {
    operation: "recruiting.change",
    action: "recruiting.createPosting",
    path: "/api/recruiting",
    user: "recruiter",
    prepare: async () => {
      const code = ` ${rpTag().toLowerCase()} `;
      return (requestId) => ({
        action: "createPosting",
        requestId,
        orgId: rpHome,
        code,
        title: " 인계 공고 ",
        position: "담당",
      });
    },
    changed: (body) => ({ ...body, title: "다른 공고" }),
    digest: recruitingDigest,
    reused: recruitingReused,
  },
  {
    operation: "recruiting.change",
    action: "recruiting.hire",
    path: "/api/recruiting",
    user: "recruiter",
    prepare: async () => {
      const code = rpTag();
      const { rows } = await db.query(
        `with posting as (
           insert into recruitment_postings (code, title, position, org_id)
           values ($1, '인계 공고', '담당', $2) returning id)
         insert into recruitment_candidates (posting_id, name, email, stage, interview_at)
         select id, '인계 지원자', $3, 'PASSED', timestamptz '2024-02-12 01:30:00+00'
         from posting returning id`,
        [code, rpHome, `${code.toLowerCase()}@example.test`],
      );
      const candidateId = rows[0].id as string;
      const employeeNo = ` ${rpTag().toLowerCase()} `;
      return (requestId) => ({
        action: "hire",
        candidateId,
        rowVersion: 1,
        requestId,
        hireDate: "2024-02-13",
        employeeNo,
      });
    },
    changed: (body) => ({ ...body, hireDate: "2024-02-14" }),
    digest: recruitingDigest,
    reused: recruitingReused,
  },
  {
    operation: "performance.saveCycle",
    action: "performance.saveCycle",
    path: "/api/performance",
    user: "manager",
    prepare: async () => (requestId) => ({
      action: "saveCycle",
      requestId,
      id: null,
      rowVersion: null,
      orgId: rpHome,
      title: " 인계 평가 ",
      beginsOn: rpToday,
      endsOn: rpToday,
      criteria: [{ name: " 인계 기준 ", description: "인계 설명" }],
    }),
    changed: (body) => ({ ...body, title: "다른 평가" }),
    digest: performanceDigest,
    reused: commandReused,
  },
  {
    operation: "performance.assign",
    action: "performance.assign",
    path: "/api/performance",
    user: "manager",
    prepare: async () => {
      const cycleId = await rpCycle(rpToday, rpToday);
      const target = await rpEmployee("인계 배정 대상");
      return (requestId) => ({
        action: "assign",
        requestId,
        cycleId,
        rowVersion: null,
        employeeNo: ` ${target.employeeNo} `,
        evaluatorNo: rpEvaluatorNo,
      });
    },
    changed: (body) => ({ ...body, rowVersion: 1 }),
    digest: performanceDigest,
    reused: commandReused,
  },
  {
    operation: "performance.submit",
    action: "performance.submit",
    path: "/api/performance",
    user: "evaluator",
    prepare: async () => {
      const id = await rpReview(false);
      return (requestId) => ({
        action: "submit",
        requestId,
        id,
        rowVersion: 1,
        scores: [3],
        feedback: " 인계 의견 ",
      });
    },
    changed: (body) => ({ ...body, scores: [4] }),
    digest: performanceDigest,
    reused: commandReused,
  },
  {
    operation: "performance.finalize",
    action: "performance.finalize",
    path: "/api/performance",
    user: "manager",
    prepare: async () => {
      const id = await rpReview(true);
      return (requestId) => ({
        action: "finalize",
        requestId,
        id,
        rowVersion: 2,
      });
    },
    changed: (body) => ({ ...body, rowVersion: 3 }),
    digest: performanceDigest,
    reused: commandReused,
  },
];
const rpBaseline = new Map<
  RpCase,
  { effect: Record<string, number>; statuses: number[] }
>();

describe("recruiting.change, performance.*: 요청 ID 인계", () => {
  beforeAll(async () => {
    await rpCleanup();
    rpHome = (
      await db.query(
        `insert into organizations (code, name) values ($1, '인계 채용 평가 조직') returning id`,
        [`${RP_TAG}-HOME`],
      )
    ).rows[0].id;
    const manager = await rpEmployee("인계 평가 관리자");
    const evaluator = await rpEmployee("인계 평가자");
    rpEvaluator = evaluator.id;
    rpEvaluatorNo = evaluator.employeeNo;
    const accounts: [keyof typeof RP_USERS, string, string, string?][] = [
      ["recruiter", "HR_ADMIN", "ALL"],
      ["manager", "HR_ADMIN", "ORG", manager.id],
      ["evaluator", "ORG_MANAGER", "ORG", evaluator.id],
    ];
    for (const [key, role, dataScope, employeeId] of accounts) {
      rpClients[key] = await api.createUser({
        username: RP_USERS[key],
        role,
        orgId: rpHome,
        dataScope,
        employeeId,
      });
      rpActors[key] = (
        await db.query(
          `select id from app_users where issuer = 'local-password' and subject = $1`,
          [RP_USERS[key]],
        )
      ).rows[0].id;
    }
    const workspace = await api
      .via("caddy", rpClients.manager)
      .request("GET", "/api/performance");
    expect(workspace.status).toBe(200);
    rpToday = (workspace.body as { today: string }).today;
  });
  afterAll(rpCleanup);

  for (const c of rpCases)
    it(`Caddy 단독 ${c.action}: 재전송, 동시 요청, 다른 본문`, async () => {
      const single = await c.prepare();
      const requestId = randomUUID();
      const before = await rpEffects(c);
      const first = await rpPost("caddy", c, single(requestId));
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const effect = delta(before, await rpEffects(c));
      expect(effect.audits).toBe(1);
      expect(effect.results).toBe(1);
      const { rows } = await db.query(
        `select payload_hash from command_results
          where actor_id = $1 and operation = $2 and idempotency_key = $3`,
        [rpActors[c.user], c.operation, requestId],
      );
      expect(rows[0]?.payload_hash).toBe(c.digest(single(requestId)));
      const again = await rpPost("caddy", c, single(requestId));
      expect(orgOutcome(again)).toEqual(orgOutcome(first));
      expect(delta(before, await rpEffects(c))).toEqual(effect);

      const pair = await c.prepare();
      const pairId = randomUUID();
      const pairBefore = await rpEffects(c);
      const [a, b] = await Promise.all([
        rpPost("caddy", c, pair(pairId)),
        rpPost("caddy", c, pair(pairId)),
      ]);
      expect(orgOutcome(a)).toEqual(orgOutcome(b));
      expect(delta(pairBefore, await rpEffects(c))).toEqual(effect);
      rpBaseline.set(c, { effect, statuses: [a.status, b.status] });

      const reused = await rpPost("caddy", c, c.changed(single(requestId)));
      expect(orgOutcome(reused)).toEqual({ status: 409, body: c.reused });
    });

  for (const c of rpCases)
    describe.skipIf(!onRust(c.path))(
      `Caddy와 Rust 인계 ${c.action} (${c.path}가 rust일 때)`,
      () => {
        it("Caddy가 저장한 대문자 요청 ID를 Rust가 그대로 찾고 다른 본문은 409다", async () => {
          const { effect } = rpBaseline.get(c) ?? {};
          expect(effect).toBeDefined();
          const body = await c.prepare();
          const requestId = randomUUID().toUpperCase();
          const before = await rpEffects(c);
          const first = await rpPost("caddy", c, body(requestId));
          const replay = await rpPost("rust", c, body(requestId));
          expect(orgOutcome(replay)).toEqual(orgOutcome(first));
          expect(delta(before, await rpEffects(c))).toEqual(effect);
          const reused = await rpPost("rust", c, c.changed(body(requestId)));
          expect(orgOutcome(reused)).toEqual({ status: 409, body: c.reused });
        });

        it(`같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
          const recorded = rpBaseline.get(c);
          expect(recorded).toBeDefined();
          for (let round = 0; round < ROUNDS; round++) {
            const body = await c.prepare();
            const requestId = randomUUID();
            const before = await rpEffects(c);
            const [a, b] = await Promise.all([
              rpPost("caddy", c, body(requestId)),
              rpPost("rust", c, body(requestId)),
            ]);
            expect(recorded?.statuses).toContain(a.status);
            expect(recorded?.statuses).toContain(b.status);
            expect(orgOutcome(a)).toEqual(orgOutcome(b));
            expect(delta(before, await rpEffects(c))).toEqual(recorded?.effect);
          }
        }, 120_000);
      },
    );
});

// 근태(Task 5.1). attendance.calendar.save와 attendance.calendar.national은 공통 command()다(approvalWrite의 actor
// 잠금 뒤 `work-calendar:<orgId>` 잠금). 해시 입력은 각각 workCalendarCommand.parse(body),
// nationalHolidayCommand.parse(body) 전체다. 타각(attendance.punch)은 command_results가 아니라
// attendance_punches(employee_id, request_id) unique와 previousId 체인으로 멱등을 지킨다. 같은 사원의 동시 타각은
// employees FOR UPDATE로 직렬화되어 늦은 쪽이 저장한 타각을 돌려주고, 다른 종류는 409 CONFLICT다
// (attendance/service.ts:187-246). 시험 조직 코드와 사번은 ATHOF 접두사로 만들고 끝나면 지운다.
const AT_TAG = "ATHOF";
const AT_USER = "api-handoff-att";
type AtCase = {
  operation: string;
  documentPath?: () => string;
  auditAction?: string;
  effect?: string;
  path: string;
  results: number;
  prepare: () => Promise<(requestId: string) => Record<string, unknown>>;
  changed: (body: Record<string, unknown>) => Record<string, unknown>;
  digest?: (body: Record<string, unknown>) => string;
  reused: { code: string; message: string };
};
let atClient: Client;
let atActor: string;
let atHome: string;
let atEmployee: string;
const atNo = AT_TAG + "-WORK";
let atDay = 0;
const atTag = () => `${AT_TAG}-${randomUUID().slice(0, 8).toUpperCase()}`;
function atPost(side: Side, c: AtCase, body: unknown) {
  return api
    .via(side, atClient)
    .request("POST", c.documentPath?.() ?? c.path, body);
}
async function atEffects(c: AtCase) {
  if (
    c.operation.startsWith("training.") ||
    c.operation.startsWith("benefits.")
  ) {
    const { rows } = await db.query(
      `select
      (select count(*) from training_courses where code like $3)::int as courses,
      (select count(*) from training_offerings o join training_courses c on c.id=o.course_id where c.code like $3)::int as offerings,
      (select count(*) from education_courses where code like $3)::int as adapters,
      (select count(*) from training_requirements where org_id=$4)::int as requirements,
      (select count(*) from training_targets t join training_requirements r on r.id=t.requirement_id where r.org_id=$4)::int as targets,
      (select count(*) from training_targets where recorded_by=$1)::int as completions,
      (select count(*) from benefit_policies where org_id=$5)::int as policies,
      (select count(*) from benefit_requests where org_id=$5)::int as requests,
      (select count(*) from benefit_requests where org_id=$5 and status='APPROVED')::int as decisions,
      (select count(*) from benefit_requests where org_id=$5 and status='WITHDRAWN')::int as withdrawals,
      (select count(*) from audit_events where actor_id=$1 and action=$2 and outcome='SUCCESS')::int as audits,
      ((select count(*) from command_results where actor_id=$1 and operation=$2)+
       (select count(*) from benefit_commands where actor_id=$1 and action=$2))::int as results`,
      [atActor, c.operation, coursePrefix + "%", trainingOrg, atHome],
    );
    return rows[0] as Record<string, number>;
  }
  const orgs = `select id from organizations where code like $3`;
  const { rows } = await db.query(
    `select
       (select count(*) from work_calendar_days where org_id in (${orgs}))::int as marks,
       (select coalesce(sum(row_version), 0) from work_calendar_days
          where org_id in (${orgs}))::int as markVersions,
       (select count(*) from attendance_punches where employee_id in (
          select id from employees where org_id in (${orgs})))::int as punches,
       (select count(*) from day_work_plans where org_id in (${orgs}))::int as plans,
       (select count(*) from punch_corrections where org_id in (${orgs}))::int as corrections,
       (select count(*) from punch_corrections where org_id in (${orgs}) and status='rejected')::int as rejected,
       (select count(*) from day_work_closures where org_id in (${orgs}))::int as closures,
       (select count(*) from work_regime_assignments where org_id in (${orgs}))::int as assignments,
       (select count(*) from work_regime_settlements where org_id in (${orgs}))::int as settlements,
       (select count(*) from leave_policies where code like $3)::int as policies,
       (select count(*) from pay_schedules where created_by=$1)::int as payrules,
       (select count(*) from pay_schedules where cancelled_by=$1 and cancelled_at is not null)::int as paycancelled,
       (select count(*) from payroll_profiles where employee_id = $5)::int as salaryschedule,
       (select count(*) from payroll_profiles where employee_id = $5 and status='CANCELLED')::int as salarycancel,
       (select count(*) from payroll_tax_profiles where employee_id = $5)::int as taxschedule,
       (select count(*) from payroll_tax_profiles where employee_id = $5 and status='CANCELLED')::int as taxcancel,
       (select count(*) from leave_accrual_reviews where reviewed_by=$1)::int as reviews,
       (select count(*) from leave_statutory_entitlements where posted_by=$1)::int as entitlements,
       (select count(*) from leave_promotion_notices where issued_by=$1)::int as notices,
       (select count(*) from leave_promotion_reads where read_by=$1)::int as reads,
       (select count(*) from leave_promotion_plans where submitted_by=$1)::int as leaveplans,
       (select coalesce(sum(row_version),0) from leave_promotion_cases where org_id in (${orgs}))::int as promotionversions,
       (select count(*) from audit_events
          where actor_id = $1 and action = $4 and outcome = 'SUCCESS')::int as audits,
       (select count(*) from command_results
          where actor_id = $1 and operation = $2)::int as results`,
    [
      atActor,
      c.operation,
      `${AT_TAG}-%`,
      c.auditAction ?? c.operation,
      atEmployee,
    ],
  );
  return rows[0] as Record<string, number>;
}
async function atCleanup() {
  if (scheduleOrgs.length)
    await db.query(
      "delete from pay_schedules where org_id=any($1) and created_by=$2",
      [scheduleOrgs, atActor],
    );
  if (atEmployee) {
    await db.query("delete from payroll_tax_profiles where employee_id=$1", [
      atEmployee,
    ]);
    await db.query("delete from payroll_profiles where employee_id=$1", [
      atEmployee,
    ]);
  }
  if (trainingOrg) {
    await db.query(
      "delete from training_targets where requirement_id in (select id from training_requirements where org_id=$1)",
      [trainingOrg],
    );
    await db.query("delete from training_requirements where org_id=$1", [
      trainingOrg,
    ]);
    const saved = await db.query<{ id: string }>(
      "select result->>'id' as id from command_results where actor_id=$1 and operation='training.course.save'",
      [atActor],
    );
    const owned = [...seededCourseIds, ...saved.rows.map((r) => r.id)];
    const { rows } = await db.query(
      "delete from training_offerings where course_id=any($1) returning education_course_id",
      [owned],
    );
    await db.query("delete from education_courses where id=any($1)", [
      rows.map((row) => row.education_course_id),
    ]);
    await db.query("delete from training_courses where id=any($1)", [owned]);
    await db.query("delete from benefit_commands where actor_id=$1", [atActor]);
    await db.query("delete from benefit_requests where org_id=$1", [atHome]);
    await db.query("delete from benefit_policies where org_id=$1", [atHome]);
  }
  await cleanupLeaveHandoff();
  const orgs = `select id from organizations where code like $1`;
  const like = [`${AT_TAG}-%`];
  const regimePerson = `select e.org_id, e.id from employees e join organizations o on o.id=e.org_id
    where o.code=$1 and e.employee_no=$2`;
  const personKeys = [`${AT_TAG}-HOME`, regimeStaff];
  await db.query(
    `delete from work_regime_settlements where (org_id, employee_id) in (${regimePerson})`,
    personKeys,
  );
  await db.query(
    `delete from work_regime_assignments where (org_id, employee_id) in (${regimePerson})`,
    personKeys,
  );
  await db.query(
    `delete from attendance_punches where employee_id in (
       select id from employees where org_id in (${orgs}))`,
    like,
  );
  await db.query(
    `delete from work_calendar_days where org_id in (${orgs})`,
    like,
  );
  await db.query(
    `delete from punch_corrections where org_id in (${orgs})`,
    like,
  );
  await db.query(
    `delete from day_work_closures where org_id in (${orgs})`,
    like,
  );
  await db.query(`delete from day_work_plans where org_id in (${orgs})`, like);
  await db.query(
    `delete from leave_policies where code like $1 and id in (
       select (c.result->>'id')::uuid from command_results c
       join app_users a on c.actor_id=a.id where c.operation='leave.change'
       and a.issuer='local-password' and a.subject=$2)`,
    [like[0], AT_USER],
  );
  await db.query(
    `delete from app_users where issuer='handoff-work' and org_id in (${orgs})`,
    like,
  );
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = $1)`,
    [AT_USER],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = $1`,
    [AT_USER],
  );
  await db.query(`delete from "user" where username = $1`, [AT_USER]);
  await db.query(`delete from employees where org_id in (${orgs})`, like);
  await db.query(`delete from organizations where code like $1`, like);
}
const punchStale = {
  code: "CONFLICT",
  message: "타각 상태가 변경되었습니다. 기록을 확인하고 다시 시도하세요.",
};
const workPath = "/api/attendance/work";
const workReused = {
  code: "WORK_CONFLICT",
  message: "요청 ID가 이미 사용되었습니다.",
};
let workDay = 0,
  workMonth = 0;
const nextWorkDay = () =>
  new Date(Date.UTC(2023, 0, ++workDay)).toISOString().slice(0, 10);
const oneDay = (date: string) => ({
  from: date,
  to: date,
  weekdays: [7, 6, 5, 4, 3, 2, 1],
  start: "09:00",
  end: "18:00",
  breakStart: null,
  breakEnd: null,
});
async function prepareWork(date: string) {
  const result = await api.via("caddy", atClient).request("POST", workPath, {
    type: "assign",
    id: randomUUID(),
    employeeNo: atNo,
    plan: oneDay(date),
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
}
const regimePath = "/api/attendance/regimes";
const regimeStaff = AT_TAG + "-STAFF";
let regimeWeek = 0;
function nextRegime() {
  const start = 1 + 7 * regimeWeek++;
  const date = (offset: number) =>
    new Date(Date.UTC(2024, 0, start + offset)).toISOString().slice(0, 10);
  const from = date(0);
  return {
    kind: "FLEXIBLE_2_WEEK",
    from,
    to: date(6),
    workRulesRef: " 인계 취업규칙 ",
    wageProtectionRef: "인계 임금보전",
    eligibilityConfirmed: true,
    days: [
      {
        date: from,
        start: "09:00",
        end: "18:00",
        breakStart: "12:00",
        breakEnd: "13:00",
      },
    ],
  };
}
const accrualPath = "/api/leave/accrual";
const promotionPath = "/api/leave/promotion";
const atLeaveCode = atTag();
const leavePolicyIds: string[] = [];
let atPolicy: string,
  leaveToday: string,
  periodStart: string,
  periodEnd: string;
let lotSequence = 0;

async function cleanupLeaveHandoff() {
  if (!leavePolicyIds.length) return;
  const owned = [leavePolicyIds, atActor];
  const reviews = `select id from leave_accrual_reviews where policy_id=any($1) and reviewed_by=$2`;
  const lots = `select id from leave_statutory_entitlements where review_id in (${reviews})`;
  await db.query(
    `delete from leave_promotion_reads where notice_id in (select id from leave_promotion_notices where entitlement_id in (${lots}))`,
    owned,
  );
  await db.query(
    `delete from leave_promotion_plans where entitlement_id in (${lots})`,
    owned,
  );
  await db.query(
    `delete from leave_promotion_notices where entitlement_id in (${lots})`,
    owned,
  );
  await db.query(
    `delete from leave_promotion_cases where entitlement_id in (${lots})`,
    owned,
  );
  await db.query(
    `delete from leave_statutory_entitlements where id in (${lots})`,
    owned,
  );
  await db.query(
    `delete from leave_accrual_reviews where id in (${reviews})`,
    owned,
  );
  await db.query("delete from leave_policies where id=any($1)", [
    leavePolicyIds,
  ]);
  leavePolicyIds.length = 0;
}

async function prepareLeaveHandoff() {
  const date = (
    await db.query(`select current_day::text as today,
     (date_trunc('month',current_day) - interval '1 month')::date::text as start,
     (date_trunc('month',current_day)::date-1)::text as finish
     from (select (clock_timestamp() at time zone 'Asia/Seoul')::date as current_day) d`)
  ).rows[0];
  leaveToday = date.today;
  periodStart = date.start;
  periodEnd = date.finish;
  const year = Number(leaveToday.slice(0, 4));
  const policies = await db.query(
    `insert into leave_policies (year,code,name,unit)
    values ($1,$2,'인계 연차',30),($3,$2,'인계 연차',30) returning id, year`,
    [year, atLeaveCode, year + 1],
  );
  leavePolicyIds.push(...policies.rows.map((p) => p.id));
  atPolicy = policies.rows.find((p) => p.year === year).id;
}

async function prepareReview() {
  const employeeId = (
    await db.query(
      `insert into employees (employee_no,org_id,name,hire_date)
    values ($1,$2,'연차 인계 사원',$3) returning id`,
      [atTag(), atHome, periodStart],
    )
  ).rows[0].id as string;
  const selection = {
    employeeId,
    policyId: atPolicy,
    kind: "FIRST_YEAR_MONTHLY",
    cycle: "1",
  };
  const query =
    accrualPath + "?" + new URLSearchParams({ view: "manage", ...selection });
  const response = await api.via("caddy", atClient).request("GET", query);
  expect(response.status).toBe(200);
  if (onRust(accrualPath)) {
    const rust = await api.via("rust", atClient).request("GET", query);
    expect(rust.body).toEqual(response.body);
  }
  const {
    preview: { version },
  } = z
    .object({ preview: z.object({ version: z.string().length(64) }) })
    .parse(response.body);
  return (requestId: string) => ({
    requestId,
    ...selection,
    cycle: 1,
    version,
    eligibility: "APPLICABLE",
    employmentEvidence: " 취업 증빙 ",
    schedule: { kind: "FULL_TIME", standardDailyMinutes: 480 },
    attendance: {
      reference: " 출근 증빙 ",
      months: [
        {
          periodStart,
          periodEnd,
          scheduledDays: 20,
          attendedDays: 20,
          deemedDays: 0,
          confirmedAbsentDays: 0,
          unconfirmedDays: 0,
        },
      ],
    },
    manualDecision: "NO_OVERLAP",
    manualMatches: [],
    note: " 합성 근거 ",
  });
}

// 실제 서버 시각이 어느 날이어도 사용 기간 안이다. 매번 별도 권리로 명령의 효과를 센다.
async function preparePromotion(action: string) {
  const own = action === "acknowledge" || action === "submitPlan";
  const { id: staff, actor } = (
    await db.query(
      `select employee_id as id,id as actor from app_users
     where issuer='handoff-work' and org_id=$1 and subject=$2`,
      [atHome, regimeStaff],
    )
  ).rows[0];
  const employee = own ? atEmployee : staff;
  lotSequence += 1;
  const start = shiftDay(leaveToday, -lotSequence);
  const { id: entitlementId } = (
    await db.query(
      `with review as (
      insert into leave_accrual_reviews(employee_id,org_id,policy_id,version,snapshot,reviewed_by)
      values($1,$2,$3,$4,$5,$6) returning id)
    insert into leave_statutory_entitlements(employee_id,org_id,review_id,policy_code,kind,period_start,period_end,valid_from,valid_through,minutes,posted_by)
    select $1,$2,id,$7,'ANNUAL',$8::date-365,$8::date-1,$8::date,$8::date+364,480,$6 from review returning id`,
      [
        employee,
        atHome,
        atPolicy,
        "0".repeat(64),
        {
          input: { schedule: { kind: "FULL_TIME", standardDailyMinutes: 480 } },
        },
        atActor,
        atLeaveCode,
        start,
      ],
    )
  ).rows[0];
  if (action === "issueFirst")
    return (requestId: string) => ({
      action,
      requestId,
      entitlementId,
      outsideReason: " 인계 확인 ",
    });
  await db.query(
    "insert into leave_promotion_cases (entitlement_id,employee_id,org_id) values ($1,$2,$3)",
    [entitlementId, employee, atHome],
  );
  // 대문자 재사용 본문이 항상 다른 해시가 되도록 첫 자리에 영문자를 둔다.
  const noticeId = "a" + randomUUID().slice(1);
  await db.query(
    `insert into leave_promotion_notices
    (entitlement_id,step,issued_on,window_start,window_end,plan_due_on,remaining_minutes,in_window,issued_by,id)
    values ($1,'FIRST',$2,$2,$2::date+9,$2::date+10,480,true,$3,$4)`,
    [entitlementId, leaveToday, own ? actor : atActor, noticeId],
  );
  if (action === "acknowledge")
    return (requestId: string) => ({ action, requestId, noticeId });
  const entries = [
    { date: shiftDay(leaveToday, 2), minutes: 240 },
    { date: shiftDay(leaveToday, 1), minutes: 240 },
  ];
  return (requestId: string) => ({
    action,
    requestId,
    entitlementId,
    rowVersion: 1,
    ...(action === "submitPlan"
      ? { entries }
      : { designations: entries, outsideReason: " 인계 확인 " }),
  });
}

// 교육 배정 대상이 타 시험의 사원 수에 따라 달라지지 않도록 별도 조직을 둔다.
let trainingOrg: string;
const coursePrefix = "TH" + randomUUID().slice(0, 8).toUpperCase() + "-";
const seededCourseIds: string[] = [];
let courseSeq = 0;
const nextCode = () => coursePrefix + ++courseSeq;
async function seedCourse() {
  const { rows } = await db.query(
    "insert into training_courses(code,name) values ($1,'인계 과정') returning id",
    [nextCode()],
  );
  seededCourseIds.push(rows[0].id);
  return rows[0].id as string;
}
async function seedPolicy() {
  const { rows } = await db.query(
    `insert into benefit_policies(org_id,code,name,limit_amount,budget_cycle,starts_on,ends_on)
    values ($1,$2,'인계 복지',10000,'MONTHLY','2020-01-01','2099-12-31') returning id`,
    [atHome, atTag()],
  );
  return rows[0].id as string;
}
// 한 사례의 두 서버는 같은 URL과 본문을 쓴다. 다음 사례에서만 새 신청을 준비한다.
let benefitTarget: string;
async function seedRequest(own: boolean) {
  const { rows } = await db.query(
    `insert into benefit_requests(policy_id,policy_version,budget_period,benefit_name,employee_id,org_id,limit_amount,amount,description)
    select $1,1,$2,'인계 복지',id,org_id,10000,3000,'신청' from employees where employee_no=$3 and org_id=$4 returning id`,
    [
      await seedPolicy(),
      leaveToday.slice(0, 7),
      own ? atNo : regimeStaff,
      atHome,
    ],
  );
  benefitTarget = rows[0].id;
}
const benefitReused = {
  code: "CONFLICT",
  message: "이미 사용한 요청 번호입니다.",
};
let payrollDay = 0;
const payrollHandoff = [false, true].flatMap((tax) =>
  ["schedule", "cancel"].map((action): AtCase => {
    const path = tax ? "/api/payroll/tax-profiles" : "/api/payroll-profiles";
    const operation = tax ? "payroll.taxProfile." + action : "payroll.profile";
    return {
      operation,
      path,
      results: 1,
      auditAction: tax ? operation : operation + "." + action,
      effect: (tax ? "tax" : "salary") + action,
      prepare: async () => {
        const schedule = {
          action: "schedule",
          employeeId: atEmployee,
          effectiveFrom: new Date(Date.UTC(2028, 0, ++payrollDay))
            .toISOString()
            .slice(0, 10),
          reason: " 인계 등록 ",
          ...(tax
            ? {
                familyCount: 2,
                eligibleChildren: 1,
                rate: 100,
                mealExempt: true,
              }
            : { monthlySalary: " 3200000.00 ", evidenceRef: " 인계 " }),
        };
        if (action === "schedule")
          return (requestId) => ({ ...schedule, requestId });
        const created = await api
          .via("caddy", atClient)
          .request("POST", path, { ...schedule, requestId: randomUUID() });
        expect(created.status).toBe(200);
        const { id, rowVersion } = savedDraft.parse(created.body);
        return (requestId) => ({
          action,
          requestId,
          profileId: id,
          rowVersion,
          reason: " 취소 사유 ",
        });
      },
      digest: (b) =>
        sha256(
          (tax ? payrollTaxProfileCommand : payrollProfileCommand).parse(b),
        ),
      changed: (b) => ({ ...b, reason: "다른 사유" }),
      reused: tax
        ? commandReused
        : {
            code: "PAYROLL_PROFILE_CONFLICT",
            message: "요청 ID가 다른 내용에 사용되었습니다.",
          },
    };
  }),
);
const scheduleOrgs: string[] = [];
async function scheduleHandoffOrg() {
  const { rows } = await db.query(
    "insert into organizations(code,name) values ($1,'지급 기준 인계 조직') returning id",
    [atTag()],
  );
  scheduleOrgs.push(rows[0].id);
  return rows[0].id as string;
}

const atCases: AtCase[] = [
  {
    operation: "payroll.schedule.create",
    path: "/api/payroll/schedules",
    results: 1,
    effect: "payrules",
    prepare: async () => {
      const orgId = await scheduleHandoffOrg();
      return (requestId) => ({
        requestId,
        orgId,
        action: "create",
        previousId: null,
        effectiveMonth: "2096-01",
        label: "  인계 월말 지급  ",
        monthOffset: 1,
        day: null,
        adjustment: "PREVIOUS",
      });
    },
    changed: (body) => ({ ...body, day: 31 }),
    digest: (body) => sha256(payScheduleCommand.parse(body)),
    reused: commandReused,
  },
  {
    operation: "payroll.schedule.cancel",
    path: "/api/payroll/schedules",
    results: 1,
    effect: "paycancelled",
    prepare: async () => {
      const orgId = await scheduleHandoffOrg();
      const { rows } = await db.query(
        `insert into pay_schedules(org_id,effective_month,label,month_offset,day,adjustment,created_by)
         values ($1,'2096-02','인계 지급 예약',0,15,'NONE',$2) returning id`,
        [orgId, atActor],
      );
      const id = rows[0].id as string;
      return (requestId) => ({ requestId, orgId, action: "cancel", id });
    },
    changed: (body) => ({ ...body, id: randomUUID() }),
    digest: (body) => sha256(payScheduleCommand.parse(body)),
    reused: commandReused,
  },
  ...payrollHandoff,
  {
    operation: "training.course.save",
    path: "/api/training/courses",
    results: 1,
    effect: "courses",
    prepare: async () => {
      const code = nextCode();
      return (requestId) => ({
        requestId,
        id: null,
        rowVersion: null,
        code,
        name: " 인계 과정 ",
        active: true,
      });
    },
    changed: (b) => ({ ...b, name: "다른 과정" }),
    digest: (b) => sha256(trainingCourseCommand.parse(b)),
    reused: commandReused,
  },
  {
    operation: "training.offering.save",
    path: "/api/training/offerings",
    results: 1,
    effect: "offerings",
    prepare: async () => {
      const courseId = await seedCourse(),
        code = nextCode();
      return (requestId) => ({
        requestId,
        id: null,
        rowVersion: null,
        courseId,
        code,
        enrollFrom: leaveToday,
        enrollThrough: leaveToday,
        startsOn: leaveToday,
        endsOn: leaveToday,
        capacity: 5,
        open: true,
      });
    },
    changed: (b) => ({ ...b, capacity: 7 }),
    digest: (b) => sha256(trainingOfferingCommand.parse(b)),
    reused: commandReused,
  },
  {
    operation: "training.requirement.assign",
    path: "/api/training/requirements",
    results: 1,
    effect: "requirements",
    prepare: async () => {
      const courseId = await seedCourse();
      return (requestId) => ({
        requestId,
        courseId,
        orgId: trainingOrg,
        dueOn: shiftDay(leaveToday, 7),
      });
    },
    changed: (b) => ({ ...b, dueOn: shiftDay(leaveToday, 8) }),
    digest: (b) => sha256(publishTrainingRequirement.parse(b)),
    reused: commandReused,
  },
  {
    operation: "training.target.complete",
    path: "/api/training/completions",
    results: 1,
    effect: "completions",
    prepare: async () => {
      const { rows } = await db.query(
        `with req as (insert into training_requirements (course_id,org_id,year,due_on,assigned_on)
        values ($1,$2,extract(year from $3::date),$3,$3) returning id)
        insert into training_targets(requirement_id,employee_id) select req.id,e.id from req cross join employees e where e.org_id=$2 returning id`,
        [await seedCourse(), trainingOrg, leaveToday],
      );
      const targetId = rows[0].id;
      return (requestId) => ({
        requestId,
        targetId,
        completedOn: leaveToday,
        evidence: " 수료 근거 ",
      });
    },
    changed: (b) => ({ ...b, evidence: "다른 수료 근거" }),
    digest: (b) => sha256(completeTrainingTarget.parse(b)),
    reused: commandReused,
  },
  {
    operation: "benefits.policy.save",
    path: "/api/benefits/policies",
    results: 1,
    effect: "policies",
    prepare: async () => {
      const code = atTag();
      return (requestId) => ({
        requestId,
        id: null,
        rowVersion: null,
        orgId: atHome,
        code,
        name: " 인계 지원 ",
        limitAmount: 10000,
        startsOn: "2020-01-01",
        endsOn: "2099-12-31",
        active: true,
      });
    },
    changed: (b) => ({ ...b, limitAmount: 20000 }),
    digest: (b) => sha256(["", benefitPolicyCommand.parse(b)]),
    reused: benefitReused,
  },
  {
    operation: "benefits.request.submit",
    path: "/api/benefits",
    results: 1,
    effect: "requests",
    prepare: async () => {
      const policyId = await seedPolicy();
      return (requestId) => ({
        requestId,
        policyId,
        policyVersion: 1,
        amount: 3000,
        description: " 신청 사유 ",
      });
    },
    changed: (b) => ({ ...b, amount: 4000 }),
    digest: (b) => sha256([b.policyId, benefitRequestCommand.parse(b)]),
    reused: benefitReused,
  },
  {
    operation: "benefits.request.decide",
    path: "/api/benefits",
    documentPath: () => `/api/benefits/${benefitTarget}/decision`,
    results: 1,
    effect: "decisions",
    prepare: async () => {
      await seedRequest(false);
      return (requestId) => ({
        requestId,
        rowVersion: 1,
        decision: "APPROVED",
        approvedAmount: 2500,
      });
    },
    changed: (b) => ({ ...b, approvedAmount: 2400 }),
    digest: (b) => sha256([benefitTarget, benefitDecisionCommand.parse(b)]),
    reused: benefitReused,
  },
  {
    operation: "benefits.request.withdraw",
    path: "/api/benefits",
    documentPath: () => `/api/benefits/${benefitTarget}/withdraw`,
    results: 1,
    effect: "withdrawals",
    prepare: async () => {
      await seedRequest(true);
      return (requestId) => ({ requestId, rowVersion: 1 });
    },
    changed: (b) => ({ ...b, rowVersion: 2 }),
    digest: (b) => sha256([benefitTarget, benefitWithdrawCommand.parse(b)]),
    reused: benefitReused,
  },
  {
    operation: "leave.statutory.review",
    path: accrualPath + "/review",
    results: 1,
    effect: "reviews",
    prepare: prepareReview,
    changed: (b) => ({ ...b, note: "다른 검토" }),
    digest: (b) => sha256(reviewLeaveAccrualCommand.parse(b)),
    reused: commandReused,
  },
  {
    operation: "leave.statutory.apply",
    path: accrualPath + "/apply",
    results: 1,
    effect: "entitlements",
    prepare: async () => {
      const review = await prepareReview();
      const response = await api
        .via("caddy", atClient)
        .request("POST", accrualPath + "/review", review(randomUUID()));
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const { id: reviewId, version } = z
        .object({
          id: z.uuid(),
          version: z.string(),
          result: z.object({ status: z.literal("ELIGIBLE") }),
        })
        .parse(response.body);
      return (requestId) => ({ requestId, reviewId, version });
    },
    changed: (b) => ({ ...b, version: "0".repeat(64) }),
    digest: (b) => sha256(applyLeaveAccrualCommand.parse(b)),
    reused: commandReused,
  },
  ...(["issueFirst", "acknowledge", "submitPlan", "issueSecond"] as const).map(
    (action): AtCase => ({
      operation: "leave.promotion." + action,
      path: promotionPath,
      results: 1,
      effect:
        action === "acknowledge"
          ? "reads"
          : action === "submitPlan"
            ? "leaveplans"
            : "notices",
      prepare: () => preparePromotion(action),
      changed: (b) =>
        action === "acknowledge"
          ? { ...b, noticeId: String(b.noticeId).toUpperCase() }
          : action === "submitPlan"
            ? { ...b, entries: [...(b.entries as unknown[])].reverse() }
            : { ...b, outsideReason: "다른 사유" },
      digest: (b) => sha256(leavePromotionCommand.parse(b)),
      reused: commandReused,
    }),
  ),
  {
    operation: "attendance.regime.assign",
    path: regimePath,
    results: 1,
    effect: "assignments",
    prepare: async () => {
      const assignment = nextRegime();
      return (requestId) => ({
        requestId,
        employeeNo: regimeStaff,
        assignment,
      });
    },
    changed: (body) => ({
      ...body,
      assignment: { ...(body.assignment as object), agreementRef: null },
    }),
    digest: (body) => sha256(assignWorkRegimeCommand.parse(body)),
    reused: commandReused,
  },
  {
    operation: "attendance.regime.close",
    path: regimePath + "/settlements",
    results: 1,
    effect: "settlements",
    prepare: async () => {
      const assignment = nextRegime();
      const next = api.via("caddy", atClient);
      const saved = await next.request("POST", regimePath, {
        requestId: randomUUID(),
        employeeNo: regimeStaff,
        assignment,
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      const { id: assignmentId } = created.parse(saved.body);
      await db.query(
        `insert into attendance_punches (request_id,employee_id,org_id,actor_id,kind,at)
        select gen_random_uuid(),employee_id,org_id,$2,p.kind,($3::date+p.clock) at time zone 'Asia/Seoul'
        from work_regime_assignments cross join (values ('IN',time '09:00:00.500'),('BREAK',time '12:00'),('RESUME',time '13:00'),('OUT',time '18:00:00.500')) p(kind,clock)
        where id=$1`,
        [assignmentId, atActor, assignment.from],
      );
      // DB가 발급한 배정 ID와 밀리초가 포함된 같은 타각으로 두 서버의 정산 버전을 대조한다.
      const query =
        regimePath +
        "?" +
        new URLSearchParams({
          employeeNo: regimeStaff,
          date: assignment.from,
        });
      const seen = await next.request("GET", query);
      expect(seen.status).toBe(200);
      if (onRust(regimePath)) {
        const other = await api.via("rust", atClient).request("GET", query);
        expect(other.status).toBe(200);
        expect(other.body).toEqual(seen.body);
      }
      const {
        review: { version },
      } = z
        .object({
          review: z.object({
            canClose: z.literal(true),
            assignmentId: z.literal(assignmentId),
            version: z.string().length(64),
          }),
        })
        .parse(seen.body);
      return (requestId) => ({
        requestId,
        employeeNo: regimeStaff,
        assignmentId,
        version,
      });
    },
    changed: (body) => ({ ...body, version: "0".repeat(64) }),
    digest: (body) => sha256(closeWorkRegimeCommand.parse(body)),
    reused: commandReused,
  },
  {
    operation: "attendance.calendar.save",
    path: "/api/attendance/calendar",
    results: 1,
    prepare: async () => {
      // 날짜마다 새 항목이 되도록 2030-01-01부터 하루씩 옮긴다.
      atDay += 1;
      const date = new Date(Date.UTC(2030, 0, atDay))
        .toISOString()
        .slice(0, 10);
      return (requestId) => ({
        requestId,
        orgId: atHome,
        date,
        kind: "HOLIDAY",
        name: " 인계 휴무 ",
      });
    },
    changed: (body) => ({ ...body, name: "다른 휴무" }),
    digest: (b) => sha256(workCalendarCommand.parse(b)),
    reused: commandReused,
  },
  {
    operation: "attendance.calendar.national",
    path: "/api/attendance/calendar/national-holidays",
    results: 1,
    prepare: async () => {
      // 반영할 공휴일이 남아 있도록 조직을 새로 만들고 미리 본 버전을 쓴다.
      const orgId = (
        await db.query(
          `insert into organizations (code, name) values ($1, '인계 공휴일 조직') returning id`,
          [atTag()],
        )
      ).rows[0].id as string;
      const seen = await api
        .via("caddy", atClient)
        .request(
          "GET",
          `/api/attendance/calendar/national-holidays?year=2027&orgId=${orgId}`,
        );
      expect(seen.status, JSON.stringify(seen.body)).toBe(200);
      const { version, datasetVersion } = seen.body as {
        version: string;
        datasetVersion: string;
      };
      return (requestId) => ({
        requestId,
        year: " 2027",
        orgId,
        datasetVersion,
        version,
      });
    },
    changed: (body) => ({ ...body, version: "f".repeat(64) }),
    digest: (b) => sha256(nationalHolidayCommand.parse(b)),
    reused: commandReused,
  },
  {
    operation: "attendance.punch",
    path: "/api/attendance",
    results: 0,
    prepare: async () => {
      const { rows } = await db.query(
        `select request_id, kind from attendance_punches where employee_id = $1
          order by at desc, seq desc limit 1`,
        [atEmployee],
      );
      const previousId = (rows[0]?.request_id as string | undefined) ?? null;
      const kind = rows[0]?.kind === "IN" ? "OUT" : "IN";
      return (requestId) => ({ requestId, kind, previousId });
    },
    changed: (body) => ({ ...body, kind: body.kind === "IN" ? "OUT" : "IN" }),
    reused: punchStale,
  },
  // 근무는 command_results 없이 배정 ID, 정정 ID, 결정 상태, 마감 월로 재시도를 구분한다.
  {
    operation: "attendance.assign",
    path: workPath,
    results: 0,
    effect: "plans",
    prepare: async () => {
      const plan = oneDay(nextWorkDay());
      return (id) => ({ type: "assign", id, employeeNo: atNo, plan });
    },
    changed: (b) => ({ ...b, plan: { ...(b.plan as object), start: "08:00" } }),
    reused: workReused,
  },
  {
    operation: "attendance.request",
    path: workPath,
    results: 0,
    effect: "corrections",
    prepare: async () => {
      const day = nextWorkDay();
      await prepareWork(day);
      return (id) => ({
        type: "request",
        id,
        day,
        reason: " 누락 ",
        entries: [
          { kind: "IN", time: "09:00" },
          { kind: "OUT", time: "18:00" },
        ],
      });
    },
    changed: (b) => ({ ...b, reason: "다른 사유" }),
    reused: workReused,
  },
  {
    operation: "attendance.decide",
    path: workPath,
    results: 0,
    effect: "rejected",
    prepare: async () => {
      const id = randomUUID();
      await db.query(
        `insert into punch_corrections (id, employee_id, org_id, day, reason, entries, requested_by)
        select $1, employee_id, org_id, $2, '타각 누락', $3, id from app_users where issuer='handoff-work' and org_id=$4`,
        [
          id,
          nextWorkDay(),
          JSON.stringify([
            { kind: "IN", time: "09:00" },
            { kind: "OUT", time: "18:00" },
          ]),
          atHome,
        ],
      );
      return () => ({
        type: "decide",
        id,
        employeeNo: AT_TAG + "-STAFF",
        approve: false,
      });
    },
    changed: (b) => ({ ...b, approve: true }),
    reused: { code: "WORK_CONFLICT", message: "이미 처리된 정정 신청입니다." },
  },
  {
    operation: "attendance.close",
    path: workPath,
    results: 0,
    effect: "closures",
    prepare: async () => {
      const date = new Date(Date.UTC(2020, workMonth++, 10))
        .toISOString()
        .slice(0, 10);
      await prepareWork(date);
      await db.query(
        `insert into attendance_punches(request_id,employee_id,org_id,actor_id,kind,at)
        values ($1,$2,$3,$4,'IN',$5),($6,$2,$3,$4,'OUT',$7)`,
        [
          randomUUID(),
          atEmployee,
          atHome,
          atActor,
          date + "T09:00:00+09:00",
          randomUUID(),
          date + "T18:00:00+09:00",
        ],
      );
      const seen = await api
        .via("caddy", atClient)
        .request("GET", workPath + "?date=" + date);
      const { version } = z
        .object({ version: z.string().length(64), canClose: z.literal(true) })
        .parse(seen.body);
      return () => ({
        type: "close",
        employeeNo: atNo,
        month: date.slice(0, 7),
        version,
      });
    },
    changed: (b) => ({ ...b, version: "0".repeat(64) }),
    reused: {
      code: "WORK_CONFLICT",
      message: "집계가 변경되었습니다. 다시 조회하세요.",
    },
  },
  {
    operation: "leave.change",
    auditAction: "leave.createPolicy",
    path: "/api/leave",
    results: 1,
    effect: "policies",
    prepare: async () => {
      const code = atTag().toLowerCase();
      return (requestId) => ({
        action: "createPolicy",
        requestId,
        year: 2026,
        code,
        name: " 인계 휴가 ",
        unit: 30,
      });
    },
    digest: (b) => sha256(leaveCommand.parse(b)),
    changed: (b) => ({ ...b, unit: 15 }),
    reused: {
      code: "LEAVE_CONFLICT",
      message: "요청 ID가 다른 내용에 사용되었습니다.",
    },
  },
];
const atBaseline = new Map<
  AtCase,
  { effect: Record<string, number>; statuses: number[] }
>();

describe("attendance.*: 요청 ID 인계", () => {
  beforeAll(async () => {
    await atCleanup();
    atHome = (
      await db.query(
        `insert into organizations (code, name) values ($1, '인계 근태 조직') returning id`,
        [`${AT_TAG}-HOME`],
      )
    ).rows[0].id;
    atEmployee = (
      await db.query(
        `insert into employees (employee_no, name, org_id, hire_date)
         values ($1, '인계 근태 사원', $2, '2020-01-01') returning id`,
        [atNo, atHome],
      )
    ).rows[0].id;
    atClient = await api.createUser({
      username: AT_USER,
      role: "HR_ADMIN",
      orgId: atHome,
      dataScope: "ALL",
      employeeId: atEmployee,
    });
    // 직접 로그인하지 않는 정정 신청자. 결정자는 위의 HR_ADMIN이다.
    await db.query(
      `with person as (
      insert into employees (employee_no,name,org_id,hire_date) values ($1,'정정 신청자',$2,'2020-01-01') returning id
    ) insert into app_users (issuer,subject,role_code,data_scope,org_id,employee_id)
      select 'handoff-work',$1,'PURCHASE_REQUESTER','SELF',$2,id from person`,
      [AT_TAG + "-STAFF", atHome],
    );
    atActor = (
      await db.query(
        `select id from app_users where issuer = 'local-password' and subject = $1`,
        [AT_USER],
      )
    ).rows[0].id;
    await prepareLeaveHandoff();
    trainingOrg = (
      await db.query(
        "insert into organizations (code,name) values ($1,'교육 인계 조직') returning id",
        [atTag()],
      )
    ).rows[0].id;
    await db.query(
      "insert into employees(employee_no,org_id,name,hire_date) values ($1,$2,'교육 대상','2020-01-01')",
      [atTag(), trainingOrg],
    );
  });
  afterAll(atCleanup);

  for (const c of atCases)
    it(`Caddy 단독 ${c.auditAction?.startsWith("payroll.") ? c.auditAction : c.operation}: 재전송, 동시 요청, 다른 본문`, async () => {
      const single = await c.prepare();
      const requestId = randomUUID();
      const before = await atEffects(c);
      const first = await atPost("caddy", c, single(requestId));
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const effect = delta(before, await atEffects(c));
      expect(effect.audits).toBe(1);
      if (c.effect) expect(effect[c.effect]).toBe(1);
      if (c.operation === "training.offering.save")
        expect(effect.adapters).toBe(1);
      if (c.operation === "training.requirement.assign")
        expect(effect.targets).toBe(1);
      expect(effect.results).toBe(c.results);
      if (c.digest) {
        const { rows } = await db.query(
          c.operation.startsWith("benefits.")
            ? `select signature as payload_hash from benefit_commands where actor_id=$1 and action=$2 and request_id=$3`
            : `select payload_hash from command_results
            where actor_id = $1 and operation = $2 and idempotency_key = $3`,
          [atActor, c.operation, requestId],
        );
        expect(rows[0]?.payload_hash).toBe(c.digest(single(requestId)));
      }
      const again = await atPost("caddy", c, single(requestId));
      expect(orgOutcome(again)).toEqual(orgOutcome(first));
      expect(delta(before, await atEffects(c))).toEqual(effect);
      const reused = await atPost("caddy", c, c.changed(single(requestId)));
      expect(orgOutcome(reused)).toEqual({ status: 409, body: c.reused });

      const pair = await c.prepare();
      const pairId = randomUUID();
      const pairBefore = await atEffects(c);
      const [a, b] = await Promise.all([
        atPost("caddy", c, pair(pairId)),
        atPost("caddy", c, pair(pairId)),
      ]);
      expect(a.status).toBe(first.status);
      expect(orgOutcome(a)).toEqual(orgOutcome(b));
      expect(delta(pairBefore, await atEffects(c))).toEqual(effect);
      atBaseline.set(c, { effect, statuses: [a.status, b.status] });
    });

  for (const c of atCases)
    describe.skipIf(!onRust(c.path))(
      `Caddy와 Rust 인계 ${c.auditAction?.startsWith("payroll.") ? c.auditAction : c.operation} (${c.path}가 rust일 때)`,
      () => {
        it("Caddy에서 저장한 요청을 Rust에서 재전송하고 다른 본문은 409다", async () => {
          const { effect } = atBaseline.get(c) ?? {};
          expect(effect).toBeDefined();
          const body = await c.prepare();
          const requestId = randomUUID().toUpperCase();
          const before = await atEffects(c);
          const first = await atPost("caddy", c, body(requestId));
          expect(first.status, JSON.stringify(first.body)).toBe(200);
          const replay = await atPost("rust", c, body(requestId));
          expect(orgOutcome(replay)).toEqual(orgOutcome(first));
          expect(delta(before, await atEffects(c))).toEqual(effect);
          const reused = await atPost("rust", c, c.changed(body(requestId)));
          expect(orgOutcome(reused)).toEqual({ status: 409, body: c.reused });
        });

        it(`같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
          const recorded = atBaseline.get(c);
          expect(recorded).toBeDefined();
          for (let round = 0; round < ROUNDS; round++) {
            const body = await c.prepare();
            const requestId = randomUUID();
            const before = await atEffects(c);
            const [a, b] = await Promise.all([
              atPost("caddy", c, body(requestId)),
              atPost("rust", c, body(requestId)),
            ]);
            expect(recorded?.statuses).toContain(a.status);
            expect(recorded?.statuses).toContain(b.status);
            expect(orgOutcome(a)).toEqual(orgOutcome(b));
            expect(delta(before, await atEffects(c))).toEqual(recorded?.effect);
            if (c.operation.startsWith("payroll.schedule.")) {
              const parsed = payScheduleCommand.parse(body(requestId));
              const { id } = z.strictObject({ id: z.uuid() }).parse(a.body);
              const { rows } = await db.query(
                `select c.payload_hash, c.result, s.label, s.cancelled_by, a.changed_fields
                   from command_results c
                   join pay_schedules s on s.id=$4 and s.org_id=$5 and s.created_by=c.actor_id
                   join audit_events a on a.actor_id=c.actor_id and a.action=c.operation
                    and a.outcome='SUCCESS' and a.subject_ids=jsonb_build_array(s.id::text)
                  where c.actor_id=$1 and c.operation=$2 and c.idempotency_key=$3`,
                [atActor, c.operation, requestId, id, parsed.orgId],
              );
              expect(rows).toEqual([
                {
                  payload_hash: sha256(parsed),
                  result: { id },
                  label:
                    parsed.action === "create"
                      ? parsed.label
                      : "인계 지급 예약",
                  cancelled_by: parsed.action === "cancel" ? atActor : null,
                  changed_fields:
                    parsed.action === "create"
                      ? [
                          "effectiveMonth",
                          "day",
                          "monthOffset",
                          "adjustment",
                          "label",
                        ]
                      : ["cancelledAt"],
                },
              ]);
              if (parsed.action === "cancel") expect(id).toBe(parsed.id);
            }
          }
        }, 120_000);
      },
    );
});

describe("회계 요청 ID 인계", () => {
  const userId = "b39fe2e5-d523-4a11-95e0-d748e089de01";
  const tag = "ho-fin-" + randomUUID().slice(0, 8);
  let client: Client, closer: Client, closerId: string;
  let code = 99719000,
    month = 0;
  const keys: string[] = [];
  function key(upper = false) {
    const id = upper ? randomUUID().toUpperCase() : randomUUID();
    keys.push(id);
    return id;
  }
  const accountIds: string[] = [];
  beforeAll(async () => {
    client = await api.as("finance-manager");
    closer = await api.createUser({
      username: tag,
      role: "FINANCE_MANAGER",
      orgId: ORG_A,
      dataScope: "ALL",
    });
    closerId = (
      await db.query(
        "select id from app_users where issuer='local-password' and subject=$1",
        [tag],
      )
    ).rows[0].id;
    for (const type of ["ASSET", "LIABILITY"]) {
      const saved = await db.query(
        "insert into finance_accounts(code,name,type) values ($1,$2,$3) returning id",
        [String(++code), tag, type],
      );
      accountIds.push(saved.rows[0].id);
    }
    expect(
      (
        await db.query(
          "select month from finance_periods where month between '2090-01' and '2093-12'",
        )
      ).rows,
    ).toEqual([]);
  });
  afterAll(async () => {
    const { rows } = await db.query(
      "delete from command_results where actor_id=any($1) and idempotency_key=any($2) returning operation,result->>'id' as id",
      [[userId, closerId], keys],
    );
    const ids = (prefix: string) =>
      rows.filter((r) => r.operation.startsWith(prefix)).map((r) => r.id);
    await db.query("delete from finance_periods where id=any($1)", [
      ids("finance.period."),
    ]);
    await db.query(
      "delete from finance_ledger_entries where journal_id=any($1)",
      [ids("finance.journal.")],
    );
    await db.query("delete from finance_journals where id=any($1)", [
      ids("finance.journal."),
    ]);
    await db.query("delete from finance_accounts where id=any($1)", [
      [...accountIds, ...ids("finance.account.")],
    ]);
  });

  const paths = {
    "finance.account.save": "accounts",
    "finance.journal.save": "journals",
    "finance.journal.post": "post",
    "finance.period.review": "periods",
    "finance.period.close": "periods/close",
  };
  type Operation = keyof typeof paths;
  const endpoint = (op: Operation) => "/api/finance/" + paths[op];
  async function prepare(op: Operation, requestId: string) {
    if (op === "finance.account.save") {
      const body = financeAccountSave.parse({
        requestId,
        code: String(++code),
        name: " 인계 계정 ",
        type: "ASSET",
        active: true,
      });
      return { body, changed: { ...body, active: false } };
    }
    if (op === "finance.journal.save" || op === "finance.journal.post") {
      const draft = financeJournalSave.parse({
        requestId: op === "finance.journal.save" ? requestId : key(),
        postingDate: "2088-10-02",
        description: " 전표 인계 " + requestId,
        lines: [
          { accountId: accountIds[0], debit: "105", credit: "0" },
          { accountId: accountIds[1], debit: "0", credit: "105" },
        ],
      });
      if (op === "finance.journal.save")
        return { body: draft, changed: { ...draft, description: "새 전표" } };
      const saved = await api
        .via("caddy", client)
        .request("POST", endpoint("finance.journal.save"), draft);
      expect(saved.status).toBe(200);
      const body = financeJournalPost.parse({
        ...z.object({ id: z.uuid(), rowVersion: z.number() }).parse(saved.body),
        requestId,
      });
      return { body, changed: { ...body, rowVersion: 2 } };
    }
    const review = financeReviewPeriod.parse({
      month: new Date(Date.UTC(2090, month++, 1)).toISOString().slice(0, 7),
      requestId: op === "finance.period.review" ? requestId : key(),
    });
    if (op === "finance.period.review")
      return { body: review, changed: { ...review, month: "2099-11" } };
    const result = await api
      .via("caddy", client)
      .request("POST", endpoint("finance.period.review"), review);
    expect(result.status).toBe(200);
    const body = financeClosePeriod.parse({
      ...review,
      requestId,
      rowVersion: savedDraft.parse(result.body).rowVersion,
    });
    return { body, changed: { ...body, rowVersion: 2 } };
  }

  async function run(op: Operation, side: Side, concurrent: boolean) {
    const requestId = key(!concurrent);
    const { body, changed } = await prepare(op, requestId);
    const close = op === "finance.period.close";
    const send = (server: Side, value: unknown) =>
      api
        .via(server, close ? closer : client)
        .request("POST", endpoint(op), value);
    const first = send("caddy", body);
    if (!concurrent) await first;
    const [a, b] = await Promise.all([first, send(side, body)]);
    expect(a.status).toBe(200);
    expect(orgOutcome(a)).toEqual(orgOutcome(b));
    if (!concurrent)
      expect(orgOutcome(await send(side, changed))).toEqual({
        status: 409,
        body: commandReused,
      });
    const result = z
      .object({ id: z.uuid(), rowVersion: z.number() })
      .passthrough()
      .parse(a.body);
    await expectCommand(close ? closerId : userId, op, requestId, body, result);
    if ("month" in body) {
      const { rows } = await db.query(
        "select id,row_version,closed_by from finance_periods where month=$1",
        [body.month],
      );
      expect(rows).toEqual([
        {
          id: result.id,
          row_version: close ? 2 : 1,
          closed_by: close ? closerId : null,
        },
      ]);
    } else if ("code" in body) {
      expect(
        (
          await db.query(
            "select id,row_version from finance_accounts where code=$1",
            [body.code],
          )
        ).rows,
      ).toEqual([{ id: result.id, row_version: 1 }]);
    } else {
      const posted = op === "finance.journal.post";
      const { rows } = await db.query(
        `select j.id,j.row_version,(j.posted_at is not null) as posted,count(l.id)::int as lines from finance_journals j
        left join finance_ledger_entries l on j.id=l.journal_id
        where j.description=$1 group by j.id`,
        ["전표 인계 " + requestId],
      );
      expect(rows).toEqual([
        {
          id: result.id,
          row_version: posted ? 2 : 1,
          posted,
          lines: posted ? 2 : 0,
        },
      ]);
    }
  }
  for (const op of Object.keys(paths) as Operation[]) {
    it(`Caddy 단독 ${op} 재전송, 동시 요청, 다른 본문`, async () => {
      await run(op, "caddy", false);
      await run(op, "caddy", true);
    });
    describe.skipIf(!onRust(endpoint(op)))(`Caddy와 Rust 인계 ${op}`, () => {
      it("Caddy 결과를 Rust에서 재생하고 다른 본문은 거절한다", () =>
        run(op, "rust", false));
      it(`같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
        for (let i = 0; i < ROUNDS; i++) await run(op, "rust", true);
      }, 120_000);
    });
  }
});

describe("결재 요청 ID 인계", () => {
  const courseId = "HO-" + randomUUID().slice(0, 12);
  const keys: string[] = [];
  const key = (upper = false) => {
    const id = upper ? randomUUID().toUpperCase() : randomUUID();
    keys.push(id);
    return id;
  };
  let owner: Client, approver: Client;
  let head: { revision: number; version_id: string };
  let inserted = false;
  beforeAll(async () => {
    owner = await api.as("hr-admin");
    approver = await api.as("org-manager");
    head = (
      await db.query(
        "select revision,version_id from approval_policies where kind='purchase'",
      )
    ).rows[0];
    await db.query(
      "insert into education_courses(id,code,name) values ($1,$1,'신청 인계')",
      [courseId],
    );
    inserted = true;
  });
  afterAll(async () => {
    if (!inserted) return;
    const versions = (
      await db.query(
        "select result->>'id' as id from command_results where actor_id=$1 and operation='policy.publish' and idempotency_key=any($2)",
        [applicantId, keys],
      )
    ).rows.map((r) => r.id);
    await db.query(
      "update approval_policies set revision=$1,version_id=$2 where kind='purchase' and version_id=any($3)",
      [head.revision, head.version_id, versions],
    );
    await db.query(
      "delete from approval_policy_steps where version_id=any($1)",
      [versions],
    );
    await db.query("delete from approval_policy_versions where id=any($1)", [
      versions,
    ]);
    const ids = (
      await db.query(
        "delete from education_submissions where course_id=$1 returning approval_id",
        [courseId],
      )
    ).rows.map((r) => r.approval_id);
    await db.query("delete from approval_steps where request_id=any($1)", [
      ids,
    ]);
    await db.query("delete from approval_requests where id=any($1)", [ids]);
    await db.query("delete from education_drafts where course_id=$1", [
      courseId,
    ]);
    await db.query("delete from education_courses where id=$1", [courseId]);
    await db.query(
      "delete from command_results where actor_id=any($1) and idempotency_key=any($2)",
      [[applicantId, managerId], keys],
    );
    expect(
      (
        await db.query(
          "select id from approval_policy_versions where id=any($1) union all select actor_id from command_results where idempotency_key=any($2)",
          [versions, keys],
        )
      ).rows,
    ).toEqual([]);
  });

  const operations = {
    "policy.publish": "/api/approval-policies",
    "education.draft.save": "/api/requests",
    "education.submit": "/api/requests",
    "approval.decision": "/api/approvals",
    "approval.withdraw": "/api/approvals",
  };
  type Operation = keyof typeof operations;
  async function prepare(operation: Operation, requestId: string, side: Side) {
    const path = operations[operation];
    const next = api.via("caddy", owner);
    if (operation === "policy.publish") {
      const policies = (await next.request("GET", path)).body;
      const current = z
        .object({ policies: z.array(policyEdit) })
        .parse(policies)
        .policies.find((p) => p.kind === "purchase")!;
      const body = policyEdit
        .extend({ requestId: z.uuid() })
        .parse({ ...current, requestId });
      return {
        path,
        body,
        payload: body,
        changed: { ...body, revision: current.revision + 1 },
      };
    }
    const draft = educationRequestSave.parse({
      requestId,
      courseId,
      reason: "인계 신청 " + requestId,
    });
    if (operation === "education.draft.save") {
      return {
        path,
        body: draft,
        payload: draft,
        changed: { ...draft, reason: "다른 신청" },
      };
    }
    const saved = await saveDraft(next, { ...draft, requestId: key() });
    const { reviewToken, rowVersion } = await review(next, saved.id);
    if (side === "rust") {
      const other = await review(api.via("rust", owner), saved.id);
      expect(other.reviewToken === reviewToken).toBe(true);
    }
    const input = submitCommand.parse({ requestId, reviewToken, rowVersion });
    if (operation === "education.submit") {
      return {
        path: path + "/" + saved.id + "/submit",
        body: input,
        payload: { id: saved.id, input },
        changed: { ...input, reviewToken: "0".repeat(64) },
      };
    }
    const { id } = await submit(next, saved.id, { ...input, requestId: key() });
    const action = operation === "approval.decision" ? "decision" : "withdraw";
    const body =
      action === "decision"
        ? decisionCommand.parse({
            requestId,
            rowVersion: 1,
            decision: "APPROVED",
          })
        : withdrawCommand.parse({ requestId, rowVersion: 1 });
    return {
      path: path + "/" + id + "/" + action,
      body,
      payload: { id, input: { ...body, action } },
      changed: { ...body, rowVersion: 2 },
    };
  }

  async function run(op: Operation, side: Side, concurrent: boolean) {
    const requestId = key(!concurrent);
    const c = await prepare(op, requestId, side);
    const decision = op === "approval.decision";
    const post = (server: Side, body: unknown) =>
      api
        .via(server, decision ? approver : owner)
        .request("POST", c.path, body);
    const first = post("caddy", c.body);
    if (!concurrent) await first;
    const [a, b] = await Promise.all([first, post(side, c.body)]);
    expect(a.status).toBe(200);
    expect(orgOutcome(b)).toEqual(orgOutcome(a));
    if (!concurrent) {
      const reused =
        op === "education.draft.save"
          ? { ...commandReused, message: "같은 요청 ID에 다른 내용이 있습니다" }
          : commandReused;
      expect(orgOutcome(await post(side, c.changed))).toEqual({
        status: 409,
        body: reused,
      });
    }
    if (op === "policy.publish") {
      const result = z
        .strictObject({ id: z.uuid(), revision: z.number() })
        .parse(a.body);
      await expectCommand(applicantId, op, requestId, c.payload, result);
      const { rows } = await db.query(
        "select version_id as id,revision from approval_policies where kind='purchase'",
      );
      expect(rows).toEqual([result]);
      expect(result.revision).toBe(
        z.object({ revision: z.number() }).parse(c.body).revision + 1,
      );
    } else if (op === "education.draft.save") {
      const result = savedDraft.parse(a.body);
      await expectCommand(applicantId, op, requestId, c.payload, result);
      const { rows } = await db.query(
        'select id,row_version as "rowVersion" from education_drafts where course_id=$1 and reason=$2',
        [courseId, "인계 신청 " + requestId],
      );
      expect(rows).toEqual([{ id: result.id, rowVersion: 1 }]);
    } else {
      const result = await checkedApproval(a.body);
      await expectCommand(
        decision ? managerId : applicantId,
        op,
        requestId,
        c.payload,
        result,
      );
      const { rows } = await db.query(
        `select r.row_version,r.status,s.acted_by from approval_requests r
        join education_submissions e on e.approval_id=r.id join approval_steps s on s.request_id=r.id and s.ordinal=1
        where e.course_id=$1 and e.reason=$2`,
        [courseId, "인계 신청 " + requestId],
      );
      expect(rows).toEqual([
        {
          row_version: op === "education.submit" ? 1 : 2,
          status: op === "approval.withdraw" ? "WITHDRAWN" : "PENDING",
          acted_by: decision ? managerId : null,
        },
      ]);
    }
  }

  for (const op of Object.keys(operations) as Operation[]) {
    it(`Caddy 단독 ${op} 재전송, 동시 요청, 다른 본문`, async () => {
      await run(op, "caddy", false);
      await run(op, "caddy", true);
    });
    describe.skipIf(!onRust(operations[op]))(`Caddy와 Rust 인계 ${op}`, () => {
      it("Caddy 결과를 Rust에서 재생하고 다른 본문은 거절한다", () =>
        run(op, "rust", false));
      it(`같은 요청을 Caddy와 Rust에 동시에 ${ROUNDS}회`, async () => {
        for (let i = 0; i < ROUNDS; i++) await run(op, "rust", true);
      }, 120_000);
    });
  }
});

describe("설비 보전 요청 ID 인계", () => {
  const path = "/api/maintenance";
  const equipmentId = randomUUID();
  const username = "api-mth-" + randomUUID().slice(0, 12);
  const dueDate = "2028-02-28";
  let actor: string, client: Client;
  let inserted = false;

  beforeAll(async () => {
    client = await api.createUser({
      username,
      role: "PRODUCTION_MANAGER",
      orgId: ORG_A,
      dataScope: "ORG",
    });
    actor = (
      await db.query(
        "select id from app_users where issuer='local-password' and subject=$1",
        [username],
      )
    ).rows[0].id;
    await db.query(
      "insert into maintenance_equipment(id,org_id,code,name,location) values($1,$2,$3,'인계 설비','인계 작업장')",
      [equipmentId, ORG_A, "EQ-" + equipmentId],
    );
    inserted = true;
  });

  // 계정은 이 파일의 공통 afterAll에서 api.cleanup()으로 정리한다.
  afterAll(async () => {
    if (!inserted) return;
    await db.query(
      "delete from maintenance_logs where ticket_id in (select id from maintenance_tickets where equipment_id=$1)",
      [equipmentId],
    );
    await db.query(
      "delete from maintenance_tickets where equipment_id=$1 and org_id=$2",
      [equipmentId, ORG_A],
    );
    await db.query(
      "delete from maintenance_plans where equipment_id=$1 and org_id=$2",
      [equipmentId, ORG_A],
    );
    await db.query(
      `delete from maintenance_equipment where org_id=$1 and (id=$2 or id in (
       select (result->>'id')::uuid from command_results where actor_id=$3 and operation='maintenance.equipment'))`,
      [ORG_A, equipmentId, actor],
    );
    await db.query(
      "delete from command_results where actor_id=$1 and operation like 'maintenance.%'",
      [actor],
    );
  });

  async function prepare(action: MaintenanceAction, requestId: string) {
    const base = { orgId: ORG_A, requestId, action };
    const code = "MT-" + requestId;
    const title = " 예방 보전 ";
    if (action === "equipment")
      return { ...base, code, name: " 인계 설비 ", location: " 인계 작업장 " };
    if (action === "plan")
      return { ...base, code, title, equipmentId, dueDate, intervalDays: 1 };
    if (action === "request")
      return {
        ...base,
        code,
        title,
        equipmentId,
        requester: " 인계 고객 ",
        source: "CUSTOMER",
        description: " 진동 확인 ",
      };
    let planId: string | null = null;
    if (action === "schedule" || action === "close") {
      const { rows } = await db.query(
        `insert into maintenance_plans(org_id,code,equipment_id,title,due_date,interval_days)
        values($1,$2,$3,'인계 계획',$4,1) returning id`,
        [ORG_A, code, equipmentId, dueDate],
      );
      planId = rows[0].id;
      if (action === "schedule") return { ...base, planId, dueDate };
    }
    const state = {
      assign: "OPEN",
      start: "ASSIGNED",
      log: "IN_PROGRESS",
      close: "IN_PROGRESS",
    }[action];
    const {
      rows: [{ id: ticketId }],
    } = await db.query(
      `insert into maintenance_tickets(org_id,code,equipment_id,source,title,description,requester,status,assignee_id,plan_id,due_date)
       values($1,$2,$3,$4,'인계 작업','','',$5,$6,$7,$8) returning id`,
      [
        ORG_A,
        code,
        equipmentId,
        planId ? "PREVENTIVE" : "INTERNAL",
        state,
        action === "assign" ? null : WORKER,
        planId,
        planId ? dueDate : null,
      ],
    );
    const ticket = { ...base, ticketId, rowVersion: 1 };
    if (action === "assign") return { ...ticket, assigneeId: WORKER };
    if (action === "start") return ticket;
    if (action === "log") return { ...ticket, note: " 실적 ", minutes: 17 };
    await db.query(
      "insert into maintenance_logs(ticket_id,actor_id,event,note,minutes) values($1,$2,'log','점검',17)",
      [ticketId, actor],
    );
    return { ...ticket, note: " 종료 " };
  }

  async function run(
    action: MaintenanceAction,
    side: Side,
    concurrent: boolean,
  ) {
    const requestId = concurrent
      ? randomUUID()
      : "A" + randomUUID().slice(1).toUpperCase();
    const body = await prepare(action, requestId);
    const input = maintenanceCommand.parse(body);
    const send = (server: Side, data: unknown) =>
      api.via(server, client).request("POST", path, data);
    const first = send("caddy", body);
    if (!concurrent) await first;
    const [a, b] = await Promise.all([
      first,
      send(side, concurrent ? body : input),
    ]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(outcome(b)).toEqual(outcome(a));
    if (!concurrent) {
      const changed =
        "ticketId" in input
          ? { ...input, rowVersion: 2 }
          : input.action === "schedule"
            ? { ...input, dueDate: "2028-03-01" }
            : { ...input, code: "CHANGED" };
      expect(outcome(await send(side, changed))).toEqual({
        status: 409,
        body: commandReused,
      });
    }
    const result = created.parse(a.body);
    const audit = await expectCommand(
      actor,
      "maintenance." + action,
      requestId,
      input,
      result,
    );
    expect(audit.changed_fields).toEqual([action]);
    const code = "MT-" + requestId;
    if (input.action === "equipment") {
      expect(
        (
          await db.query(
            "select id,name,location from maintenance_equipment where org_id=$1 and code=$2",
            [ORG_A, code],
          )
        ).rows,
      ).toEqual([
        { id: result.id, name: input.name, location: input.location },
      ]);
      return;
    }
    if (input.action === "plan") {
      expect(
        (
          await db.query(
            "select id,title,due_date::text from maintenance_plans where equipment_id=$1 and code=$2",
            [equipmentId, code],
          )
        ).rows,
      ).toEqual([{ id: result.id, title: input.title, due_date: dueDate }]);
      return;
    }
    const ticketCode =
      action === "schedule" ? "PM-" + code + "-" + dueDate : code;
    const status = {
      schedule: "OPEN",
      request: "OPEN",
      assign: "ASSIGNED",
      start: "IN_PROGRESS",
      log: "IN_PROGRESS",
      close: "CLOSED",
    }[input.action];
    const { rows } = await db.query(
      `select t.id,t.status,t.row_version,t.assignee_id,p.due_date::text as next_date
       from maintenance_tickets t left join maintenance_plans p on t.plan_id=p.id
       where t.equipment_id=$1 and t.code=$2`,
      [equipmentId, ticketCode],
    );
    expect(rows).toEqual([
      {
        id: result.id,
        status,
        row_version: "ticketId" in input ? 2 : 1,
        assignee_id: status === "OPEN" ? null : WORKER,
        next_date:
          action === "close"
            ? "2028-02-29"
            : action === "schedule"
              ? dueDate
              : null,
      },
    ]);
    if ("ticketId" in input) expect(result.id).toBe(input.ticketId);
    const events = await db.query(
      "select actor_id,minutes,note from maintenance_logs where ticket_id=$1 and event=$2",
      [result.id, action],
    );
    expect(events.rows).toEqual([
      {
        actor_id: actor,
        minutes: input.action === "log" ? input.minutes : 0,
        note:
          "note" in input
            ? input.note
            : input.action === "assign"
              ? expect.any(String)
              : "",
      },
    ]);
  }

  for (const action of [
    "equipment",
    "plan",
    "schedule",
    "request",
    "assign",
    "start",
    "log",
    "close",
  ] as const) {
    it(`Caddy 단독 maintenance.${action} 대문자 재전송, 다른 본문과 동시 요청 ${ROUNDS}회`, async () => {
      await run(action, "caddy", false);
      for (let i = 0; i < ROUNDS; i++) await run(action, "caddy", true);
    }, 120_000);
    describe.skipIf(!onRust(path))(
      `Caddy와 Rust 인계 maintenance.${action}`,
      () => {
        it("대문자 요청 ID를 재생하고 변경한 요청은 거절한다", () =>
          run(action, "rust", false));
        it(`같은 요청을 동시에 ${ROUNDS}회 전송한다`, async () => {
          for (let i = 0; i < ROUNDS; i++) await run(action, "rust", true);
        }, 120_000);
      },
    );
  }
});

describe("회계 정산 요청 ID 인계", () => {
  const ops = {
    "finance.bank.register": [
      "bank",
      financeBankSave,
      ["accountId", "transactionDate", "reference", "direction", "amount"],
    ],
    "finance.bank.match": [
      "bank/match",
      financeBankMatch,
      ["ledgerId", "matchedBy", "matchedAt"],
    ],
    "finance.purchase.invoice": [
      "purchase-invoices",
      financePurchaseInvoice,
      ["invoice", "ledger"],
    ],
    "finance.settle": [
      "settlements",
      financeSettle,
      ["settlement", "paid", "ledger"],
    ],
    "finance.credit.issue": [
      "credits",
      financeIssueCredit,
      ["returnLineId", "invoiceId", "quantity", "ledger"],
    ],
    "finance.credit.allocate": [
      "credits/allocate",
      financeAllocateCredit,
      ["creditId", "invoiceId", "credited"],
    ],
    "finance.credit.refund": [
      "credits/refund",
      financeRefundCredit,
      ["creditId", "refunded", "ledger"],
    ],
  } as const;
  type Operation = keyof typeof ops;
  const org = randomUUID(),
    person = randomUUID(),
    bank = randomUUID();
  const journals: string[] = [];
  const day = "2068-10-09";
  let client: Client, actor: string, flow: FinanceFlow;
  let source: string,
    billed: string,
    credit: string,
    expense: string,
    income: string;
  let owned = false;
  const issue = (quantity: string) => ({
    returnLineId: billed,
    quantity,
    postingDate: day,
    description: " 반품 환입 ",
  });
  beforeAll(async () => {
    const code = "AH72-" + randomUUID().slice(0, 10);
    const username = "api-" + code.toLowerCase();
    const order = 72000002;
    await assertFlowKeys(day.slice(0, 7), ["99720301"], order, 72000002);
    client = await api.createUser({
      username,
      role: "PLATFORM_ADMIN",
      orgId: ORG_A,
      dataScope: "ALL",
    });
    actor = (
      await db.query(
        "select id from app_users where issuer='local-password' and subject=$1",
        [username],
      )
    ).rows[0].id;
    flow = new FinanceFlow(org, actor, journals);
    await db.query(
      "insert into organizations(id,code,name) values($1,$2,'회계 인계 조직')",
      [org, code],
    );
    owned = true;
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date) values($1,$2,$3,'회계 인계 사원','2000-01-01')",
      [person, org, code],
    );
    await db.query(
      "insert into finance_accounts(id,code,name,type,is_bank) values($1,'99720301','인계 은행','ASSET',true)",
      [bank],
    );
    expense = await flowAccount("5100");
    income = await flowAccount("4100");
    await flow.stock();
    await flow.purchase(person, order, 2 * (ROUNDS + 1));
    const next = api.via("caddy", client);
    const invoice = await flow.invoice(
      next,
      await flow.customer("H"),
      "20000",
      "HANDOFF-INV",
    );
    source = invoice.id;
    billed = (await flow.returned(invoice, 200, 100, 72000002)).billed;
    const initial = await next.request("POST", "/api/finance/credits", {
      ...issue("50"),
      requestId: randomUUID(),
    });
    expect(initial.status, JSON.stringify(initial.body)).toBe(200);
    credit = flowIssued.parse(initial.body).id;
    journals.push(credit);
  });
  afterAll(async () => {
    if (!owned) return;
    await db.query(
      "delete from finance_bank_transactions where account_id=$1",
      [bank],
    );
    await flow.clear();
    await db.query(
      "delete from finance_ledger_entries where journal_id=any($1)",
      [journals],
    );
    await db.query("delete from finance_journals where id=any($1)", [journals]);
    await db.query(
      "delete from finance_accounts where id=$1 and code='99720301'",
      [bank],
    );
    await db.query("delete from command_results where actor_id=$1", [actor]);
    await db.query("delete from employees where id=$1 and org_id=$2", [
      person,
      org,
    ]);
    await db.query("delete from organizations where id=$1", [org]);
  });

  async function prepare(op: Operation, requestId: string) {
    const {
      rows: [balances],
    } = await db.query<{
      invoice_version: number;
      credit_version: number;
      paid: string;
      credited: string;
      allocated: string;
      refunded: string;
    }>(
      `select i.row_version as invoice_version,c.row_version as credit_version,i.paid::text,i.credited::text,c.allocated::text,c.refunded::text
     from finance_open_items i join finance_customer_credits c on c.invoice_id=i.id where i.id=$1 and c.id=$2`,
      [source, credit],
    );
    const header = { requestId, postingDate: day };
    const adjustment = {
      ...header,
      id: credit,
      rowVersion: balances.credit_version,
      amount: "1",
    };
    const reference = "HO-" + requestId;
    switch (op) {
      case "finance.bank.register":
        return {
          body: {
            requestId,
            accountId: bank,
            reference: " " + reference + " ",
            transactionDate: day,
            direction: "DEPOSIT",
            amount: "15",
          },
          change: { amount: "16" },
          balances,
        };
      case "finance.bank.match": {
        const ledgerId = await flow.posted(day, bank, income, "15");
        const {
          rows: [{ id }],
        } = await db.query(
          "insert into finance_bank_transactions(account_id,transaction_date,reference,direction,amount) values($1,$2,$3,'DEPOSIT',15) returning id",
          [bank, day, reference],
        );
        return {
          body: { requestId, id, ledgerId, rowVersion: 1 },
          change: { rowVersion: 2 },
          balances,
        };
      }
      case "finance.purchase.invoice":
        return {
          body: {
            ...header,
            receiptId: await flow.receipt(day + "T00:00:00Z", 1),
            accountId: expense,
            reference: " " + reference + " ",
            unitPrice: "10",
          },
          change: { unitPrice: "20" },
          balances,
        };
      case "finance.settle":
        return {
          body: {
            ...header,
            id: source,
            rowVersion: balances.invoice_version,
            description: " 수납 확인 ",
            amount: "1",
          },
          change: { amount: "2" },
          balances,
        };
      case "finance.credit.issue":
        return {
          body: { ...issue("1"), requestId },
          change: { quantity: "2" },
          balances,
        };
      case "finance.credit.allocate":
        return {
          body: {
            ...adjustment,
            invoiceId: source,
            invoiceRowVersion: balances.invoice_version,
          },
          change: { amount: "2" },
          balances,
        };
      case "finance.credit.refund":
        return {
          body: {
            ...adjustment,
            bankAccountId: bank,
            description: " 환불 확인 ",
          },
          change: { amount: "2" },
          balances,
        };
    }
  }

  async function issuedTotals() {
    const { rows } = await db.query<{ count: number; quantity: number }>(
      `select count(*)::int as count,coalesce(sum(quantity),0)::int as quantity
       from finance_customer_credits where invoice_id=$1 and return_line_id=$2`,
      [source, billed],
    );
    return rows[0];
  }

  async function run(op: Operation, side: Side, concurrent: boolean) {
    const [suffix, schema, fields] = ops[op];
    const key = concurrent
      ? randomUUID()
      : "A" + randomUUID().slice(1).toUpperCase();
    const { body, change, balances } = await prepare(op, key);
    const payload = schema.parse(body);
    const before =
      op === "finance.credit.issue" ? await issuedTotals() : undefined;
    const send = (server: Side, data: unknown) =>
      api.via(server, client).request("POST", "/api/finance/" + suffix, data);
    const first = send("caddy", body);
    if (!concurrent) await first;
    const [a, b] = await Promise.all([
      first,
      send(side, concurrent ? body : payload),
    ]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(b)).toEqual(orgOutcome(a));
    if (!concurrent)
      expect(orgOutcome(await send(side, { ...body, ...change }))).toEqual({
        status: 409,
        body: commandReused,
      });
    const result = z.looseObject({ id: z.uuid() }).parse(a.body);
    const audit = await expectCommand(actor, op, key, payload, result);
    expect(audit.changed_fields).toEqual(fields);
    if (op === "finance.bank.register" || op === "finance.bank.match") {
      const { rows } = await db.query(
        "select id,row_version,ledger_id,matched_by from finance_bank_transactions where account_id=$1 and reference=$2",
        [bank, "HO-" + key],
      );
      expect(rows).toEqual([
        {
          id: result.id,
          row_version: op === "finance.bank.match" ? 2 : 1,
          ledger_id: "ledgerId" in payload ? payload.ledgerId : null,
          matched_by: op === "finance.bank.match" ? actor : null,
        },
      ]);
      return;
    }
    if (op !== "finance.credit.allocate") {
      flowJournal.parse({ id: result.id, number: result.number });
      const { rows } = await db.query(
        "select count(*)::int as lines,sum(debit)::text as debit,sum(credit)::text as credit from finance_ledger_entries where journal_id=$1",
        [result.id],
      );
      const total =
        op === "finance.credit.issue"
          ? "100"
          : op === "finance.purchase.invoice"
            ? "10"
            : "1";
      expect(rows).toEqual([{ lines: 2, debit: total, credit: total }]);
    }
    if (op === "finance.purchase.invoice" && "receiptId" in payload) {
      const { rows } = await db.query(
        "select id,amount::text from finance_open_items where receipt_id=$1 and side='AP'",
        [payload.receiptId],
      );
      expect(rows).toEqual([{ id: result.id, amount: "10" }]);
    } else if (op === "finance.credit.issue") {
      expect(delta(before!, await issuedTotals())).toEqual({
        count: 1,
        quantity: 1,
      });
      const { rows } = await db.query(
        "select quantity::text,amount::text from finance_customer_credits where id=$1 and invoice_id=$2 and return_line_id=$3",
        [result.id, source, billed],
      );
      expect(rows).toEqual([{ quantity: "1", amount: "100" }]);
    } else if (op === "finance.settle") {
      const { rows } = await db.query(
        "select i.paid::text,i.row_version from finance_open_items i join finance_settlements s on s.item_id=i.id where i.id=$1 and s.id=$2",
        [source, result.id],
      );
      expect(rows).toEqual([
        {
          paid: String(BigInt(balances.paid) + 1n),
          row_version: balances.invoice_version + 1,
        },
      ]);
    } else {
      const allocated = op === "finance.credit.allocate";
      const { rows } = await db.query(
        `select c.row_version,c.allocated::text,c.refunded::text,i.row_version as invoice_version,i.credited::text
        from finance_customer_credits c join finance_credit_applications a on a.credit_id=c.id
        join finance_open_items i on i.id=c.invoice_id
        where c.id=$1 and (case when $2::boolean then a.id else a.refund_journal_id end)=$3`,
        [credit, allocated, result.id],
      );
      expect(rows).toEqual([
        {
          row_version: balances.credit_version + 1,
          allocated: String(BigInt(balances.allocated) + (allocated ? 1n : 0n)),
          refunded: String(BigInt(balances.refunded) + (allocated ? 0n : 1n)),
          invoice_version: balances.invoice_version + (allocated ? 1 : 0),
          credited: String(BigInt(balances.credited) + (allocated ? 1n : 0n)),
        },
      ]);
    }
  }
  for (const op of Object.keys(ops) as Operation[]) {
    it(`Caddy 단독 ${op} 대문자 재전송과 다른 본문, 동시 요청 ${ROUNDS}회`, async () => {
      await run(op, "caddy", false);
      for (let i = 0; i < ROUNDS; i++) await run(op, "caddy", true);
    }, 120_000);
    describe.skipIf(!onRust("/api/finance/" + ops[op][0]))(
      `Caddy와 Rust 인계 ${op}`,
      () => {
        it("대문자 키로 재생하고 같은 키의 다른 본문은 거부한다", () =>
          run(op, "rust", false));
        it(`동일 요청을 동시에 ${ROUNDS}회 보낸다`, async () => {
          for (let i = 0; i < ROUNDS; i++) await run(op, "rust", true);
        }, 120_000);
      },
    );
  }
});

describe("고정자산 요청 ID 인계", () => {
  const path = "/api/assets";
  const tag = "HO73-" + randomUUID().slice(0, 8);
  let serial = 0;
  const code = () => tag + "-" + ++serial;
  type Action = "class" | "acquire" | "depreciate" | "dispose";
  let client: Client, actor: string, classId: string;
  let assetAccount: string,
    accumulatedAccount: string,
    expenseAccount: string,
    cashAccount: string,
    gainLossAccount: string;

  async function post(side: Side, body: unknown) {
    return api.via(side, client).request("POST", path, body);
  }
  const category = () => ({
    type: "class",
    requestId: randomUUID(),
    code: code(),
    name: "  인계 분류  ",
    months: 3,
    assetAccount,
    accumulatedAccount,
    expenseAccount,
  });
  const acquire = () => ({
    type: "acquire",
    requestId: randomUUID(),
    code: code(),
    name: "  인계 장비  ",
    classId,
    cost: "10001",
    residual: "1",
    cashAccount,
    acquired: "2005-01-01",
    available: "2005-01-15",
  });
  async function seed(body: unknown) {
    const result = await post("caddy", body);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return z.strictObject({ id: z.uuid() }).parse(result.body).id;
  }

  beforeAll(async () => {
    const username = "api-asset-" + randomUUID().slice(0, 12);
    const occupied = await db.query(
      `select code from asset_classes where code like $1
       union all select code from fixed_assets where code like $1
       union all select month from finance_periods where month in ('2005-01','2005-02')
       union all select subject from app_users where issuer='local-password' and subject=$2
       union all select username from "user" where username=$2 or email=$3`,
      [tag + "-%", username, username + "@password.example.invalid"],
    );
    expect(occupied.rows).toEqual([]);
    client = await api.createUser({
      username,
      role: "FINANCE_MANAGER",
      dataScope: "ALL",
      orgId: ORG_A,
    });
    actor = (
      await db.query(
        "select id from app_users where issuer='local-password' and subject=$1",
        [username],
      )
    ).rows[0].id;
    [
      assetAccount,
      accumulatedAccount,
      expenseAccount,
      cashAccount,
      gainLossAccount,
    ] = await Promise.all(
      ["1500", "1510", "5200", "1010", "4100"].map(assetAccountId),
    );
    classId = await seed(category());
  });
  // 사용자 정리는 command-handoff.test.ts의 공통 afterAll에서 수행한다.
  afterAll(async () => {
    if (actor) await cleanupAssetRows([actor]);
  });

  async function prepare(type: Action) {
    if (type === "class") return category();
    if (type === "acquire") return acquire();
    const assetId = await seed(acquire());
    const charge = {
      type: "depreciate",
      assetId,
      expectedPeriod: 1,
      requestId: randomUUID(),
    };
    if (type === "depreciate") return charge;
    await seed(charge);
    return {
      type,
      assetId,
      requestId: randomUUID(),
      expectedPosted: 1,
      kind: "SALE",
      proceeds: "8000",
      reference: "  인계 매각  ",
      date: "2005-02-10",
      bankAccount: cashAccount,
      gainLossAccount,
      vatAccount: null,
    };
  }

  async function effects(type: Action) {
    const { rows } = await db.query(
      `with assets as (select * from fixed_assets where code like $1),
        charges as (select * from asset_charges where asset_id in (select id from assets)),
        disposals as (select * from asset_disposals where asset_id in (select id from assets)),
        journals as (
          select acquisition_journal_id as id from assets
          union all select journal_id from charges
          union all select journal_id from disposals)
       select
        (select count(*) from asset_classes where code like $1)::int as classes,
        (select count(*) from assets)::int as assets,
        (select count(*) from charges)::int as charges,
        (select coalesce(sum(posted),0) from assets)::int as posted,
        (select count(*) from disposals)::int as disposals,
        (select count(*) from finance_journals where posted_at is not null and id in (select id from journals))::int as journals,
        (select count(*) from finance_ledger_entries where journal_id in (select id from journals))::int as entries,
        (select count(*) from command_results where actor_id=$2 and operation=$3)::int as commands,
        (select count(*) from audit_events where actor_id=$2 and action=$3 and outcome='SUCCESS')::int as audits,
        (select count(*) from audit_events where actor_id=$2 and action='finance.source.post' and outcome='SUCCESS')::int as sources`,
      [tag + "-%", actor, "assets." + type],
    );
    return rows[0] as Record<string, number>;
  }
  async function pair(type: Action, side: Side, sequential = false) {
    const value = await prepare(type);
    const body = { ...value, requestId: randomUUID().toUpperCase() };
    const before = await effects(type);
    const [a, b] = sequential
      ? [await post("caddy", body), await post(side, body)]
      : await Promise.all([post("caddy", body), post(side, body)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(a)).toEqual(orgOutcome(b));
    const schema = z.strictObject({ id: z.uuid() });
    const result = (
      type === "dispose" ? schema.extend({ journalId: z.uuid() }) : schema
    ).parse(a.body);
    const parsed = assetCommand.parse(body);
    if (parsed.type === "dispose") expect(result.id).toBe(parsed.assetId);
    const replay = await post(side, body);
    expect(orgOutcome(replay)).toEqual(orgOutcome(a));
    const changes = {
      class: { months: 4 },
      acquire: { residual: "2" },
      depreciate: { expectedPeriod: 2 },
      dispose: { vatAmount: "0" },
    };
    const changed = await post(side, { ...body, ...changes[type] });
    expect(orgOutcome(changed)).toEqual({ status: 409, body: commandReused });
    await checkAssetCommand(actor, body, result);
    return delta(before, await effects(type));
  }

  for (const type of ["class", "acquire", "depreciate", "dispose"] as const) {
    let baseline: Record<string, number>;
    it(`Caddy 단독 assets.${type} 해시, 감사와 전기 효과`, async () => {
      baseline = await pair(type, "caddy");
      expect(baseline).toEqual({
        classes: Number(type === "class"),
        assets: Number(type === "acquire"),
        charges: Number(type === "depreciate"),
        posted: Number(type === "depreciate"),
        disposals: Number(type === "dispose"),
        journals: Number(type !== "class"),
        entries: type === "class" ? 0 : type === "dispose" ? 4 : 2,
        commands: 1,
        audits: 1,
        sources: Number(type === "acquire" || type === "depreciate"),
      });
    });
    it.skipIf(!onRust(path))(
      `Caddy에서 확정한 assets.${type} 요청을 Rust로 재전송한다`,
      async () => {
        expect(await pair(type, "rust", true)).toEqual(baseline);
      },
    );
    it.skipIf(!onRust(path))(
      `Caddy와 Rust 인계 assets.${type} 동시 요청 ${ROUNDS}회`,
      async () => {
        expect(baseline).toBeDefined();
        for (let round = 0; round < ROUNDS; round++) {
          expect(await pair(type, "rust")).toEqual(baseline);
        }
      },
      120_000,
    );
  }
});

describe("manufacturing.valuation.open 요청 ID 인계", () => {
  const op = "manufacturing.valuation.open";
  let client: Client, actor: string;
  let sequence = 0;
  beforeAll(async () => {
    const username = "api-ivh-" + randomUUID().slice(0, 10);
    client = await api.createUser({
      username,
      role: "FINANCE_MANAGER",
      orgId: ORG_A,
      dataScope: "ALL",
    });
    actor = (
      await db.query(
        "select id from app_users where issuer='local-password' and subject=$1",
        [username],
      )
    ).rows[0].id;
  });
  afterAll(async () => {
    if (actor)
      await db.query(
        "delete from command_results where actor_id=$1 and operation=$2",
        [actor, op],
      );
  });

  async function run(side: Side, concurrent: boolean) {
    const requestId = concurrent
      ? randomUUID()
      : "A" + randomUUID().slice(1).toUpperCase();
    const orgId = randomUUID(),
      itemId = randomUUID(),
      first = randomUUID(),
      second = randomUUID();
    const prefix = "99749" + String(++sequence).padStart(3, "0");
    await db.query(
      "insert into organizations(id,code,name) values($1,$2,'재고 인계 조직')",
      [orgId, "IVH" + prefix],
    );
    const accounts: string[] = [];
    try {
      const mapping = await valuationAccounts(prefix);
      accounts.push(...Object.values(mapping));
      await db.query(
        "insert into manufacturing_items(id,org_id,code,name,unit) values($1,$2,'I','검사 소재','개')",
        [itemId, orgId],
      );
      await db.query(
        "insert into manufacturing_warehouses(id,org_id,code,name) values($1,$3,'A','시작'),($2,$3,'B','종료')",
        [first, second, orgId],
      );
      await db.query(
        `with e as (insert into stock_entries(org_id,kind) values($1,'RECEIPT') returning id)
       insert into stock_movements(entry_id,item_id,warehouse_id,quantity)
       select e.id,$2,warehouse_id,quantity from e cross join (values ($3::uuid,2),($4::uuid,3)) t(warehouse_id,quantity)`,
        [orgId, itemId, first, second],
      );
      const body = {
        action: "open",
        orgId,
        requestId,
        ...mapping,
        reference: "  인계 무상 재고  ",
        balances: [
          { itemId, warehouseId: first, quantity: " 2.000000 ", amount: " 0 " },
          { itemId, warehouseId: second, quantity: "3", amount: "0" },
        ],
      };
      const parsed = inventoryValuationCommand.parse(body);
      const send = (server: Side, payload: unknown) =>
        api.via(server, client).request("POST", valuationPath, payload);
      const initial = send("caddy", body);
      if (!concurrent) await initial;
      const [a, b] = await Promise.all([
        initial,
        send(side, concurrent ? body : parsed),
      ]);
      expect(outcome(a)).toEqual({ status: 200, body: { id: orgId } });
      expect(outcome(b)).toEqual(outcome(a));
      if (!concurrent) {
        expect(
          outcome(
            await send(side, {
              ...body,
              balances: [...body.balances].reverse(),
            }),
          ),
        ).toEqual({ status: 409, body: commandReused });
      }
      const audit = await expectCommand(actor, op, requestId, parsed, {
        id: orgId,
      });
      expect(audit.changed_fields).toEqual(valuationFields);
      const { rows } = await db.query(
        `select s.opened_by,s.reference,s.opening_journal_id,s.inventory_account_id,
       (select count(*)::int from inventory_valuation_openings where org_id=$1) as openings,
       (select count(*)::int from inventory_valuation_balances where org_id=$1) as balances
       from inventory_valuation_settings s where org_id=$1`,
        [orgId],
      );
      expect(rows).toEqual([
        {
          opened_by: actor,
          reference: parsed.reference,
          opening_journal_id: null,
          inventory_account_id: mapping.inventoryAccountId,
          openings: 2,
          balances: 2,
        },
      ]);
      expect(
        (
          await db.query(
            `select o.warehouse_id,o.quantity::text,o.amount::text from inventory_valuation_openings o
         join inventory_valuation_balances b using(org_id,item_id,warehouse_id,quantity,amount)
         where o.org_id=$1 and o.item_id=$2 order by o.quantity`,
            [orgId, itemId],
          )
        ).rows,
      ).toEqual([
        { warehouse_id: first, quantity: "2.000000", amount: "0" },
        { warehouse_id: second, quantity: "3.000000", amount: "0" },
      ]);
    } finally {
      await clearValuation(orgId);
      await db.query(
        "delete from stock_movements where entry_id in(select id from stock_entries where org_id=$1)",
        [orgId],
      );
      await db.query("delete from stock_entries where org_id=$1", [orgId]);
      await db.query("delete from manufacturing_items where org_id=$1", [
        orgId,
      ]);
      await db.query("delete from manufacturing_warehouses where org_id=$1", [
        orgId,
      ]);
      await db.query("delete from finance_accounts where id=any($1)", [
        accounts,
      ]);
      await db.query("delete from organizations where id=$1", [orgId]);
    }
  }
  it("Caddy 단독 대문자 재전송, 잔액 순서 변경과 동시 요청", async () => {
    await run("caddy", false);
    for (let i = 0; i < ROUNDS; i++) await run("caddy", true);
  }, 120_000);
  describe.skipIf(!onRust(valuationPath))("Caddy와 Rust 인계", () => {
    it("대문자 요청 키를 재생하고 잔액 순서가 바뀌면 409를 반환한다", () =>
      run("rust", false));
    it(`동일 요청을 동시에 ${ROUNDS}회 전송한다`, async () => {
      for (let i = 0; i < ROUNDS; i++) await run("rust", true);
    }, 120_000);
  });
});

describe("급여 계산과 확정 요청 ID 인계", () => {
  const path = "/api/payroll";
  const f = payrollRunFixture("HOPAY77", 2);
  const [first, second] = f.people;
  type Action = PayrollCommand["action"];
  const payDate = "2026-03-01";
  const inputs = {
    taxableMonthly: "3500000",
    familyCount: 4,
    eligibleChildren: 2,
    rate: 100,
    regularResidentMain: true,
  };
  let actor: string, client: Client, quote: WithholdingQuote;
  let seq = 0;
  async function send(side: Side, body: unknown) {
    return api.via(side, client).request("POST", path, body);
  }
  beforeAll(async () => {
    // 공통 afterAll이 시험 계정을 지운다. 계정은 급여 시험 조직을 참조하지 않는다.
    const admin = await handoffPayrollUser(
      "api-ho-pay77",
      "HR_ADMIN",
      "ALL",
      ORG_A,
    );
    actor = admin.actorId;
    client = admin.client;
    for (const person of f.people)
      await f.add(person, "급여 인계 검사", f.orgId, "3500000", "2000-01-01");
    await seedHandoffSalaries(f.created);
    const preview = await api
      .via("caddy", client)
      .request("POST", "/api/payroll/withholding", { payDate, inputs });
    expect(preview.status).toBe(200);
    quote = preview.body as WithholdingQuote;
    expect(quote).toMatchObject({
      incomeTax: "3510",
      rate: 100,
      effectiveFrom: payDate,
      sourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    for (const code of ["HAND_TAX", "HAND_LOCAL"]) {
      const result = await send("caddy", {
        action: "saveItem",
        requestId: randomUUID(),
        employeeNo: first.employeeNo,
        code,
        name: code,
        kind: "statutoryDeduction",
        enabled: true,
        rowVersion: null,
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    }
  });
  afterAll(async () => {
    if (actor)
      await db.query("delete from command_results where actor_id=$1", [actor]);
  });

  async function prepare(action: Action, requestId: string) {
    const n = seq++;
    const month = new Date(Date.UTC(2001, n, 1)).toISOString().slice(0, 7);
    const employeeNo = first.employeeNo;
    if (action === "saveItem")
      return {
        action,
        requestId,
        employeeNo,
        code: " HAND_" + n + " ",
        name: " 인계 식대 ",
        enabled: true,
        kind: "earning",
        rowVersion: null,
        accountCode: null,
        nonTaxable: "MEAL",
      };
    if (action === "saveInsuranceNotice")
      return {
        action,
        requestId,
        employeeNo,
        month,
        kind: "health",
        confirmed: true,
        rowVersion: null,
        reference: " 보험 인계 ",
        ordinaryAmount: "30000",
        basisAmount: null,
        adjustments: [
          { sourceMonth: "2000-01", amount: "-1000", reference: " 조정 A " },
          { sourceMonth: "2000-02", amount: "500", reference: " 조정 B " },
        ],
      };
    await f.close(first.id, month, actor);
    if (action === "calculate")
      return {
        action,
        requestId,
        employeeNo,
        month,
        payDate,
        statutoryVerification: "",
        rowVersion: null,
        amounts: [],
        withholding: {
          inputs,
          itemCode: "HAND_TAX",
          localTaxItemCode: "HAND_LOCAL",
          expectedTax: quote.incomeTax,
          sourceSha256: quote.sourceSha256,
          overrideReason: " 인계 세액 근거 ",
        },
      };
    const people = action === "finalizeBatch" ? [first, second] : [first];
    if (action === "finalizeBatch") await f.close(second.id, month, actor);
    for (const person of people) {
      const initial = await send("caddy", {
        employeeNo: person.employeeNo,
        month,
        requestId: randomUUID(),
        action: "calculate",
        payDate: month + "-25",
        statutoryVerification: "공제 검토",
        rowVersion: null,
        amounts: [],
      });
      expect(initial.status, JSON.stringify(initial.body)).toBe(200);
    }
    if (action === "finalize")
      return {
        action,
        requestId,
        employeeNo,
        month,
        rowVersion: 1,
        reviewed: true,
      };
    return {
      action,
      requestId,
      orgId: f.orgId,
      month,
      rows: [second, first].map((person) => ({
        employeeNo: person.employeeNo,
        rowVersion: 1,
        reviewed: true,
      })),
    };
  }

  function changed(input: PayrollCommand) {
    switch (input.action) {
      case "saveItem":
        return { ...input, accountCode: undefined };
      case "saveInsuranceNotice":
        return { ...input, adjustments: [...input.adjustments].reverse() };
      case "calculate":
        return { ...input, statutoryVerification: "다른 근거" };
      case "finalize":
        return { ...input, rowVersion: 2 };
      case "finalizeBatch":
        return { ...input, rows: [...input.rows].reverse() };
    }
  }

  async function effects(action: Action) {
    const { rows } = await db.query(
      `with runs as (select * from payroll_runs where org_id=$1)
      select
      (select count(*) from payroll_items where org_id=$1)::int as items,
      (select count(*) from payroll_insurance_notices where org_id=$1 and confirmed_by=$2)::int as notices,
      (select count(*) from runs)::int as runs,
      (select coalesce(sum(row_version),0) from runs)::int as versions,
      (select count(*) from runs where finalized_at is not null)::int as finalized,
      (select count(*) from finance_journals where id in (select id from runs) and posted_at is not null)::int as journals,
      (select count(*) from finance_ledger_entries where journal_id in (select id from runs))::int as entries,
      (select coalesce(sum(debit),0) from finance_ledger_entries where journal_id in (select id from runs))::int as debit,
      (select count(*) from command_results where actor_id=$2 and operation=$3)::int as commands,
      (select count(*) from audit_events where actor_id=$2 and action=$3 and outcome='SUCCESS')::int as audits,
      (select count(*) from audit_events where actor_id=$2 and action='payroll.finalizeBatch.rows' and outcome='SUCCESS')::int as batches,
      (select count(*) from audit_events where actor_id=$2 and action='finance.source.post' and outcome='SUCCESS')::int as sourceaudits`,
      [f.orgId, actor, "payroll." + action],
    );
    return rows[0] as Record<string, number>;
  }
  async function pair(action: Action, side: Side, sequential = false) {
    const id = sequential ? randomUUID().toUpperCase() : randomUUID();
    const body = await prepare(action, id);
    const input = payrollCommand.parse(body);
    const before = await effects(action);
    const [a, b] = sequential
      ? [await send("caddy", body), await send(side, body)]
      : await Promise.all([send("caddy", body), send(side, body)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(b)).toEqual(orgOutcome(a));
    const result = (
      action === "finalizeBatch" ? payrollBatchResult : payrollRunResult
    ).parse(a.body);
    const replay = await send(side, input);
    expect(orgOutcome(replay)).toEqual(orgOutcome(a));
    const different = await send(side, changed(input));
    expect(orgOutcome(different)).toEqual({ status: 409, body: commandReused });
    await checkPayrollCommand(actor, input, result, quote);
    if (input.action === "finalizeBatch") {
      const runs = await db.query(
        "select id from payroll_runs where month=$1 and org_id=$2 and finalized_at is not null order by employee_id",
        [input.month, f.orgId],
      );
      expect(result).toEqual({
        id,
        finalizedIds: runs.rows.map((row) => row.id),
      });
    } else if (input.action === "calculate") {
      const { rows } = await db.query(
        "select snapshot from payroll_runs where id=$1 and org_id=$2",
        [result.id, f.orgId],
      );
      expect(rows[0].snapshot).toMatchObject({
        gross: "3500000",
        deductions: "3860",
        net: "3496140",
        withholdingEvidence: {
          itemCode: "HAND_TAX",
          incomeTax: "3510",
          source: "manual",
          overrideReason: "인계 세액 근거",
        },
      });
      expect(JSON.stringify(rows[0].snapshot)).not.toMatch(
        /familyCount|eligibleChildren/,
      );
    }
    return delta(before, await effects(action));
  }
  for (const action of [
    "saveItem",
    "saveInsuranceNotice",
    "calculate",
    "finalize",
    "finalizeBatch",
  ] as const) {
    let baseline: Record<string, number>;
    it(`Caddy 단독 payroll.${action} 명령 해시, 업무 행, 감사와 분개`, async () => {
      baseline = await pair(action, "caddy");
      const finalized =
        action === "finalizeBatch" ? 2 : Number(action === "finalize");
      expect(baseline).toEqual({
        items: Number(action === "saveItem"),
        notices: Number(action === "saveInsuranceNotice"),
        runs: Number(action === "calculate"),
        versions: Number(action === "calculate") + finalized,
        finalized,
        journals: finalized,
        entries: 2 * finalized,
        debit: 3500000 * finalized,
        commands: 1,
        audits: 1,
        batches: Number(action === "finalizeBatch"),
        sourceaudits: finalized,
      });
    });
    it.skipIf(!onRust(path))(
      `Caddy에서 저장한 payroll.${action} 대문자 요청을 Rust로 재전송한다`,
      async () => {
        expect(await pair(action, "rust", true)).toEqual(baseline);
      },
    );
    it.skipIf(!onRust(path))(
      `Caddy와 Rust 인계 payroll.${action} 동시 요청 ${ROUNDS}회`,
      async () => {
        for (let i = 0; i < ROUNDS; i++)
          expect(await pair(action, "rust")).toEqual(baseline);
      },
      120000,
    );
  }
});

describe("퇴직과 퇴직금 요청 ID 인계", () => {
  const actions = [
    "createItem",
    "createCase",
    "checkItem",
    "confirm",
    "cancel",
    "calculate",
    "finalize",
    "settle",
  ] as const;
  type Action = (typeof actions)[number];
  const route = (action: Action) =>
    ["calculate", "finalize", "settle"].includes(action)
      ? severancePath
      : retirementPath;
  const day = "2026-01-15",
    org = randomUUID(),
    itemId = randomUUID();
  const code = "RTH" + randomUUID().slice(0, 10).toUpperCase();
  const item = {
    id: itemId,
    code,
    title: "인계 확인",
    required: true,
    checkedBy: null,
    checkedAt: null,
  };
  let actor: string,
    client: Client,
    inserted = false;
  const accounts: string[] = [];
  let seq = 0;
  beforeAll(async () => {
    const username = "api-" + code.toLowerCase();
    client = await api.createUser({
      username,
      role: "HR_ADMIN",
      orgId: ORG_A,
      dataScope: "ALL",
    });
    actor = (
      await db.query(
        "select id from app_users where issuer='local-password' and subject=$1",
        [username],
      )
    ).rows[0].id;
    await db.query(
      "insert into organizations(id,code,name) values($1,$2,'퇴직 인계 조직')",
      [org, code],
    );
    inserted = true;
    await db.query(
      "insert into retirement_items(id,code,title,required) values($1,$2,$3,true)",
      [item.id, item.code, item.title],
    );
    accounts.push(...(await payoutAccounts()));
  });
  afterAll(async () => {
    if (!inserted) return;
    const { rows } = await db.query(
      "select id from employees where org_id=$1",
      [org],
    );
    const people = rows.map((r) => r.id);
    await removeSeverance(people);
    await db.query(
      "delete from app_users where employee_id=any($1) and issuer='retirement-handoff' and org_id=$2",
      [people, org],
    );
    await db.query(
      `delete from retirement_items where (id=$1 and code=$2) or id in (
       select (result->>'id')::uuid from command_results where actor_id=$3 and operation='retirement.change')`,
      [itemId, code, actor],
    );
    await db.query("delete from command_results where actor_id=$1", [actor]);
    await db.query("delete from employees where org_id=$1", [org]);
    await db.query("delete from finance_accounts where id=any($1)", [accounts]);
    await db.query("delete from organizations where id=$1", [org]);
  });

  // 두 구간의 순서, 문자열 공백 및 선택 필드의 생략 여부를 요청 해시에 반영한다.
  const evidence = {
    plan: "STATUTORY",
    continuityConfirmed: true,
    serviceEvidenceRef: " 인계 근속 확인 ",
    scheduledMinutes4Weeks: 9600,
    stableWorkingHours: true,
    wagePeriods: [
      {
        source: "DIRECT",
        from: "2025-10-16",
        to: "2025-12-31",
        amount: "6000000",
        evidenceRef: " 산정 구간 A ",
      },
      {
        source: "DIRECT",
        from: "2026-01-01",
        to: day,
        amount: "1400000",
        evidenceRef: "산정 구간 B",
      },
    ],
    excludedPeriods: [],
    bonus: { amount: "0", evidenceRef: "상여 없음" },
    annualLeaveAllowance: { amount: "0", evidenceRef: "연차수당 없음" },
    ordinaryDailyWage: { amount: "70000", evidenceRef: "통상임금" },
  };
  async function prepare(action: Action, requestId: string, side: Side) {
    if (action === "createItem")
      return {
        raw: {
          action,
          requestId,
          code: " ri" + requestId.slice(0, 14).toLowerCase() + " ",
          title: " 인계 장비 반납 ",
          required: false,
        },
        change: { required: true },
        employee: null,
        linked: [] as string[],
      };
    const employee = randomUUID();
    const retired = route(action) === severancePath;
    await db.query(
      `insert into employees(id,org_id,employee_no,name,hire_date,status,retired_on)
     values($1,$2,$3,'가상 퇴직 사원','2023-03-02',$4,$5)`,
      [
        employee,
        org,
        code + "-" + ++seq,
        retired ? "RETIRED" : "ACTIVE",
        retired ? day : null,
      ],
    );
    const linked: string[] = [];
    if (action === "createCase")
      return {
        raw: {
          action,
          requestId,
          employeeId: employee,
          date: day,
          reason: " 인계 퇴직 ",
        },
        change: { reason: "변경 사유" },
        employee,
        linked,
      };
    const caseId = await seedRetirement(
      actor,
      employee,
      day,
      retired,
      action === "checkItem" ? [item] : [],
    );
    if (action === "confirm") {
      linked.push(randomUUID(), randomUUID());
      linked.sort();
      await db.query(
        `insert into app_users(id,issuer,subject,employee_id,org_id,role_code,data_scope)
       select id,'retirement-handoff',id::text,$2,$3,'ORG_MANAGER','ORG' from unnest($1::uuid[]) as t(id)`,
        [linked, employee, org],
      );
    }
    const base = { action, requestId, caseId, rowVersion: 1 };
    if (action === "checkItem")
      return {
        raw: { ...base, itemId, checked: true },
        change: { checked: false },
        employee,
        linked,
      };
    if (action === "confirm" || action === "cancel")
      return { raw: base, change: { rowVersion: 2 }, employee, linked };
    const calc = { ...base, action: "calculate", rowVersion: null, evidence };
    if (action === "calculate")
      return {
        raw: calc,
        change: {
          evidence: {
            ...evidence,
            wagePeriods: [...evidence.wagePeriods].reverse(),
          },
        },
        employee,
        linked,
      };
    const draft = await api
      .via("caddy", client)
      .request("POST", severancePath, { ...calc, requestId: randomUUID() });
    expect(draft.status, JSON.stringify(draft.body)).toBe(200);
    await checkSource(caseId);
    const final = { ...base, action: "finalize", reviewed: true };
    if (action === "finalize")
      return { raw: final, change: { rowVersion: 2 }, employee, linked };
    // 다른 서버가 저장한 sourceVersion으로 실제 확정도 가능해야 한다.
    const finalized = await api
      .via(side, client)
      .request("POST", severancePath, { ...final, requestId: randomUUID() });
    expect(finalized.status, JSON.stringify(finalized.body)).toBe(200);
    const payout = {
      payoutDate: "2026-01-30",
      irpTransfer: { amount: "1000000", evidenceRef: " 인계 IRP " },
    };
    return {
      raw: { ...base, rowVersion: 2, reviewed: true, payout },
      change: { payout: { ...payout, irpTransfer: null } },
      employee,
      linked,
    };
  }

  async function run(action: Action, side: Side, concurrent: boolean) {
    const requestId = concurrent
      ? randomUUID()
      : "A" + randomUUID().slice(1).toUpperCase();
    const { raw, change, employee, linked } = await prepare(
      action,
      requestId,
      side,
    );
    const path = route(action);
    const payroll = path === severancePath;
    const parsed = (payroll ? severanceCommand : retirementCommand).parse(raw);
    const send = (server: Side, body: unknown) =>
      api.via(server, client).request("POST", path, body);
    const first = send("caddy", raw);
    if (!concurrent) await first;
    const [a, b] = await Promise.all([
      first,
      send(side, concurrent ? raw : parsed),
    ]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(a)).toEqual(orgOutcome(b));
    if (!concurrent) {
      expect(orgOutcome(await send(side, { ...raw, ...change }))).toEqual({
        status: 409,
        body: payroll
          ? commandReused
          : { code: retirementReused.code, message: retirementReused.message },
      });
    }
    if (payroll) {
      const result = z
        .strictObject({ id: z.uuid(), rowVersion: z.int() })
        .parse(a.body);
      await expectSeverance(actor, parsed, result);
      const { rows } = await db.query(
        `select id,case_id,row_version,updated_by,finalized_by,settled_by,journal_id,snapshot->'result'->>'status' as status,
       snapshot->'result'->>'grossWon' as gross from severance_cases where employee_id=$1`,
        [employee],
      );
      expect(rows).toHaveLength(1);
      const draft = rows[0];
      const version =
        action === "calculate" ? 1 : action === "finalize" ? 2 : 3;
      expect(result.rowVersion).toBe(version);
      expect(draft).toMatchObject({
        id: result.id,
        row_version: version,
        status: "CALCULATED",
        updated_by: actor,
        finalized_by: version >= 2 ? actor : null,
        settled_by: version === 3 ? actor : null,
        journal_id: version === 3 ? expect.any(String) : null,
      });
      await checkSource(draft.case_id);
      if (action === "settle") {
        const ledger = await db.query(
          "select sum(debit)::text as debit,sum(credit)::text as credit from finance_ledger_entries where journal_id=$1",
          [draft.journal_id],
        );
        expect(ledger.rows).toEqual([
          { debit: draft.gross, credit: draft.gross },
        ]);
        const audit = await db.query(
          `select a.action,a.subject_ids from audit_events a join audit_events s on a.correlation_id=s.correlation_id
         where s.actor_id=$1 and s.action='severance.settle' and s.outcome='SUCCESS' and s.subject_ids=jsonb_build_array($2::uuid)
         and a.actor_id=s.actor_id and a.outcome='SUCCESS' order by a.action`,
          [actor, draft.id],
        );
        expect(audit.rows).toEqual([
          { action: "finance.source.post", subject_ids: [draft.journal_id] },
          { action: "severance.settle", subject_ids: [draft.id] },
        ]);
      }
      return;
    }
    const result = created.parse(a.body);
    const subjects = [result.id, ...(employee ? [employee] : []), ...linked];
    if (action === "checkItem") subjects.push(itemId);
    await expectRetirement(actor, parsed, result, subjects);
    if (parsed.action === "createItem") {
      expect(
        (
          await db.query(
            "select id,title,required from retirement_items where code=$1",
            [parsed.code],
          )
        ).rows,
      ).toEqual([{ id: result.id, title: parsed.title, required: false }]);
      return;
    }
    const { rows } = await db.query(
      `select r.id,r.status,r.row_version,r.items,r.confirmed_by,e.status as employment,e.row_version as revision,e.retired_on::text as retired
     from retirement_cases r join employees e on r.employee_id=e.id where r.employee_id=$1`,
      [employee],
    );
    expect(rows).toHaveLength(1);
    const confirm = action === "confirm";
    expect(rows[0]).toMatchObject({
      id: result.id,
      status: confirm
        ? "CONFIRMED"
        : action === "cancel"
          ? "CANCELLED"
          : "DRAFT",
      row_version: action === "createCase" ? 1 : 2,
      confirmed_by: confirm ? actor : null,
      employment: confirm ? "RETIRED" : "ACTIVE",
      revision: confirm ? 2 : 1,
      retired: confirm ? day : null,
    });
    if (action === "checkItem")
      expect(rows[0].items).toEqual([
        { ...item, checkedBy: actor, checkedAt: expect.any(String) },
      ]);
    if (action === "createCase") expect(rows[0].items).toContainEqual(item);
    if (confirm) {
      const users = await db.query(
        "select id,active,authz_version,row_version from app_users where employee_id=$1 order by id",
        [employee],
      );
      expect(users.rows).toEqual(
        linked.map((id) => ({
          id,
          active: 0,
          authz_version: 2,
          row_version: 2,
        })),
      );
    }
  }
  for (const action of actions) {
    const name =
      (route(action) === severancePath ? "severance." : "retirement.") + action;
    it(`Caddy 단독 ${name} 대문자 재전송, 변경과 동시 요청 ${ROUNDS}회`, async () => {
      await run(action, "caddy", false);
      for (let i = 0; i < ROUNDS; i++) await run(action, "caddy", true);
    }, 120_000);
    describe.skipIf(!onRust(route(action)))(`Caddy와 Rust 인계 ${name}`, () => {
      it("대문자 요청 키 재생과 변경 거부", () => run(action, "rust", false));
      it(`같은 요청을 동시에 ${ROUNDS}회 전송한다`, async () => {
        for (let i = 0; i < ROUNDS; i++) await run(action, "rust", true);
      }, 120_000);
    });
  }
});

describe("구매요청과 발주, 입고 요청 ID 인계", () => {
  const f = purchaseFixture("HO81");
  function prepareOrder(approvalId: string, sourceLineId: string) {
    return makeOrder(api.via("caddy", f.users.buyer.client), approvalId, {
      requestId: randomUUID(),
      supplierId: f.suppliers[0],
      lines: [{ sourceLineId, quantity: 3 }],
    });
  }
  async function prepare(
    operation: PurchaseOperation,
    requestId: string,
    mixed: boolean,
  ) {
    const owner = f.users.owner,
      buyer = f.users.buyer;
    const next = api.via("caddy", owner.client);
    if (operation === "purchase.save") {
      const draft = f.draftInput();
      const body = { ...draft, requestId };
      return {
        who: owner,
        path: purchasePath,
        id: "",
        body,
        replay: body,
        changed: { ...body, lines: [...body.lines].reverse() },
      };
    }
    if (operation === "purchase.submit") {
      const d = await f.prepare(next);
      const id = d.draft.id.toUpperCase();
      const upper = await reviewPurchase(next, id);
      expect(upper.reviewToken === d.review.reviewToken).toBe(true);
      // 같은 미상신 초안으로 두 서버의 실제 검토 토큰을 비교한다. 차이가 나도 토큰 원문을 출력하지 않는다.
      if (mixed) {
        const rustReview = await reviewPurchase(
          api.via("rust", owner.client),
          id,
        );
        expect(rustReview.reviewToken === d.review.reviewToken).toBe(true);
        expect(rustReview.lines).toEqual(d.review.lines);
        expect(rustReview.steps).toEqual(d.review.steps);
      }
      const body = { ...d.input, requestId };
      return {
        who: owner,
        path: purchasePath + "/" + id + "/submit",
        id,
        body,
        replay: body,
        changed: { ...body, rowVersion: 2 },
      };
    }
    const d = await f.approved(next);
    const id = d.r.id.toUpperCase();
    if (operation === "purchase.order.create") {
      const body = {
        requestId,
        supplierId: f.suppliers[0].toUpperCase(),
        lines: d.lines
          .map((line, i) => ({ sourceLineId: line.id, quantity: i + 1 }))
          .reverse(),
      };
      return {
        who: buyer,
        path: purchasePath + "/" + id + "/orders",
        id,
        body,
        replay: { ...body, lines: [...body.lines].reverse() },
        changed: { ...body, supplierId: f.suppliers[1] },
      };
    }
    const order = await prepareOrder(id, d.lines[0].id);
    const path = purchasePath + "/" + id + "/fulfillment";
    if (operation === "purchase.order.confirm") {
      // 다른 본문도 같은 결재의 유효한 발주여야 명령 조회까지 도달한다.
      const other = await prepareOrder(id, d.lines[1].id);
      const body = { requestId, action: "confirm", orderId: order.id };
      return {
        who: buyer,
        path,
        id,
        body,
        replay: body,
        changed: { ...body, orderId: other.id },
      };
    }
    await fulfillOrder(api.via("caddy", buyer.client), id, {
      requestId: randomUUID(),
      action: "confirm",
      orderId: order.id,
    });
    const body = {
      requestId,
      action: "receive",
      orderId: order.id,
      sourceLineId: d.lines[0].id,
      quantity: 2,
      location: "  WH-A  ",
    };
    return {
      who: buyer,
      path,
      id,
      body,
      replay: { ...body, location: "WH-A" },
      changed: { ...body, quantity: 1 },
    };
  }

  async function dbEffects(op: PurchaseOperation, actor: string) {
    const { rows } = await db.query(
      `with docs as (select id from approval_requests where owner_id=$1 and kind='purchase'),
       orders as (select id,confirmed_at from purchase_orders where approval_id in (select id from docs)),
       lines as (select quantity from purchase_order_lines where order_id in (select id from orders)),
       receipts as (select quantity from purchase_receipts where order_id in (select id from orders))
       select
       (select count(*) from purchase_drafts where owner_id=$1)::int as drafts,
       (select count(*) from docs)::int as approvals,
       (select count(*) from approval_steps where request_id in (select id from docs))::int as steps,
       (select count(*) from purchase_submissions where approval_id in (select id from docs))::int as submissions,
       (select count(*) from purchase_lines where approval_id in (select id from docs))::int as items,
       (select count(*) from orders)::int as orders,
       (select count(*) from orders where confirmed_at is not null)::int as confirmed,
       (select count(*) from lines)::int as lines,
       (select coalesce(sum(quantity),0) from lines)::int as ordered,
       (select count(*) from receipts)::int as receipts,
       (select coalesce(sum(quantity),0) from receipts)::int as received,
       (select count(*) from command_results where actor_id=$2 and operation=$3)::int as commands,
       (select count(*) from audit_events where actor_id=$2 and action=$3 and outcome='SUCCESS')::int as audits`,
      [f.users.owner.actor, actor, op],
    );
    return rows[0] as Record<string, number>;
  }

  async function run(op: PurchaseOperation, side: Side, sequential = false) {
    const requestId = sequential ? randomUUID().toUpperCase() : randomUUID();
    const { who, path, id, body, replay, changed } = await prepare(
      op,
      requestId,
      side === "rust",
    );
    const before = await dbEffects(op, who.actor);
    const send = (server: Side, input: unknown) =>
      api.via(server, who.client).request("POST", path, input);
    const [a, b] = sequential
      ? [await send("caddy", body), await send(side, replay)]
      : await Promise.all([send("caddy", body), send(side, body)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(a)).toEqual(orgOutcome(b));
    const result =
      op === "purchase.submit"
        ? await checkedApproval(a.body)
        : op === "purchase.save"
          ? savedDraft.parse(a.body)
          : op === "purchase.order.create"
            ? issuedOrder.parse(a.body)
            : purchaseId.parse(a.body);
    expect(orgOutcome(await send(side, replay))).toEqual(orgOutcome(a));
    expect(orgOutcome(await send(side, changed))).toEqual({
      status: 409,
      body: commandReused,
    });
    await checkPurchaseCommand(who.actor, op, id, body, result);
    if (op === "purchase.receipt.create") {
      const receipt = await db.query(
        "select quantity,location,received_by from purchase_receipts where id=$1",
        [result.id],
      );
      expect(receipt.rows).toEqual([
        { quantity: 2, location: "WH-A", received_by: who.actor },
      ]);
    }
    return delta(before, await dbEffects(op, who.actor));
  }
  for (const operation of [
    "purchase.save",
    "purchase.submit",
    "purchase.order.create",
    "purchase.order.confirm",
    "purchase.receipt.create",
  ] as const) {
    let baseline: Record<string, number>;
    it(`Caddy 단독 ${operation} 동일 요청, 해시와 단일 업무 효과`, async () => {
      baseline = await run(operation, "caddy");
      const submit = Number(operation === "purchase.submit");
      const order = Number(operation === "purchase.order.create");
      const receipt = Number(operation === "purchase.receipt.create");
      expect(baseline).toEqual({
        drafts: Number(operation === "purchase.save"),
        approvals: submit,
        steps: 2 * submit,
        submissions: submit,
        items: 2 * submit,
        orders: order,
        confirmed: Number(operation === "purchase.order.confirm"),
        lines: 2 * order,
        ordered: 3 * order,
        receipts: receipt,
        received: 2 * receipt,
        commands: 1,
        audits: 1,
      });
    });
    it.skipIf(!onRust(purchasePath))(
      `Caddy 대문자 요청을 Rust에서 재전송하는 ${operation} 인계`,
      async () => {
        expect(await run(operation, "rust", true)).toEqual(baseline);
      },
    );
    it.skipIf(!onRust(purchasePath))(
      `Caddy와 Rust 인계 ${operation} 동시 요청 ${ROUNDS}회`,
      async () => {
        for (let i = 0; i < ROUNDS; i++)
          expect(await run(operation, "rust")).toEqual(baseline);
      },
      120000,
    );
  }
});

describe("생산 명령 요청 ID 인계", () => {
  const f = new Factory("MFH82");
  const orgId = f.org;
  let actor: FactoryUser;
  let raw: string,
    other: string,
    product: string,
    purchased: string,
    source: string,
    target: string,
    bomId: string,
    center: string,
    routingId: string,
    standardId: string,
    lotId: string;
  type Action = ManufacturingCommand["action"];
  const next = (body: MakeInput) =>
    executeManufacturing(api.via("caddy", actor.client), {
      ...body,
      orgId,
      requestId: randomUUID(),
    });
  const operations = () => [
    { workCenterId: center, name: " 조립 " },
    { workCenterId: center, name: "포장" },
  ];
  const checks = [
    { kind: "VISUAL" as const, code: "V", name: "외관" },
    {
      kind: "MEASURED" as const,
      code: "M",
      name: " 두께 ",
      min: " -1.000001 ",
      max: "1.000001",
    },
  ];
  const lot = (
    itemId: string,
    warehouseId: string,
    code: string,
    quantity: string,
  ) => ({
    itemId,
    warehouseId,
    direction: "IN" as const,
    quantity,
    newLot: { code: " " + code + " ", manufacturedOn: "2025-01-01" },
  });
  beforeAll(async () => {
    actor = await f.setup();
    await db.query(
      "update purchase_orders set confirmed_at=now() where id=$1",
      [f.flow.order],
    );
    raw = (
      await next({
        action: "item",
        name: "인계 원재료",
        code: "RAW",
        unit: "kg",
      })
    ).id;
    other = (
      await next({
        action: "item",
        name: "인계 보조재",
        code: "SUB",
        unit: "kg",
      })
    ).id;
    product = (
      await next({
        action: "item",
        name: "인계 완제품",
        code: "FG",
        unit: "EA",
      })
    ).id;
    purchased = (
      await next({
        action: "item",
        name: "검사 소재",
        code: "API-RET",
        unit: "개",
      })
    ).id;
    source = (
      await next({ action: "warehouse", code: "SRC", name: "투입 창고" })
    ).id;
    target = (
      await next({ action: "warehouse", code: "DST", name: "산출 창고" })
    ).id;
    center = (await next({ action: "workCenter", code: "WC", name: "작업장" }))
      .id;
    bomId = (
      await next({
        action: "bom",
        code: "BOM",
        productId: product,
        materials: [{ itemId: raw, quantity: "1.25" }],
      })
    ).id;
    routingId = (
      await next({
        action: "routing",
        code: "RT",
        bomId,
        operations: operations(),
      })
    ).id;
    standardId = (
      await next({
        action: "qualityStandard",
        code: "QC",
        itemId: product,
        checks,
      })
    ).id;
    for (const itemId of [raw, product, purchased]) {
      const res = await api
        .via("caddy", actor.client)
        .request("POST", manufacturingPath + "/lots", {
          action: "open",
          orgId,
          itemId,
          requestId: randomUUID(),
          balances: [],
          reference: "인계 추적",
        });
      expect(outcome(res)).toEqual({ status: 200, body: { id: itemId } });
    }
    await next({
      action: "movement",
      itemId: raw,
      targetId: source,
      kind: "RECEIPT",
      quantity: "1000",
      lotAllocations: [lot(raw, source, "SEED", "1000")],
    });
    lotId = (
      await db.query(
        "select id from inventory_lots where org_id=$1 and item_id=$2 and code='SEED'",
        [orgId, raw],
      )
    ).rows[0].id;
  });
  afterAll(() => f.clear());

  const issueLeg = () => ({
    itemId: raw,
    warehouseId: source,
    direction: "OUT" as const,
    quantity: "1.25",
    lotId,
  });
  async function prepare(
    action: Action,
    requestId: string,
  ): Promise<{ body: ManufacturingCommand; change: object }> {
    const base = { orgId, requestId };
    const code = "M" + requestId;
    switch (action) {
      case "item":
        return {
          body: {
            ...base,
            action,
            code: " " + code + " ",
            name: " 신규 품목 ",
            unit: " EA ",
          },
          change: { unit: "kg" },
        };
      case "warehouse":
        return {
          body: { ...base, action, code, name: " 인계 창고 " },
          change: { quarantine: false },
        };
      case "movement": {
        const lotAllocations = [
          lot(raw, source, code + "A", "1"),
          lot(raw, source, code + "B", " 0.000001 "),
        ];
        return {
          body: {
            ...base,
            action,
            kind: "RECEIPT",
            targetId: source,
            itemId: raw,
            quantity: " 1.000001 ",
            lotAllocations,
          },
          change: { lotAllocations: [...lotAllocations].reverse() },
        };
      }
      case "purchaseReceipt": {
        const receiptId = await f.flow.receipt("2025-01-01T00:00:00Z", 2);
        const lotAllocations = [
          lot(purchased, target, code + "A", "1"),
          lot(purchased, target, code + "B", "1"),
        ];
        return {
          body: {
            ...base,
            action,
            receiptId,
            targetId: target,
            lotAllocations,
          },
          change: { lotAllocations: [...lotAllocations].reverse() },
        };
      }
      case "bom": {
        const materials = [
          { itemId: raw, quantity: " 1.25 " },
          { itemId: other, quantity: "0.125" },
        ];
        return {
          body: { ...base, action, code, productId: product, materials },
          change: { materials: [...materials].reverse() },
        };
      }
      case "workOrder":
        return {
          body: {
            ...base,
            action,
            code,
            bomId,
            routingId,
            sourceId: source,
            targetId: target,
            quantity: " 5 ",
          },
          change: { routingId: undefined },
        };
      case "qualityStandard":
        return {
          body: { ...base, action, code, itemId: product, checks },
          change: { checks: [...checks].reverse() },
        };
      case "workCenter":
        return {
          body: { ...base, action, code, name: " 작업장 " },
          change: { name: "다른 작업장" },
        };
      case "routing":
        return {
          body: { ...base, action, code, bomId, operations: operations() },
          change: { operations: operations().reverse() },
        };
      case "production":
      case "jobCard":
      case "inspection": {
        const { id: orderId } = await next({
          action: "workOrder",
          bomId,
          code,
          sourceId: source,
          targetId: target,
          quantity: "1",
          ...(action === "jobCard" ? { routingId } : {}),
        });
        if (action === "jobCard") {
          const cardId = (
            await db.query(
              "select id from manufacturing_job_cards where order_id=$1 and ordinal=1",
              [orderId],
            )
          ).rows[0].id;
          return {
            body: { ...base, action, cardId, transition: "START" },
            change: { transition: "COMPLETE" },
          };
        }
        const lotAllocations = [
          issueLeg(),
          lot(product, target, code + "FG", "1"),
        ];
        const production = {
          action: "production" as const,
          orderId,
          quantity: "1",
          rowVersion: 1,
          lotAllocations,
        };
        if (action === "production")
          return {
            body: { ...base, ...production },
            change: { lotAllocations: [...lotAllocations].reverse() },
          };
        const { id: entryId } = await next(production);
        const readings = [
          { code: "M", value: " 1.000001 ", note: "" },
          { code: "V", value: "FAIL", note: " 외관 이상 " },
        ];
        return {
          body: { ...base, action, entryId, standardId, readings },
          change: { readings: [...readings].reverse() },
        };
      }
    }
  }

  async function effects() {
    const { rows } = await db.query(
      `select
     (select count(*) from manufacturing_items where org_id=$1)::int as items,
     (select count(*) from manufacturing_warehouses where org_id=$1)::int as warehouses,
     (select count(*) from manufacturing_work_centers where org_id=$1)::int as centers,
     (select count(*) from manufacturing_routings where org_id=$1)::int as routes,
     (select count(*) from manufacturing_boms where org_id=$1)::int as boms,
     (select count(*) from manufacturing_orders where org_id=$1)::int as orders,
     (select coalesce(sum(row_version),0) from manufacturing_orders where org_id=$1)::int as versions,
     (select count(*) from manufacturing_job_cards j join manufacturing_orders o on o.id=j.order_id where o.org_id=$1)::int as cards,
     (select count(*) from manufacturing_job_cards j join manufacturing_orders o on o.id=j.order_id where o.org_id=$1 and j.started_at is not null)::int as started,
     (select count(*) from manufacturing_quality_standards where org_id=$1)::int as standards,
     (select count(*) from manufacturing_inspections i join stock_entries e on i.entry_id=e.id where e.org_id=$1)::int as inspections,
     (select count(*) from stock_entries where org_id=$1)::int as entries,
     (select count(*) from stock_movements m join stock_entries e on m.entry_id=e.id where e.org_id=$1)::int as movements,
     (select count(*) from inventory_lots where org_id=$1)::int as lots,
     (select count(*) from inventory_lot_movements m join inventory_lots l on m.lot_id=l.id where l.org_id=$1)::int as allocations,
     (select count(*) from inventory_lot_links k join stock_entries e on k.entry_id=e.id where e.org_id=$1)::int as links,
     (select count(*) from audit_events where actor_id=$2 and outcome='SUCCESS')::int as audits,
     (select count(*) from command_results where actor_id=$2)::int as results`,
      [orgId, actor.actorId],
    );
    return rows[0] as Record<string, number>;
  }
  const expected = {
    item: { items: 1 },
    warehouse: { warehouses: 1 },
    workCenter: { centers: 1 },
    bom: { boms: 1 },
    routing: { routes: 1 },
    workOrder: { orders: 1, versions: 1, cards: 2 },
    jobCard: { started: 1 },
    qualityStandard: { standards: 1 },
    inspection: { inspections: 1 },
    movement: { entries: 1, movements: 1, lots: 2, allocations: 2 },
    purchaseReceipt: { entries: 1, movements: 1, lots: 2, allocations: 2 },
    production: {
      entries: 1,
      movements: 2,
      lots: 1,
      allocations: 2,
      links: 1,
      versions: 1,
    },
  } satisfies Record<Action, Record<string, number>>;
  async function run(action: Action, side: Side, concurrent: boolean) {
    const requestId = concurrent
      ? randomUUID()
      : "A" + randomUUID().slice(1).toUpperCase();
    const { body, change } = await prepare(action, requestId);
    const input = manufacturingCommand.parse(body);
    const send = (server: Side, data: unknown) =>
      api.via(server, actor.client).request("POST", manufacturingPath, data);
    const before = await effects();
    const first = send("caddy", body);
    if (!concurrent) await first;
    const [a, b] = await Promise.all([
      first,
      send(side, concurrent ? body : input),
    ]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(outcome(b)).toEqual(outcome(a));
    if (!concurrent)
      expect(outcome(await send(side, { ...body, ...change }))).toEqual({
        status: 409,
        body: commandReused,
      });
    const result = created.parse(a.body);
    await savedManufacturing(actor, body, result);
    const changes = delta(before, await effects());
    expect(
      Object.fromEntries(Object.entries(changes).filter(([, n]) => n !== 0)),
    ).toEqual({ ...expected[action], audits: 1, results: 1 });
    if (
      input.action === "movement" ||
      input.action === "purchaseReceipt" ||
      input.action === "production"
    ) {
      const { rows } = await db.query(
        `select m.item_id,m.warehouse_id,m.quantity::text,sum(l.quantity)::text as lot_quantity from stock_movements m
        join inventory_lot_movements l on l.movement_id=m.id where m.entry_id=$1 group by m.id order by m.quantity`,
        [result.id],
      );
      const legs =
        input.action === "production"
          ? [
              [raw, source, "-1.250000"],
              [product, target, "1.000000"],
            ]
          : input.action === "movement"
            ? [[raw, source, "1.000001"]]
            : [[purchased, target, "2.000000"]];
      expect(rows).toEqual(
        legs.map(([item_id, warehouse_id, quantity]) => ({
          item_id,
          warehouse_id,
          quantity,
          lot_quantity: quantity,
        })),
      );
      if (input.action === "production") {
        expect(
          (
            await db.query(
              "select row_version,completed::text from manufacturing_orders where id=$1",
              [input.orderId],
            )
          ).rows,
        ).toEqual([{ row_version: 2, completed: "1.000000" }]);
      }
    }
    if (input.action === "inspection") {
      const { rows } = await db.query(
        "select passed,findings from manufacturing_inspections where entry_id=$1",
        [input.entryId],
      );
      expect(rows).toEqual([
        {
          passed: false,
          findings: [
            { code: "V", value: "FAIL", note: "외관 이상", passed: false },
            { code: "M", value: "1.000001", note: "", passed: true },
          ],
        },
      ]);
    }
  }
  for (const action of Object.keys(expected) as Action[]) {
    it(`Caddy 단독 manufacturing.${action} 대문자 재전송, 변경 본문과 동시 요청 ${ROUNDS}회`, async () => {
      await run(action, "caddy", false);
      for (let i = 0; i < ROUNDS; i++) await run(action, "caddy", true);
    }, 120_000);
    describe.skipIf(
      !onRust("^/api/manufacturing$") && !onRust(manufacturingPath),
    )(`Caddy와 Rust 인계 manufacturing.${action}`, () => {
      it("대문자 요청 키를 재생하고 변경 본문은 거부한다", () =>
        run(action, "rust", false));
      it(`같은 명령을 동시에 ${ROUNDS}회 전송한다`, async () => {
        for (let i = 0; i < ROUNDS; i++) await run(action, "rust", true);
      }, 120_000);
    });
  }
});

describe("견적과 구매 반품 요청 ID 인계", () => {
  const f = rfqFixture("HO83");
  const opPath = (action: RfqAction) =>
    action === "return" ? returnPath : rfqPath;
  async function prepare(action: RfqAction, requestId: string) {
    const next = api.via("caddy", f.users.buyer.client);
    if (action === "return") {
      const { plain } = await f.received();
      await f.stock(plain.id, {
        valuation: { unitCost: "100", reference: "인계 입고" },
      });
      const invoice = await f.invoice(plain.id, "110");
      expect(invoice.amount).toBe("1100");
      const body = {
        requestId,
        receiptId: plain.id,
        quantity: 3,
        reason: "  인계 반품  ",
      };
      return {
        id: "",
        path: returnPath,
        body,
        replay: { ...body, reason: "인계 반품" },
        changed: { ...body, quantity: 4 },
      };
    }
    const { approvalId, lineIds } = await f.approved();
    const suppliers = f.supplierIds;
    if (action === "create") {
      const body = {
        requestId,
        approvalId: approvalId.toUpperCase(),
        supplierIds: [...suppliers].reverse(),
      };
      return {
        id: "",
        path: rfqPath,
        body,
        replay: { ...body, supplierIds: suppliers },
        changed: { ...body, supplierIds: suppliers.slice(0, 2) },
      };
    }
    const rfq = await createRfq(next, {
      requestId: randomUUID(),
      approvalId,
      supplierIds: suppliers,
    });
    const id = rfq.id.toUpperCase();
    const path = rfqPath + "/" + id;
    const quote = {
      requestId: randomUUID(),
      action: "quote",
      rowVersion: 1,
      supplierId: suppliers[0],
      validUntil: "2099-12-31",
      lines: lineIds.map((sourceLineId, index) => ({
        sourceLineId,
        unitPrice: index ? "500" : "100",
        leadTimeDays: index + 1,
      })),
    };
    if (action === "quote") {
      const body = { ...quote, requestId };
      return {
        id,
        path,
        body,
        replay: body,
        changed: { ...body, lines: [...body.lines].reverse() },
      };
    }
    const quoted = await applyRfqCommand(next, id, quote);
    const detail = await rfqDetail(next, id);
    const select = {
      requestId: randomUUID(),
      action: "select",
      rowVersion: quoted.rowVersion,
      quoteId: detail.quotes[0].id,
      reason: " 인계 선정 ",
    };
    if (action === "select") {
      const body = { ...select, requestId };
      return {
        id,
        path,
        body,
        replay: { ...body, reason: "인계 선정" },
        changed: { ...body, reason: undefined },
      };
    }
    const selected = await applyRfqCommand(next, id, select);
    const body = {
      action: "order",
      requestId,
      rowVersion: selected.rowVersion,
    };
    return {
      id,
      path,
      body,
      replay: body,
      changed: { ...body, rowVersion: body.rowVersion + 1 },
    };
  }

  async function effects(action: RfqAction) {
    const { rows } = await db.query(
      `with docs as (select id from approval_requests where org_id=$1),
         rfqs as (select * from purchase_rfqs where approval_id in (select id from docs)),
         returned_rows as (select * from purchase_returns where org_id=$1),
         notes as (select * from purchase_debit_notes where return_id in (select id from returned_rows)),
         journals as (select stock_entry_id as id from returned_rows union all select id from notes)
       select
        (select count(*) from rfqs)::int as rfqs,
        (select coalesce(sum(row_version),0) from rfqs)::int as versions,
        (select count(*) from purchase_rfq_suppliers where rfq_id in (select id from rfqs))::int as invited,
        (select count(*) from purchase_rfq_quotes where rfq_id in (select id from rfqs))::int as quotes,
        (select count(*) from rfqs where selected_quote_id is not null)::int as selections,
        (select count(*) from purchase_orders where approval_id in (select id from docs))::int as orders,
        (select coalesce(sum(quantity),0) from purchase_order_lines where approval_id in (select id from docs))::int as ordered,
        (select count(*) from returned_rows)::int as returned,
        (select count(*) from notes)::int as notes,
        (select coalesce(sum(applied),0) from notes)::int as applied,
        (select count(*) from stock_entries where org_id=$1 and kind='PURCHASE_RETURN')::int as movements,
        (select coalesce(sum(quantity),0) from inventory_valuation_balances where org_id=$1)::int as quantity,
        (select coalesce(sum(amount),0) from inventory_valuation_balances where org_id=$1)::int as amount,
        (select count(*) from finance_journals where id in (select id from journals) and posted_at is not null)::int as posted,
        (select count(*) from finance_ledger_entries where journal_id in (select id from journals))::int as ledger,
        (select count(*) from command_results where actor_id=$2 and operation=$3)::int as commands,
        (select count(*) from audit_events where actor_id=$2 and action=$3 and outcome='SUCCESS')::int as audits,
        (select count(*) from audit_events where actor_id=$2 and action='purchase.return.debit-note' and outcome='SUCCESS')::int as debits,
        (select count(*) from audit_events where actor_id=$2 and action='finance.inventory.post' and outcome='SUCCESS')::int as stockaudits`,
      [f.orgId, f.users.buyer.actorId, rfqOperation(action)],
    );
    return rows[0] as Record<string, number>;
  }
  async function run(action: RfqAction, side: Side, sequential = false) {
    const requestId = sequential ? randomUUID().toUpperCase() : randomUUID();
    const { path, id, body, replay, changed } = await prepare(
      action,
      requestId,
    );
    const before = await effects(action);
    const send = (target: Side, input: unknown) =>
      api.via(target, f.users.buyer.client).request("POST", path, input);
    const [a, b] = sequential
      ? [await send("caddy", body), await send(side, replay)]
      : await Promise.all([send("caddy", body), send(side, body)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(b)).toEqual(orgOutcome(a));
    expect(orgOutcome(await send(side, replay))).toEqual(orgOutcome(a));
    expect(orgOutcome(await send(side, changed))).toEqual({
      status: 409,
      body: commandReused,
    });
    const schema =
      action === "create"
        ? createdRfq
        : action === "return"
          ? savedReturn
          : appliedRfq;
    const result = schema.parse(a.body);
    await verifyRfqCommand(f.users.buyer.actorId, action, id, body, result);
    if (action === "return") {
      const { rows } = await db.query(
        `select r.quantity,r.cost,n.amount,n.applied,i.credited,i.row_version
         from purchase_returns r join purchase_debit_notes n on n.return_id=r.id
         join finance_open_items i on i.id=n.invoice_id where r.id=$1`,
        [result.id],
      );
      expect(rows).toEqual([
        {
          quantity: 3,
          cost: "300",
          amount: "330",
          applied: "330",
          credited: "330",
          row_version: 2,
        },
      ]);
    } else if (action !== "create") {
      const applied = appliedRfq.parse(result);
      const detail = await rfqDetail(api.via(side, f.users.buyer.client), id);
      expect(detail.rowVersion).toBe(applied.rowVersion);
      expect(detail.status).toBe(
        action === "order"
          ? "ORDERED"
          : action === "select"
            ? "SELECTED"
            : "OPEN",
      );
      expect(detail.order?.id ?? null).toBe(applied.orderId);
      expect(detail.lowestTotal).toBe("3000");
    }
    return delta(before, await effects(action));
  }

  for (const action of [
    "create",
    "quote",
    "select",
    "order",
    "return",
  ] as const) {
    let baseline: Record<string, number>;
    const operation = rfqOperation(action);
    it(`Caddy 단독 ${operation} 명령 해시와 단일 업무 효과`, async () => {
      baseline = await run(action, "caddy");
      const create = Number(action === "create"),
        order = Number(action === "order"),
        returned = Number(action === "return");
      expect(baseline).toEqual({
        rfqs: create,
        versions: 1 - returned,
        invited: 3 * create,
        quotes: Number(action === "quote"),
        selections: Number(action === "select"),
        orders: order,
        ordered: 14 * order,
        returned,
        notes: returned,
        applied: 330 * returned,
        movements: returned,
        quantity: returned ? -3 : 0,
        amount: returned ? -300 : 0,
        posted: 2 * returned,
        ledger: 5 * returned,
        commands: 1,
        audits: 1,
        debits: returned,
        stockaudits: returned,
      });
    });
    it.skipIf(!onRust(opPath(action)))(
      `Caddy 대문자 요청 ID를 Rust로 인계하는 ${operation}`,
      async () => {
        expect(await run(action, "rust", true)).toEqual(baseline);
      },
    );
    it.skipIf(!onRust(opPath(action)))(
      `Caddy와 Rust 인계 ${operation} 동시 요청 ${ROUNDS}회`,
      async () => {
        for (let i = 0; i < ROUNDS; i++)
          expect(await run(action, "rust")).toEqual(baseline);
      },
      120000,
    );
  }
});

describe("판매와 세금계산서 요청 ID 인계", () => {
  const SALES_PATH = "/api/sales";
  const TAX_PATH = "/api/sales/tax-invoices";
  const SALES_SELLER = "b39fe2e5-d523-4a11-95e0-d748e089de03";
  const SALES_ORG = "11111111-1111-4111-8111-111111111111";

  type SalesAction =
    | "customer"
    | "opportunity"
    | "opportunity.update"
    | "quotation"
    | "order"
    | "delivery"
    | "invoice"
    | "return"
    | "taxInvoice.create"
    | "taxInvoice.amend"
    | "taxInvoice.issue"
    | "taxInvoice.transmit"
    | "taxInvoice.cancel";

  function salesOperation(action: SalesAction): string {
    if (action === "opportunity.update") return "sales.opportunity.update";
    if (action.startsWith("taxInvoice.")) return "sales." + action;
    return "sales." + action;
  }
  function salesActionPath(action: SalesAction): string {
    if (action.startsWith("taxInvoice.")) return TAX_PATH;
    return SALES_PATH;
  }

  let salesClientBase: Client;
  let sharedCustomerId: string;
  let sharedItemId: string;
  let sharedWarehouseId: string;

  beforeAll(async () => {
    salesClientBase = await api.as("sales-manager");
    sharedCustomerId = randomUUID();
    sharedItemId = randomUUID();
    sharedWarehouseId = randomUUID();
    await db.query(
      "insert into sales_customers(id,org_id,code,name,created_by) values ($1,$2,'HO_SHC','인계 거래처',$3)",
      [sharedCustomerId, SALES_ORG, SALES_SELLER],
    );
    await db.query(
      "insert into manufacturing_items(id,org_id,code,name,unit) values ($1,$2,'HO_SHI','인계 품목','EA')",
      [sharedItemId, SALES_ORG],
    );
    await db.query(
      "insert into manufacturing_warehouses(id,org_id,code,name) values ($1,$2,'HO_SHW','인계 창고')",
      [sharedWarehouseId, SALES_ORG],
    );
  });

  afterAll(async () => {
    await db.query(
      "delete from sales_tax_invoices where invoice_id in (select id from sales_documents where org_id=$1 and created_by=$2)",
      [SALES_ORG, SALES_SELLER],
    );
    const { rows: invIds } = await db.query(
      "select id from sales_documents where org_id=$1 and kind='invoice' and created_by=$2",
      [SALES_ORG, SALES_SELLER],
    );
    const invoiceIds = invIds.map((r: { id: string }) => r.id);
    if (invoiceIds.length) {
      await db.query("delete from finance_open_items where id=any($1)", [
        invoiceIds,
      ]);
      await db.query(
        "delete from finance_ledger_entries where journal_id=any($1)",
        [invoiceIds],
      );
      await db.query("delete from finance_journals where id=any($1)", [
        invoiceIds,
      ]);
    }
    const { rows: retRows } = await db.query(
      "select r.id,r.stock_entry_id from sales_returns r where r.org_id=$1 and r.created_by=$2",
      [SALES_ORG, SALES_SELLER],
    );
    if (retRows.length) {
      const retIds = retRows.map((r: { id: string }) => r.id);
      const entryIds = retRows.flatMap(
        (r: { stock_entry_id: string | null }) =>
          r.stock_entry_id ? [r.stock_entry_id] : [],
      );
      await db.query("delete from sales_return_lines where return_id=any($1)", [
        retIds,
      ]);
      await db.query("delete from sales_returns where id=any($1)", [retIds]);
      if (entryIds.length) {
        await db.query("delete from stock_movements where entry_id=any($1)", [
          entryIds,
        ]);
        await db.query("delete from stock_entries where id=any($1)", [
          entryIds,
        ]);
      }
    }
    const { rows: delRows } = await db.query(
      "select id from sales_documents where org_id=$1 and kind='delivery' and created_by=$2",
      [SALES_ORG, SALES_SELLER],
    );
    if (delRows.length) {
      const delIds = delRows.map((r: { id: string }) => r.id);
      await db.query(
        "delete from stock_movements where entry_id in (select id from stock_entries where sales_delivery_id=any($1))",
        [delIds],
      );
      await db.query(
        "delete from stock_entries where sales_delivery_id=any($1)",
        [delIds],
      );
    }
    await db.query(
      "delete from stock_movements where entry_id in (select id from stock_entries where org_id=$1 and kind='RECEIPT' and id in (select entry_id from stock_movements where item_id=$2 and warehouse_id=$3))",
      [SALES_ORG, sharedItemId, sharedWarehouseId],
    );
    await db.query(
      "delete from stock_entries where org_id=$1 and kind='RECEIPT' and id in (select entry_id from stock_movements where item_id=$2 and warehouse_id=$3)",
      [SALES_ORG, sharedItemId, sharedWarehouseId],
    );
    await db.query(
      "delete from command_results where actor_id=$1 and operation like 'sales.%'",
      [SALES_SELLER],
    );
    await db.query(
      "delete from sales_opportunities where document_id in (select id from sales_documents where org_id=$1 and created_by=$2)",
      [SALES_ORG, SALES_SELLER],
    );
    await db.query(
      "delete from sales_documents where org_id=$1 and created_by=$2",
      [SALES_ORG, SALES_SELLER],
    );
    await db.query("delete from manufacturing_warehouses where id=$1", [
      sharedWarehouseId,
    ]);
    await db.query("delete from manufacturing_items where id=$1", [
      sharedItemId,
    ]);
    await db.query("delete from sales_customers where id=$1", [
      sharedCustomerId,
    ]);
  });

  async function buildChain(upTo: SalesAction): Promise<{
    customerId: string;
    opportunityId?: string;
    quotationId?: string;
    orderId?: string;
    deliveryId?: string;
    invoiceId?: string;
    stockEntryId?: string;
  }> {
    const next = api.via("caddy", salesClientBase);
    const send = (body: unknown) => next.request("POST", SALES_PATH, body);

    if (upTo === "customer") return { customerId: sharedCustomerId };

    const opportunityRes = await send({
      requestId: randomUUID(),
      action: "opportunity",
      orgId: SALES_ORG,
      customerId: sharedCustomerId,
      ownerId: "00000000-0000-4000-8000-000000000001",
      title: "인계 기회 " + randomUUID().slice(0, 8),
    });
    if (opportunityRes.status !== 200) throw new Error("opportunity failed");
    const opportunityId = (opportunityRes.body as { id: string }).id;

    if (upTo === "opportunity" || upTo === "opportunity.update")
      return { customerId: sharedCustomerId, opportunityId };

    const quotationRes = await send({
      requestId: randomUUID(),
      action: "quotation",
      orgId: SALES_ORG,
      sourceId: opportunityId,
      lines: [{ itemId: sharedItemId, quantity: "3", unitPrice: "1000" }],
    });
    if (quotationRes.status !== 200) throw new Error("quotation failed");
    const quotationId = (quotationRes.body as { id: string }).id;
    if (upTo === "quotation")
      return { customerId: sharedCustomerId, opportunityId, quotationId };

    const orderRes = await send({
      requestId: randomUUID(),
      action: "order",
      orgId: SALES_ORG,
      sourceId: quotationId,
    });
    if (orderRes.status !== 200) throw new Error("order failed");
    const orderId = (orderRes.body as { id: string }).id;
    if (upTo === "order")
      return {
        customerId: sharedCustomerId,
        opportunityId,
        quotationId,
        orderId,
      };

    const entryId = randomUUID();
    await db.query(
      "insert into stock_entries(id,org_id,kind) values ($1,$2,'RECEIPT')",
      [entryId, SALES_ORG],
    );
    await db.query(
      "insert into stock_movements(entry_id,item_id,warehouse_id,quantity) values ($1,$2,$3,10)",
      [entryId, sharedItemId, sharedWarehouseId],
    );

    const deliveryRes = await send({
      requestId: randomUUID(),
      action: "delivery",
      orgId: SALES_ORG,
      sourceId: orderId,
      warehouseId: sharedWarehouseId,
    });
    if (deliveryRes.status !== 200) throw new Error("delivery failed");
    const deliveryId = (deliveryRes.body as { id: string }).id;
    if (upTo === "delivery" || upTo === "return")
      return {
        customerId: sharedCustomerId,
        opportunityId,
        quotationId,
        orderId,
        deliveryId,
        stockEntryId: entryId,
      };

    const invoiceRes = await send({
      requestId: randomUUID(),
      action: "invoice",
      orgId: SALES_ORG,
      sourceId: deliveryId,
    });
    if (invoiceRes.status !== 200) throw new Error("invoice failed");
    const invoiceId = (invoiceRes.body as { id: string }).id;
    return {
      customerId: sharedCustomerId,
      opportunityId,
      quotationId,
      orderId,
      deliveryId,
      invoiceId,
      stockEntryId: entryId,
    };
  }

  async function prepareSales(
    action: SalesAction,
    requestId: string,
  ): Promise<{
    path: string;
    body: unknown;
    replay: unknown;
    changed: unknown;
  }> {
    if (action === "customer") {
      const body = salesCommand.parse({
        requestId,
        action: "customer",
        orgId: SALES_ORG,
        code: "HO_CUS_" + randomUUID().slice(0, 6),
        name: "인계 신규 거래처",
      });
      return {
        path: SALES_PATH,
        body,
        replay: body,
        changed: { ...body, name: "변경된 거래처" },
      };
    }

    if (action === "opportunity") {
      const body = salesCommand.parse({
        requestId,
        action: "opportunity",
        orgId: SALES_ORG,
        customerId: sharedCustomerId,
        ownerId: "00000000-0000-4000-8000-000000000001",
        title: "인계 기회 " + randomUUID().slice(0, 8),
      });
      return {
        path: SALES_PATH,
        body,
        replay: body,
        changed: { ...body, title: "변경 제목" },
      };
    }

    if (action === "opportunity.update") {
      const { opportunityId } = await buildChain("opportunity");
      const body = salesCommand.parse({
        requestId,
        action: "opportunity.update",
        orgId: SALES_ORG,
        sourceId: opportunityId!,
        ownerId: "00000000-0000-4000-8000-000000000001",
        stage: "OPEN",
        lossReason: "",
        rowVersion: 1,
      });
      return {
        path: SALES_PATH,
        body,
        replay: body,
        changed: { ...body, stage: "LOST", lossReason: "미선정" },
      };
    }

    if (action === "quotation") {
      const { opportunityId } = await buildChain("opportunity");
      const body = salesCommand.parse({
        requestId,
        action: "quotation",
        orgId: SALES_ORG,
        sourceId: opportunityId!,
        lines: [{ itemId: sharedItemId, quantity: "3", unitPrice: "1000" }],
      });
      return {
        path: SALES_PATH,
        body,
        replay: body,
        changed: {
          ...body,
          lines: [{ itemId: sharedItemId, quantity: "1", unitPrice: "1000" }],
        },
      };
    }

    if (action === "order") {
      const { quotationId } = await buildChain("quotation");
      const body = salesCommand.parse({
        requestId,
        action: "order",
        orgId: SALES_ORG,
        sourceId: quotationId!,
      });
      return {
        path: SALES_PATH,
        body,
        replay: body,
        changed: { ...body, sourceId: randomUUID() },
      };
    }

    if (action === "delivery") {
      const { orderId } = await buildChain("order");
      const entryId = randomUUID();
      await db.query(
        "insert into stock_entries(id,org_id,kind) values ($1,$2,'RECEIPT')",
        [entryId, SALES_ORG],
      );
      await db.query(
        "insert into stock_movements(entry_id,item_id,warehouse_id,quantity) values ($1,$2,$3,10)",
        [entryId, sharedItemId, sharedWarehouseId],
      );
      const body = salesCommand.parse({
        requestId,
        action: "delivery",
        orgId: SALES_ORG,
        sourceId: orderId!,
        warehouseId: sharedWarehouseId,
      });
      return {
        path: SALES_PATH,
        body,
        replay: body,
        changed: { ...body, sourceId: randomUUID() },
      };
    }

    if (action === "invoice") {
      const { deliveryId } = await buildChain("delivery");
      const body = salesCommand.parse({
        requestId,
        action: "invoice",
        orgId: SALES_ORG,
        sourceId: deliveryId!,
      });
      return {
        path: SALES_PATH,
        body,
        replay: body,
        changed: { ...body, sourceId: randomUUID() },
      };
    }

    if (action === "return") {
      const { deliveryId } = await buildChain("return");
      const body = salesCommand.parse({
        requestId,
        action: "return",
        orgId: SALES_ORG,
        sourceId: deliveryId!,
        warehouseId: sharedWarehouseId,
        reason: "인계 반품",
        lines: [{ itemId: sharedItemId, quantity: "1", invoiceId: null }],
      });
      return {
        path: SALES_PATH,
        body,
        replay: body,
        changed: { ...body, reason: "다른 반품 사유" },
      };
    }

    const { invoiceId } = await buildChain("invoice");

    if (action === "taxInvoice.create") {
      const body = salesTaxInvoiceCommand.parse({
        requestId,
        action: "create",
        orgId: SALES_ORG,
        invoiceId: invoiceId!,
        issueDate: "2026-06-01",
        buyer: {
          registrationNo: "1234567890",
          name: "인계 매입처",
          representative: "인계 대표",
          address: "인계시 인계로 1",
        },
      });
      return {
        path: TAX_PATH,
        body,
        replay: body,
        changed: { ...body, issueDate: "2026-06-02" },
      };
    }

    const { rows: taxRows } = await db.query(
      "select id,row_version from sales_tax_invoices where invoice_id=$1 and status='DRAFT' order by created_at limit 1",
      [invoiceId],
    );
    let taxId: string;
    let taxVersion: number;
    if (taxRows.length) {
      taxId = (taxRows[0] as { id: string }).id;
      taxVersion = (taxRows[0] as { row_version: number }).row_version;
    } else {
      const createRes = await api
        .via("caddy", salesClientBase)
        .request("POST", TAX_PATH, {
          requestId: randomUUID(),
          action: "create",
          orgId: SALES_ORG,
          invoiceId: invoiceId!,
          issueDate: "2026-06-01",
          buyer: {
            registrationNo: "1234567890",
            name: "인계 매입처",
            representative: "인계 대표",
            address: "인계시 인계로 1",
          },
        });
      taxId = (createRes.body as { id: string }).id;
      taxVersion = 1;
    }

    if (action === "taxInvoice.amend") {
      await db.query(
        "update sales_tax_invoices set status='ISSUED',row_version=row_version+1 where id=$1 and status='DRAFT'",
        [taxId],
      );
      const body = salesTaxInvoiceCommand.parse({
        requestId,
        action: "amend",
        orgId: SALES_ORG,
        originalId: taxId,
        reason: "CONTRACT_CANCEL",
        issueDate: "2026-07-01",
      });
      return {
        path: TAX_PATH,
        body,
        replay: body,
        changed: { ...body, issueDate: "2026-07-02" },
      };
    }

    if (action === "taxInvoice.issue") {
      const body = salesTaxInvoiceCommand.parse({
        requestId,
        action: "issue",
        orgId: SALES_ORG,
        id: taxId,
        rowVersion: taxVersion,
      });
      return {
        path: TAX_PATH,
        body,
        replay: body,
        changed: { ...body, rowVersion: taxVersion + 100 },
      };
    }

    await db.query(
      "update sales_tax_invoices set status='ISSUED',row_version=row_version+1 where id=$1 and status!='ISSUED'",
      [taxId],
    );
    const { rows: issuedRows } = await db.query(
      "select row_version from sales_tax_invoices where id=$1",
      [taxId],
    );
    const issuedVersion = (issuedRows[0] as { row_version: number })
      .row_version;

    if (action === "taxInvoice.transmit") {
      const body = salesTaxInvoiceCommand.parse({
        requestId,
        action: "transmit",
        orgId: SALES_ORG,
        id: taxId,
        rowVersion: issuedVersion,
        approvalNo: "20260601-10000000-00000001",
      });
      return {
        path: TAX_PATH,
        body,
        replay: body,
        changed: { ...body, approvalNo: "20260601-10000000-00000002" },
      };
    }

    if (action === "taxInvoice.cancel") {
      const { rows: draftRows } = await db.query(
        "select id,row_version from sales_tax_invoices where invoice_id=$1 and status='DRAFT' order by created_at limit 1",
        [invoiceId],
      );
      let draftId: string;
      let draftVersion: number;
      if (draftRows.length) {
        draftId = (draftRows[0] as { id: string }).id;
        draftVersion = (draftRows[0] as { row_version: number }).row_version;
      } else {
        const amendRes = await api
          .via("caddy", salesClientBase)
          .request("POST", TAX_PATH, {
            requestId: randomUUID(),
            action: "amend",
            orgId: SALES_ORG,
            originalId: taxId,
            reason: "CONTRACT_CANCEL",
            issueDate: "2026-08-01",
          });
        draftId = (amendRes.body as { id: string }).id;
        draftVersion = 1;
      }
      const body = salesTaxInvoiceCommand.parse({
        requestId,
        action: "cancel",
        orgId: SALES_ORG,
        id: draftId,
        rowVersion: draftVersion,
      });
      return {
        path: TAX_PATH,
        body,
        replay: body,
        changed: { ...body, rowVersion: draftVersion + 100 },
      };
    }

    throw new Error("unknown action: " + action);
  }

  async function salesEffects(action: SalesAction) {
    const operation = salesOperation(action);
    const { rows } = await db.query(
      `select
         (select count(*) from sales_customers where org_id=$1 and created_by=$2)::int as customers,
         (select count(*) from sales_documents where org_id=$1 and created_by=$2)::int as documents,
         (select count(*) from sales_opportunities opp join sales_documents d on d.id=opp.document_id where d.org_id=$1 and d.created_by=$2)::int as opportunities,
         (select count(*) from sales_returns where org_id=$1 and created_by=$2)::int as returns,
         (select count(*) from sales_tax_invoices ti join sales_documents d on d.id=ti.invoice_id where d.org_id=$1 and d.created_by=$2)::int as "taxInvoices",
         (select count(*) from finance_open_items oi join sales_documents d on d.id=oi.id where d.org_id=$1 and d.created_by=$2)::int as "openItems",
         (select count(*) from command_results where actor_id=$2 and operation=$3)::int as commands,
         (select count(*) from audit_events where actor_id=$2 and action=$3 and outcome='SUCCESS')::int as audits`,
      [SALES_ORG, SALES_SELLER, operation],
    );
    return rows[0] as Record<string, number>;
  }

  async function runSales(action: SalesAction, side: Side, sequential = false) {
    const requestId = sequential ? randomUUID().toUpperCase() : randomUUID();
    const { path, body, replay, changed } = await prepareSales(
      action,
      requestId,
    );
    const before = await salesEffects(action);
    const send = (target: Side, input: unknown) =>
      api.via(target, salesClientBase).request("POST", path, input);
    const [a, b] = sequential
      ? [await send("caddy", body), await send(side, replay)]
      : await Promise.all([send("caddy", body), send(side, body)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(b)).toEqual(orgOutcome(a));
    expect(orgOutcome(await send(side, replay))).toEqual(orgOutcome(a));
    expect(orgOutcome(await send(side, changed))).toEqual({
      status: 409,
      body: commandReused,
    });
    return delta(before, await salesEffects(action));
  }

  const salesActions: SalesAction[] = [
    "customer",
    "opportunity",
    "opportunity.update",
    "quotation",
    "order",
    "delivery",
    "invoice",
    "return",
    "taxInvoice.create",
    "taxInvoice.amend",
    "taxInvoice.issue",
    "taxInvoice.transmit",
    "taxInvoice.cancel",
  ];

  for (const action of salesActions) {
    let baseline: Record<string, number>;
    const operation = salesOperation(action);
    it(`Caddy 단독 ${operation} 명령 해시와 단일 업무 효과`, async () => {
      baseline = await runSales(action, "caddy");
      expect(baseline.commands).toBe(1);
      expect(baseline.audits).toBe(1);
      if (action === "customer") expect(baseline.customers).toBe(1);
      if (action === "opportunity") {
        expect(baseline.documents).toBe(1);
        expect(baseline.opportunities).toBe(1);
      }
      if (
        action === "quotation" ||
        action === "order" ||
        action === "delivery" ||
        action === "invoice"
      )
        expect(baseline.documents).toBe(1);
      if (action === "return") expect(baseline.returns).toBe(1);
      if (action === "taxInvoice.create") expect(baseline.taxInvoices).toBe(1);
      if (action === "invoice") expect(baseline.openItems).toBe(1);
    });
    it.skipIf(!onRust(salesActionPath(action)))(
      `Caddy 대문자 요청 ID를 Rust로 인계하는 ${operation}`,
      async () => {
        expect(await runSales(action, "rust", true)).toEqual(baseline);
      },
    );
    it.skipIf(!onRust(salesActionPath(action)))(
      `Caddy와 Rust 인계 ${operation} 동시 요청 ${ROUNDS}회`,
      async () => {
        for (let i = 0; i < ROUNDS; i++)
          expect(await runSales(action, "rust")).toEqual(baseline);
      },
      120000,
    );
  }
});

describe("생산계획과 로트 요청 ID 인계", () => {
  const PLAN_PATH = "/api/manufacturing/plans";
  const LOT_PATH = "/api/manufacturing/lots";

  const orgId = randomUUID();
  const employeeId = randomUUID();
  let planActor: FactoryUser;

  // 마스터 데이터 (beforeAll에서 채워진다)
  let srcId: string, tgtId: string, bomId: string, materialId: string;

  async function mfgCaddy(body: object) {
    return executeManufacturing(api.via("caddy", planActor.client), {
      ...body,
      orgId,
      requestId: randomUUID(),
    });
  }

  beforeAll(async () => {
    const occupied = await db.query(
      `select 'org' from organizations where id=$1
       union all select 'emp' from employees where id=$2`,
      [orgId, employeeId],
    );
    expect(occupied.rows, "생산계획 인계 시험 키 충돌").toEqual([]);
    await db.query(
      "insert into organizations(id,code,name) values($1,$2,'계획 인계 조직')",
      [orgId, "PCH" + orgId.slice(0, 6).toUpperCase()],
    );
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date) values($1,$2,$3,'계획 인계 담당','2025-01-01')",
      [employeeId, orgId, "PCH" + orgId.slice(0, 6).toUpperCase()],
    );
    planActor = await handoffPayrollUser(
      "api-pch82-manager",
      "PRODUCTION_MANAGER",
      "ORG",
      orgId,
      employeeId,
    );
    const mat = await mfgCaddy({
      action: "item",
      code: "PCH-M",
      name: "계획 소재",
      unit: "EA",
    });
    materialId = mat.id;
    const fg = await mfgCaddy({
      action: "item",
      code: "PCH-FG",
      name: "계획 완제",
      unit: "EA",
    });
    srcId = (
      await mfgCaddy({
        action: "warehouse",
        code: "PCH-S",
        name: "계획 자재 창고",
      })
    ).id;
    tgtId = (
      await mfgCaddy({
        action: "warehouse",
        code: "PCH-T",
        name: "계획 완제 창고",
      })
    ).id;
    bomId = (
      await mfgCaddy({
        action: "bom",
        code: "PCH-B",
        productId: fg.id,
        materials: [{ itemId: mat.id, quantity: "1" }],
      })
    ).id;
  });

  afterAll(async () => {
    await db.query("delete from manufacturing_orders where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_plans where org_id=$1", [orgId]);
    const lots = "select id from inventory_lots where org_id=$1";
    await db.query(
      `delete from inventory_lot_links where source_lot_id in (${lots})`,
      [orgId],
    );
    await db.query(
      `delete from inventory_lot_movements where lot_id in (${lots})`,
      [orgId],
    );
    await db.query(
      `delete from inventory_lot_openings where lot_id in (${lots})`,
      [orgId],
    );
    await db.query("delete from inventory_lots where org_id=$1", [orgId]);
    await db.query("delete from inventory_lot_tracking where org_id=$1", [
      orgId,
    ]);
    await db.query("delete from manufacturing_boms where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_items where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_warehouses where org_id=$1", [
      orgId,
    ]);
    await db.query("delete from command_results where actor_id=$1", [
      planActor.actorId,
    ]);
    await db.query("delete from app_users where id=$1", [planActor.actorId]);
    await db.query("delete from employees where id=$1", [employeeId]);
    await db.query("delete from organizations where id=$1", [orgId]);
    // 로그인 계정은 이 파일의 공통 afterAll에서 api.cleanup()으로 정리한다.
  });

  type PlanAction =
    | "manufacturing.plan.create"
    | "manufacturing.plan.refresh"
    | "manufacturing.plan.convert"
    | "manufacturing.plan.cancel";

  // 각 액션에 필요한 본문과 변경 본문을 준비한다.
  // 체인 액션(refresh/convert/cancel)은 호출마다 새 계획을 만든다.
  async function preparePlan(
    action: PlanAction,
    requestId: string,
  ): Promise<{ body: object; changed: object }> {
    const base = { orgId, requestId };
    if (action === "manufacturing.plan.create") {
      const body = planningCommand.parse({
        ...base,
        action: "create",
        code: "PCH-" + requestId.slice(0, 8),
        sourceId: srcId,
        targetId: tgtId,
        demand: { kind: "MANUAL", lines: [{ bomId, quantity: "1" }] },
      });
      return {
        body,
        changed: {
          ...body,
          demand: { kind: "MANUAL", lines: [{ bomId, quantity: "2" }] },
        },
      };
    }
    // 체인 액션: 새 DRAFT 계획 생성. 전환된 작업지시는 같은 완제품의 입고 예정이 되어
    // 다음 계획의 순소요를 줄이므로 convert는 실행마다 새 완제품 BOM을 쓴다.
    let planBom = bomId;
    if (action === "manufacturing.plan.convert") {
      const product = await mfgCaddy({
        action: "item",
        code: "PCH-C-" + requestId.slice(0, 8),
        name: "전환 완제",
        unit: "EA",
      });
      planBom = (
        await mfgCaddy({
          action: "bom",
          code: "PCH-CB-" + requestId.slice(0, 8),
          productId: product.id,
          materials: [{ itemId: materialId, quantity: "1" }],
        })
      ).id;
    }
    const { id: planId } = z.object({ id: z.uuid() }).parse(
      (
        await api.via("caddy", planActor.client).request("POST", PLAN_PATH, {
          action: "create",
          orgId,
          requestId: randomUUID(),
          code: "PCH-BASE-" + requestId.slice(0, 8),
          sourceId: srcId,
          targetId: tgtId,
          demand: {
            kind: "MANUAL",
            lines: [{ bomId: planBom, quantity: "1" }],
          },
        })
      ).body,
    );
    if (action === "manufacturing.plan.refresh") {
      const body = planningCommand.parse({
        ...base,
        action: "refresh",
        planId,
        rowVersion: 1,
      });
      return { body, changed: { ...body, planId: randomUUID() } };
    }
    if (action === "manufacturing.plan.cancel") {
      const body = planningCommand.parse({
        ...base,
        action: "cancel",
        planId,
        rowVersion: 1,
      });
      return { body, changed: { ...body, planId: randomUUID() } };
    }
    // convert: rowVersion이 1인 DRAFT.
    const body = planningCommand.parse({
      ...base,
      action: "convert",
      planId,
      rowVersion: 1,
    });
    return { body, changed: { ...body, planId: randomUUID() } };
  }

  async function planEffects(action: PlanAction) {
    const { rows } = await db.query(
      `select
         (select count(*) from manufacturing_plans where org_id=$1)::int as plans,
         (select count(*) from manufacturing_orders where org_id=$1)::int as orders,
         (select count(*) from command_results where actor_id=$2 and operation=$3)::int as commands,
         (select count(*) from audit_events where actor_id=$2 and action=$3 and outcome='SUCCESS')::int as audits`,
      [orgId, planActor.actorId, action],
    );
    return rows[0] as Record<string, number>;
  }

  async function runPlan(action: PlanAction, side: Side, sequential: boolean) {
    const requestId = sequential
      ? "A" + randomUUID().slice(1).toUpperCase()
      : randomUUID();
    const { body, changed } = await preparePlan(action, requestId);
    const before = await planEffects(action);
    const send = (target: Side, input: unknown) =>
      api.via(target, planActor.client).request("POST", PLAN_PATH, input);
    const first = send("caddy", body);
    if (sequential) await first;
    const [a, b] = await Promise.all([first, send(side, body)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(b)).toEqual(orgOutcome(a));
    if (sequential) {
      expect(orgOutcome(await send(side, changed))).toEqual({
        status: 409,
        body: commandReused,
      });
    }
    return delta(before, await planEffects(action));
  }

  async function runLot(side: Side, sequential: boolean) {
    const requestId = sequential
      ? "A" + randomUUID().slice(1).toUpperCase()
      : randomUUID();
    const { id: lotItem } = await mfgCaddy({
      action: "item",
      code: "PCH-L-" + requestId.slice(0, 8),
      name: "로트 인계 품목",
      unit: "EA",
    });
    const lotEffects = async () =>
      (
        await db.query(
          `select
         (select count(*) from command_results where actor_id=$1 and operation='manufacturing.lot.open')::int as commands,
         (select count(*) from audit_events where actor_id=$1 and action='manufacturing.lot.open' and outcome='SUCCESS')::int as audits,
         (select count(*) from inventory_lot_tracking where org_id=$2)::int as tracking`,
          [planActor.actorId, orgId],
        )
      ).rows[0] as Record<string, number>;
    const before = await lotEffects();
    const body = inventoryLotCommand.parse({
      action: "open",
      orgId,
      requestId,
      itemId: lotItem,
      reference: "PCH-LOT-" + requestId.slice(0, 8),
      balances: [],
    });
    const changed = {
      ...body,
      reference: "PCH-CHANGED-" + requestId.slice(0, 8),
    };
    const send = (target: Side, input: unknown) =>
      api.via(target, planActor.client).request("POST", LOT_PATH, input);
    const first = send("caddy", body);
    if (sequential) await first;
    const [a, b] = await Promise.all([first, send(side, body)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(b)).toEqual(orgOutcome(a));
    if (sequential) {
      expect(orgOutcome(await send(side, changed))).toEqual({
        status: 409,
        body: commandReused,
      });
    }
    return delta(before, await lotEffects());
  }

  const planActions: PlanAction[] = [
    "manufacturing.plan.create",
    "manufacturing.plan.refresh",
    "manufacturing.plan.convert",
    "manufacturing.plan.cancel",
  ];

  for (const action of planActions) {
    let baseline: Record<string, number>;
    it(`Caddy 단독 ${action} 명령 해시와 단일 업무 효과`, async () => {
      baseline = await runPlan(action, "caddy", false);
      expect(baseline.commands).toBe(1);
      expect(baseline.audits).toBe(1);
      if (action === "manufacturing.plan.create")
        expect(baseline.plans).toBe(1);
      if (action === "manufacturing.plan.convert")
        expect(baseline.orders).toBeGreaterThan(0);
    });
    it.skipIf(!onRust(PLAN_PATH))(
      `Caddy 대문자 요청 ID를 Rust로 인계하는 ${action}`,
      async () => {
        expect(await runPlan(action, "rust", true)).toEqual(baseline);
      },
    );
    it.skipIf(!onRust(PLAN_PATH))(
      `Caddy와 Rust 인계 ${action} 동시 요청 ${ROUNDS}회`,
      async () => {
        for (let i = 0; i < ROUNDS; i++)
          expect(await runPlan(action, "rust", false)).toEqual(baseline);
      },
      120000,
    );
  }

  // lot.open 인계.
  let lotBaseline: Record<string, number>;
  it("Caddy 단독 manufacturing.lot.open 명령 해시와 단일 업무 효과", async () => {
    lotBaseline = await runLot("caddy", false);
    expect(lotBaseline.commands).toBe(1);
    expect(lotBaseline.audits).toBe(1);
    expect(lotBaseline.tracking).toBe(1);
  });
  it.skipIf(!onRust(LOT_PATH))(
    "Caddy 대문자 요청 ID를 Rust로 인계하는 manufacturing.lot.open",
    async () => {
      expect(await runLot("rust", true)).toEqual(lotBaseline);
    },
  );
  it.skipIf(!onRust(LOT_PATH))(
    `Caddy와 Rust 인계 manufacturing.lot.open 동시 요청 ${ROUNDS}회`,
    async () => {
      for (let i = 0; i < ROUNDS; i++)
        expect(await runLot("rust", false)).toEqual(lotBaseline);
    },
    120000,
  );
});

describe("부적합 요청 ID 인계", () => {
  const NC_PATH = "/api/manufacturing/nonconformances";
  const orgId = randomUUID();
  const employeeId = randomUUID();
  const code = "NCH" + orgId.slice(0, 6).toUpperCase();
  let ncActor: FactoryUser;
  let raw: string,
    source: string,
    target: string,
    quarantine: string,
    standardId: string,
    inspectionId: string;
  let seq = 0;

  async function mfgCaddy(body: object) {
    return executeManufacturing(api.via("caddy", ncActor.client), {
      ...body,
      orgId,
      requestId: randomUUID(),
    });
  }
  async function ncCaddy(body: object) {
    const res = await api
      .via("caddy", ncActor.client)
      .request("POST", NC_PATH, { ...body, orgId, requestId: randomUUID() });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return z.object({ id: z.uuid() }).passthrough().parse(res.body);
  }

  beforeAll(async () => {
    const occupied = await db.query(
      `select 'org' from organizations where id=$1 or code=$3
       union all select 'emp' from employees where id=$2`,
      [orgId, employeeId, code],
    );
    expect(occupied.rows, "부적합 인계 시험 키 충돌").toEqual([]);
    await db.query(
      "insert into organizations(id,code,name) values($1,$2,'부적합 인계 조직')",
      [orgId, code],
    );
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date) values($1,$2,$3,'부적합 인계 담당','2025-01-01')",
      [employeeId, orgId, code],
    );
    ncActor = await handoffPayrollUser(
      "api-nch82-manager",
      "PRODUCTION_MANAGER",
      "ORG",
      orgId,
      employeeId,
    );
    raw = (
      await mfgCaddy({
        action: "item",
        code: "NCH-M",
        name: "인계 소재",
        unit: "EA",
      })
    ).id;
    const product = (
      await mfgCaddy({
        action: "item",
        code: "NCH-FG",
        name: "인계 완제",
        unit: "EA",
      })
    ).id;
    source = (
      await mfgCaddy({
        action: "warehouse",
        code: "NCH-S",
        name: "인계 소재 창고",
      })
    ).id;
    target = (
      await mfgCaddy({
        action: "warehouse",
        code: "NCH-T",
        name: "인계 완제 창고",
      })
    ).id;
    quarantine = (
      await mfgCaddy({
        action: "warehouse",
        code: "NCH-Q",
        name: "인계 격리 창고",
        quarantine: true,
      })
    ).id;
    await mfgCaddy({
      action: "movement",
      kind: "RECEIPT",
      itemId: raw,
      targetId: source,
      quantity: "300",
    });
    const bom = await mfgCaddy({
      action: "bom",
      code: "NCH-B",
      productId: product,
      materials: [{ itemId: raw, quantity: "1" }],
    });
    const order = await mfgCaddy({
      action: "workOrder",
      code: "NCH-WO",
      bomId: bom.id,
      sourceId: source,
      targetId: target,
      quantity: "200",
    });
    const production = await mfgCaddy({
      action: "production",
      orderId: order.id,
      quantity: "200",
      rowVersion: 1,
    });
    standardId = (
      await mfgCaddy({
        action: "qualityStandard",
        code: "NCH-QC",
        itemId: product,
        checks: [{ code: "V", name: "외관", kind: "VISUAL" }],
      })
    ).id;
    inspectionId = (
      await mfgCaddy({
        action: "inspection",
        entryId: production.id,
        standardId,
        readings: [{ code: "V", value: "FAIL", note: "인계 불량" }],
      })
    ).id;
  });

  afterAll(async () => {
    const entries = "select id from stock_entries where org_id=$1";
    await db.query("delete from manufacturing_dispositions where org_id=$1", [
      orgId,
    ]);
    await db.query(
      "delete from manufacturing_nonconformances where org_id=$1",
      [orgId],
    );
    await db.query(
      `delete from manufacturing_inspections where entry_id in (${entries})`,
      [orgId],
    );
    await db.query(
      `delete from stock_movements where entry_id in (${entries})`,
      [orgId],
    );
    await db.query("delete from stock_entries where org_id=$1", [orgId]);
    await db.query(
      "delete from manufacturing_job_cards where order_id in (select id from manufacturing_orders where org_id=$1)",
      [orgId],
    );
    await db.query("delete from manufacturing_orders where org_id=$1", [orgId]);
    await db.query(
      "delete from manufacturing_quality_standards where org_id=$1",
      [orgId],
    );
    await db.query("delete from manufacturing_boms where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_items where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_warehouses where org_id=$1", [
      orgId,
    ]);
    await db.query("delete from command_results where actor_id=$1", [
      ncActor.actorId,
    ]);
    await db.query("delete from app_users where id=$1", [ncActor.actorId]);
    await db.query("delete from employees where id=$1", [employeeId]);
    await db.query("delete from organizations where id=$1", [orgId]);
    // 로그인 계정은 이 파일의 공통 afterAll에서 api.cleanup()으로 정리한다.
  });

  type NcAction = "create" | "rework" | "reinspect" | "scrap" | "release";

  // 처리 명령은 실행마다 Caddy로 새 격리 수량을 만들고, 재검사는 재작업까지 준비한다.
  async function prepare(action: NcAction, requestId: string) {
    const base = { orgId, requestId };
    const held = {
      action: "create",
      inspectionId,
      warehouseId: target,
      quarantineWarehouseId: quarantine,
      quantity: "1",
    };
    if (action === "create") {
      const body = nonconformanceCommand.parse({
        ...base,
        ...held,
        code: "NCH-C-" + ++seq,
        reason: "인계 격리",
      });
      return { body, changed: { ...body, reason: "변경 격리" } };
    }
    const { id: nonconformanceId } = await ncCaddy({
      ...held,
      code: "NCH-H-" + ++seq,
      reason: "인계 준비",
    });
    const disposition = {
      ...base,
      nonconformanceId,
      rowVersion: 1,
      quantity: "1",
    };
    if (action === "reinspect") {
      const { id: dispositionId } = await ncCaddy({
        action: "rework",
        nonconformanceId,
        rowVersion: 1,
        quantity: "1",
        reason: "인계 재작업",
        code: "NCH-RW-" + ++seq,
        components: [],
      });
      const body = nonconformanceCommand.parse({
        ...base,
        action: "reinspect",
        dispositionId,
        rowVersion: 1,
        standardId,
        readings: [{ code: "V", value: "PASS", note: "" }],
      });
      return {
        body,
        changed: {
          ...body,
          readings: [{ code: "V", value: "FAIL", note: "변경" }],
        },
      };
    }
    const body = nonconformanceCommand.parse(
      action === "rework"
        ? {
            ...disposition,
            action,
            reason: "인계 재작업",
            code: "NCH-RW-" + ++seq,
            components: [],
          }
        : { ...disposition, action, reason: "인계 " + action },
    );
    return { body, changed: { ...body, reason: "변경 처리" } };
  }

  async function effects(operation: string) {
    const { rows } = await db.query(
      `select
         (select count(*) from manufacturing_nonconformances where org_id=$1)::int as nonconformances,
         (select count(*) from manufacturing_dispositions where org_id=$1)::int as dispositions,
         (select count(*) from stock_entries where org_id=$1)::int as entries,
         (select count(*) from command_results where actor_id=$2 and operation=$3)::int as commands,
         (select count(*) from audit_events where actor_id=$2 and action=$3 and outcome='SUCCESS')::int as audits`,
      [orgId, ncActor.actorId, operation],
    );
    return rows[0] as Record<string, number>;
  }

  async function runNc(action: NcAction, side: Side, sequential: boolean) {
    const requestId = sequential
      ? "A" + randomUUID().slice(1).toUpperCase()
      : randomUUID();
    const operation = "manufacturing.nonconformance." + action;
    const { body, changed } = await prepare(action, requestId);
    const before = await effects(operation);
    const post = (to: Side, input: unknown) =>
      api.via(to, ncActor.client).request("POST", NC_PATH, input);
    const first = post("caddy", body);
    if (sequential) await first;
    const [a, b] = await Promise.all([first, post(side, body)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(b)).toEqual(orgOutcome(a));
    if (sequential) {
      expect(orgOutcome(await post(side, changed))).toEqual({
        status: 409,
        body: commandReused,
      });
    }
    return delta(before, await effects(operation));
  }

  for (const action of [
    "create",
    "rework",
    "reinspect",
    "scrap",
    "release",
  ] as const) {
    let baseline: Record<string, number>;
    it(`Caddy 단독 manufacturing.nonconformance.${action} 명령 해시와 단일 업무 효과`, async () => {
      baseline = await runNc(action, "caddy", false);
      expect(baseline).toMatchObject({ commands: 1, audits: 1, entries: 1 });
    });
    it.skipIf(!onRust(NC_PATH))(
      `Caddy 대문자 요청 ID를 Rust로 인계하는 manufacturing.nonconformance.${action}`,
      async () => {
        expect(await runNc(action, "rust", true)).toEqual(baseline);
      },
    );
    it.skipIf(!onRust(NC_PATH))(
      `Caddy와 Rust 인계 manufacturing.nonconformance.${action} 동시 요청 ${ROUNDS}회`,
      async () => {
        for (let i = 0; i < ROUNDS; i++)
          expect(await runNc(action, "rust", false)).toEqual(baseline);
      },
      120000,
    );
  }
});

describe("외주 요청 ID 인계", () => {
  const SC_PATH = "/api/subcontract";
  const orgId = randomUUID();
  const employeeId = randomUUID();
  const supplierId = randomUUID();
  const code = "SCH" + orgId.slice(0, 6).toUpperCase();
  let scActor: FactoryUser;
  let bomId: string, sourceId: string, targetId: string;

  async function mfgCaddy(body: object) {
    return executeManufacturing(api.via("caddy", scActor.client), {
      ...body,
      orgId,
      requestId: randomUUID(),
    });
  }
  async function scCaddy(body: object) {
    const res = await api
      .via("caddy", scActor.client)
      .request("POST", SC_PATH, { ...body, orgId, requestId: randomUUID() });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return z
      .object({ id: z.uuid(), number: z.string() })
      .strict()
      .parse(res.body);
  }

  beforeAll(async () => {
    const occupied = await db.query(
      `select 'org' from organizations where id=$1 or code=$3
       union all select 'emp' from employees where id=$2
       union all select 'sup' from purchase_suppliers where id=$4 or code='SCH82-SUP'`,
      [orgId, employeeId, code, supplierId],
    );
    expect(occupied.rows, "외주 인계 시험 키 충돌").toEqual([]);
    await db.query(
      "insert into organizations(id,code,name) values($1,$2,'외주 인계 조직')",
      [orgId, code],
    );
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date) values($1,$2,$3,'외주 인계 담당','2025-01-01')",
      [employeeId, orgId, code],
    );
    await db.query(
      "insert into purchase_suppliers(id,code,name) values($1,'SCH82-SUP','외주 인계 공급사')",
      [supplierId],
    );
    scActor = await handoffPayrollUser(
      "api-sch82-manager",
      "PRODUCTION_MANAGER",
      "ORG",
      orgId,
      employeeId,
    );
    const raw = (
      await mfgCaddy({
        action: "item",
        code: "SCH-M",
        name: "인계 소재",
        unit: "EA",
      })
    ).id;
    const product = (
      await mfgCaddy({
        action: "item",
        code: "SCH-FG",
        name: "인계 완제",
        unit: "EA",
      })
    ).id;
    sourceId = (
      await mfgCaddy({
        action: "warehouse",
        code: "SCH-S",
        name: "인계 소재 창고",
      })
    ).id;
    targetId = (
      await mfgCaddy({
        action: "warehouse",
        code: "SCH-T",
        name: "인계 완제 창고",
      })
    ).id;
    await mfgCaddy({
      action: "movement",
      kind: "RECEIPT",
      itemId: raw,
      targetId: sourceId,
      quantity: "1000",
    });
    bomId = (
      await mfgCaddy({
        action: "bom",
        code: "SCH-B",
        productId: product,
        materials: [{ itemId: raw, quantity: "1" }],
      })
    ).id;
  });

  afterAll(async () => {
    const orders = "select id from subcontract_orders where org_id=$1";
    await db.query(
      `delete from subcontract_operations where order_id in (${orders})`,
      [orgId],
    );
    await db.query("delete from subcontract_orders where org_id=$1", [orgId]);
    const entries = "select id from stock_entries where org_id=$1";
    await db.query(
      `delete from stock_movements where entry_id in (${entries})`,
      [orgId],
    );
    await db.query("delete from stock_entries where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_boms where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_items where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_warehouses where org_id=$1", [
      orgId,
    ]);
    await db.query("delete from command_results where actor_id=$1", [
      scActor.actorId,
    ]);
    await db.query("delete from app_users where id=$1", [scActor.actorId]);
    await db.query("delete from employees where id=$1", [employeeId]);
    await db.query("delete from purchase_suppliers where id=$1", [supplierId]);
    await db.query("delete from organizations where id=$1", [orgId]);
    // 로그인 계정은 이 파일의 공통 afterAll에서 api.cleanup()으로 정리한다.
  });

  type ScAction = "order" | "send" | "receive";
  const orderBody = () => ({
    action: "order",
    quantity: "2",
    supplierId,
    bomId,
    sourceId,
    targetId,
  });

  // 지급과 입고는 실행마다 Caddy로 새 발주(입고는 지급까지)를 만든다.
  async function prepare(action: ScAction, requestId: string) {
    const base = { orgId, requestId };
    if (action === "order") {
      const body = subcontractCommand.parse({ ...base, ...orderBody() });
      return { body, changed: { ...body, quantity: "3" } };
    }
    const { id: orderId } = await scCaddy(orderBody());
    let rowVersion = 1;
    if (action === "receive") {
      await scCaddy({ action: "send", orderId, rowVersion, quantity: "2" });
      rowVersion = 2;
    }
    const body = subcontractCommand.parse({
      ...base,
      action,
      orderId,
      rowVersion,
      quantity: "1",
    });
    return { body, changed: { ...body, quantity: "2" } };
  }

  async function effects(operation: string) {
    const { rows } = await db.query(
      `select
         (select count(*) from subcontract_orders where org_id=$1)::int as orders,
         (select count(*) from subcontract_operations o join subcontract_orders s on s.id=o.order_id where s.org_id=$1)::int as operations,
         (select count(*) from stock_entries where org_id=$1)::int as entries,
         (select count(*) from command_results where actor_id=$2 and operation=$3)::int as commands,
         (select count(*) from audit_events where actor_id=$2 and action=$3 and outcome='SUCCESS')::int as audits`,
      [orgId, scActor.actorId, operation],
    );
    return rows[0] as Record<string, number>;
  }

  async function runSc(action: ScAction, side: Side, sequential: boolean) {
    const requestId = sequential
      ? "A" + randomUUID().slice(1).toUpperCase()
      : randomUUID();
    const operation = "subcontract." + action;
    const { body, changed } = await prepare(action, requestId);
    const before = await effects(operation);
    const post = (to: Side, input: unknown) =>
      api.via(to, scActor.client).request("POST", SC_PATH, input);
    const first = post("caddy", body);
    if (sequential) await first;
    const [a, b] = await Promise.all([first, post(side, body)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(orgOutcome(b)).toEqual(orgOutcome(a));
    if (sequential) {
      expect(orgOutcome(await post(side, changed))).toEqual({
        status: 409,
        body: commandReused,
      });
    }
    return delta(before, await effects(operation));
  }

  for (const action of ["order", "send", "receive"] as const) {
    let baseline: Record<string, number>;
    it(`Caddy 단독 subcontract.${action} 명령 해시와 단일 업무 효과`, async () => {
      baseline = await runSc(action, "caddy", false);
      expect(baseline).toMatchObject({ commands: 1, audits: 1 });
    });
    it.skipIf(!onRust(SC_PATH))(
      `Caddy 대문자 요청 ID를 Rust로 인계하는 subcontract.${action}`,
      async () => {
        expect(await runSc(action, "rust", true)).toEqual(baseline);
      },
    );
    it.skipIf(!onRust(SC_PATH))(
      `Caddy와 Rust 인계 subcontract.${action} 동시 요청 ${ROUNDS}회`,
      async () => {
        for (let i = 0; i < ROUNDS; i++)
          expect(await runSc(action, "rust", false)).toEqual(baseline);
      },
      120000,
    );
  }
});
