import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect } from "vitest";
import { z } from "zod";
import {
  financeAccountTypes,
  financeLine,
  financeMonth,
} from "../../../packages/contracts/finance";
import { api, db, type Client } from "../harness";
import { timeRequest } from "../time-fixtures";

const own = new Set([
  "",
  "/accounts",
  "/journals",
  "/post",
  "/reports",
  "/periods",
  "/periods/close",
]);
export function request(
  c: Client,
  suffix: string,
  body?: unknown,
  race?: string,
) {
  const direct =
    process.env.AX_RECORD_SIDE === "rust" && own.has(suffix.split("?")[0]);
  return timeRequest(
    direct ? api.via("rust", c) : c,
    "/api/finance" + suffix,
    body,
    race ? { "x-ax-test-race": race } : undefined,
  );
}
const id = z.uuid();
const amount = z.string().regex(/^-?(0|[1-9]\d*)$/);
const number = z.string().regex(/^JV-\d{8,}$/);
const rowVersion = z.int().positive();
const identity = {
  id,
  code: z.string(),
  name: z.string(),
  type: z.enum(financeAccountTypes),
};
const account = z.strictObject({
  ...identity,
  active: z.boolean(),
  isBank: z.boolean(),
  rowVersion,
});
const journal = z.strictObject({
  id,
  number,
  postingDate: z.iso.date(),
  description: z.string(),
  lines: z.array(financeLine.strict()),
  status: z.enum(["DRAFT", "POSTED"]),
  rowVersion,
});
const workspace = z.strictObject({
  accounts: z.array(account.extend({ inventoryControlled: z.boolean() })),
  journals: z.array(journal),
  hasNext: z.boolean(),
});
const amounts = z.strictObject({
  openingDebit: amount,
  openingCredit: amount,
  debit: amount,
  credit: amount,
  closingDebit: amount,
  closingCredit: amount,
});
const group = z.strictObject({
  accounts: z.array(
    z.strictObject({ id, code: z.string(), name: z.string(), balance: amount }),
  ),
  total: amount,
});
const reports = z.strictObject({
  ledger: z.array(
    financeLine
      .extend({
        id,
        number,
        postingDate: z.iso.date(),
        description: z.string(),
        accountCode: z.string(),
        accountName: z.string(),
      })
      .strict(),
  ),
  trial: z.array(amounts.extend(identity)),
  totals: amounts,
  hasNext: z.boolean(),
  statements: z.strictObject({
    groups: z.record(z.enum(financeAccountTypes), group),
    priorEarnings: amount,
    periodEarnings: amount,
    totalEquity: amount,
    liabilitiesAndEquity: amount,
    difference: amount,
  }),
});
const evidence = z.strictObject({
  journalCount: z.int(),
  ledgerCount: z.int(),
  debit: amount,
  credit: amount,
  accounts: z.array(
    z.strictObject({ code: z.string(), debit: amount, credit: amount }),
  ),
});
const period = z.strictObject({
  month: financeMonth,
  status: z.enum(["OPEN", "REVIEWED", "CLOSED"]),
  draftCount: z.int(),
  current: evidence,
  reviewed: evidence.nullable(),
  reviewedBy: z.string().nullable(),
  reviewedAt: z.iso.datetime().nullable(),
  closedBy: z.string().nullable(),
  closedAt: z.iso.datetime().nullable(),
  rowVersion: rowVersion.nullable(),
  canClose: z.boolean(),
});
const periodResult = z.strictObject({ id, rowVersion });
export const financeWorkspace = async (c: Client, page: string) =>
  workspace.parse(await request(c, "?page=" + page));
export const saveFinanceAccount = async (c: Client, body: unknown) =>
  account.parse(await request(c, "/accounts", body));
export const saveFinanceJournal = async (c: Client, body: unknown) =>
  journal.parse(await request(c, "/journals", body));
export const postFinanceJournal = async (
  c: Client,
  body: unknown,
  race?: string,
) => journal.parse(await request(c, "/post", body, race));
export const financeReports = async (
  c: Client,
  filter: Record<string, string>,
) => reports.parse(await request(c, "/reports?" + new URLSearchParams(filter)));
export const readFinancePeriod = async (c: Client, month: string) =>
  period.parse(await request(c, "/periods?month=" + month));
export const reviewFinancePeriod = async (c: Client, body: unknown) =>
  periodResult.parse(await request(c, "/periods", body));
export const closeFinancePeriod = async (
  c: Client,
  body: unknown,
  race?: string,
) => periodResult.parse(await request(c, "/periods/close", body, race));

export const reused = {
  status: 409,
  code: "IDEMPOTENCY_KEY_REUSED",
  message: "같은 요청 ID의 내용이 다릅니다.",
};
export function expectInvalid(
  promise: Promise<unknown>,
  schema: z.ZodType,
  input: unknown,
) {
  const parsed = schema.safeParse(input);
  if (parsed.success) throw Error("계약 위반 입력이 필요합니다.");
  return expect(promise).rejects.toMatchObject({
    status: 422,
    body: {
      code: "VALIDATION",
      message: "입력값을 확인하세요",
      details: parsed.error.flatten(),
      issues: parsed.error.issues.map(({ path, message }) => ({
        path,
        message,
      })),
    },
  });
}

export async function expectCommand(
  actor: string,
  op: string,
  input: { requestId: string },
  result: { id: string },
  fields: string[],
  count = 1,
) {
  const { rows } = await db.query(
    "select payload_hash,result from command_results where actor_id=$1 and operation=$2 and idempotency_key=$3",
    [actor, op, input.requestId],
  );
  expect(rows).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(input))
        .digest("hex"),
      result,
    },
  ]);
  const events = await db.query(
    "select changed_fields from audit_events where actor_id=$1 and action=$2 and subject_ids=jsonb_build_array($3::text) and outcome='SUCCESS'",
    [actor, op, result.id],
  );
  expect(events.rows).toEqual(
    Array.from({ length: count }, () => ({ changed_fields: fields })),
  );
}

export function financeFixture(tag: "fin" | "period") {
  const org = randomUUID(),
    person = randomUUID();
  const accounts: string[] = [],
    journals: string[] = [];
  const roles = {
    reviewer: ["FINANCE_MANAGER", "ALL"],
    closer: ["PLATFORM_ADMIN", "ALL"],
    limited: ["FINANCE_MANAGER", "ORG"],
    outside: tag === "fin" ? ["ORG_MANAGER", "ORG"] : ["HR_ADMIN", "ALL"],
  };
  const users = {} as Record<
    keyof typeof roles,
    { client: Client; actor: string; username: string }
  >;
  const keys = Object.keys(roles) as (keyof typeof roles)[];
  const names = keys.map((k) => "api-" + tag + "-" + k);
  const code = "API" + tag.toUpperCase();
  let created = false;
  beforeAll(async () => {
    const occupied = await db.query(
      `select 'user' from "user" where username=any($1) or email=any($2)
       union all select 'actor' from app_users where issuer='local-password' and subject=any($1)
       union all select 'org' from organizations where code=$3 or id=$4
       union all select 'employee' from employees where employee_no=$3 or id=$5
       union all select 'month' from finance_periods where month=any($6)
       union all select 'journal' from finance_journals where to_char(posting_date,'YYYY-MM')=any($6)
       union all select 'account' from finance_accounts where code=any($7)`,
      [
        names,
        names.map((n) => n + "@password.example.invalid"),
        code,
        org,
        person,
        tag === "fin"
          ? ["2094-03", "2094-04", "2095-04"]
          : ["2089-04", "2089-05", "2089-06", "2089-07"],
        tag === "fin" ? ["99710011", "99710012", "99710025"] : [],
      ],
    );
    expect(occupied.rows, "회계 시험 키가 이미 사용 중입니다.").toEqual([]);
    await db.query(
      "insert into organizations(id,code,name) values($1,$2,'회계 검사 조직')",
      [org, code],
    );
    created = true;
    await db.query(
      "insert into employees(id,employee_no,name,org_id,hire_date) values ($1,$2,'회계 검사 사원',$3,'2020-01-01')",
      [person, code, org],
    );
    for (const [i, key] of keys.entries()) {
      const username = names[i];
      const [role, dataScope] = roles[key];
      const client = await api.createUser({
        username,
        orgId: org,
        role,
        dataScope,
      });
      const { rows } = await db.query(
        "select id from app_users where issuer='local-password' and subject=$1",
        [username],
      );
      users[key] = { client, actor: rows[0].id, username };
    }
    const seeded = await db.query(
      `insert into finance_accounts(code,name,type) values
       ('1010','검사 예금','ASSET'),('1100','검사 채권','ASSET'),('2100','검사 채무','LIABILITY'),('4100','검사 매출','INCOME')
       on conflict(code) do nothing returning id`,
    );
    accounts.push(...seeded.rows.map((row) => row.id));
  });

  afterAll(async () => {
    if (!created) return;
    const actors = Object.values(users).map((user) => user.actor);
    await db.query("delete from finance_periods where reviewed_by=any($1)", [
      actors,
    ]);
    await db.query("delete from finance_settlements where id=any($1)", [
      journals,
    ]);
    await db.query("delete from finance_open_items where id=any($1)", [
      journals,
    ]);
    await db.query(
      "delete from finance_ledger_entries where journal_id=any($1)",
      [journals],
    );
    await db.query("delete from finance_journals where id=any($1)", [journals]);
    await db.query("delete from finance_accounts where id=any($1)", [accounts]);
    await db.query("delete from command_results where actor_id=any($1)", [
      actors,
    ]);
    await api.cleanup();
    await db.query("delete from employees where id=$1 and org_id=$2", [
      person,
      org,
    ]);
    await db.query("delete from organizations where id=$1", [org]);
  });
  return { users, org, person, accounts, journals };
}

export async function accountId(code: string): Promise<string> {
  const { rows } = await db.query(
    "select id from finance_accounts where code=$1",
    [code],
  );
  expect(rows).toHaveLength(1);
  return rows[0].id;
}
