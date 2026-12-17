import { afterAll, beforeAll, expect } from "vitest";
import { z } from "zod";
import { assetCommand } from "../../../packages/contracts/assets";
import {
  financeAccountTypes,
  financeMoney,
} from "../../../packages/contracts/finance";
import { documentNumber } from "../../../packages/core/document-number";
import { api, type Client, db } from "../harness";
import { timeRequest } from "../time-fixtures";
import { expectCommand } from "./finance";

const id = z.uuid();
const date = z.iso.date();
const view = z.strictObject({
  today: date,
  page: z.int(),
  hasNext: z.boolean(),
  accounts: z.array(
    z.strictObject({
      id,
      code: z.string(),
      name: z.string(),
      type: z.enum(financeAccountTypes),
      active: z.boolean(),
      isBank: z.boolean(),
      rowVersion: z.int(),
    }),
  ),
  classes: z.array(
    z.strictObject({
      id,
      code: z.string(),
      name: z.string(),
      months: z.int(),
      assetAccount: id,
      expenseAccount: id,
      accumulatedAccount: id,
    }),
  ),
  charges: z.array(
    z.strictObject({
      id,
      assetId: id,
      period: z.int(),
      date,
      amount: financeMoney,
      journalId: id.nullable(),
    }),
  ),
  assets: z.array(
    z.strictObject({
      id,
      code: z.string(),
      name: z.string(),
      classId: id,
      className: z.string(),
      acquired: date,
      available: date,
      cost: financeMoney,
      residual: financeMoney,
      months: z.int(),
      posted: z.int(),
      bookValue: financeMoney,
      nextDate: date.nullable(),
      acquisitionJournalId: id,
      disposal: z
        .strictObject({
          assetId: id,
          kind: z.enum(["SALE", "SCRAP"]),
          date,
          proceeds: financeMoney,
          vatAmount: financeMoney,
          carryingValue: financeMoney,
          gainLoss: z.string().regex(/^-?\d+$/),
          reference: z.string(),
          journalId: id,
          journalNo: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
});
const actorOrg = "11111111-1111-4111-8111-111111111111";
export const invalid = { status: 422, code: "VALIDATION" };
export const denied = { status: 403, code: "FORBIDDEN" };
export const vatCode = "9973000007";
export function assetRequest(
  client: Client,
  suffix: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  return timeRequest(
    process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", client) : client,
    "/api/assets" + suffix,
    body,
    headers,
  );
}
export async function assetView(client: Client, page?: string) {
  const result = view.parse(
    await assetRequest(client, page === undefined ? "" : "?page=" + page),
  );
  for (const { id, disposal } of result.assets) {
    if (!disposal) continue;
    expect(disposal.assetId).toBe(id);
    const { rows } = await db.query(
      "select sequence from finance_journals where id=$1",
      [disposal.journalId],
    );
    expect(disposal.journalNo).toBe(
      documentNumber("journal", rows[0].sequence),
    );
  }
  return result;
}
export async function writeAsset(client: Client, body: unknown, race?: string) {
  const raw = await assetRequest(
    client,
    "",
    body,
    race ? { "x-ax-test-race": race } : undefined,
  );
  if (assetCommand.parse(body).type === "dispose")
    return z.strictObject({ id, journalId: id }).parse(raw);
  return z.strictObject({ id }).parse(raw);
}
export async function checkAssetCommand(
  actor: string,
  input: unknown,
  result: { id: string },
) {
  const parsed = assetCommand.parse(input);
  await expectCommand(actor, "assets." + parsed.type, parsed, result, [
    parsed.type,
  ]);
  if (parsed.type === "acquire" || parsed.type === "depreciate") {
    const events = await db.query(
      `select changed_fields from audit_events where actor_id=$1 and action='finance.source.post'
        and outcome='SUCCESS' and subject_ids=jsonb_build_array($2::text)`,
      [actor, result.id],
    );
    expect(events.rows).toEqual([{ changed_fields: ["ledger"] }]);
  }
}

export function assetFixture(tag: "assets" | "disposal") {
  const users = {} as Record<
    "manager" | "second",
    { actor: string; client: Client }
  >;
  const ids: string[] = [];
  const accountIds: string[] = [];
  let accounts: z.infer<typeof view>["accounts"];
  const keys = ["manager", "second"] as const;
  const names = keys.map((key) => "api-" + tag + "-" + key);
  beforeAll(async () => {
    const { rows } = await db.query(
      `select username from "user" where username=any($1) or email=any($2)
        union all select subject from app_users where issuer='local-password' and subject=any($1)
        union all select code from asset_classes where code=$3
        union all select code from fixed_assets where code like $4
        union all select code from finance_accounts where code=$5
        union all select month from finance_periods where month=any($6)`,
      [
        names,
        names.map((name) => name + "@password.example.invalid"),
        tag === "assets" ? "C-API73" : "DIS-API73",
        "API73-%",
        vatCode,
        tag === "assets"
          ? ["2025-01", "2025-02", "2025-03"]
          : ["2007-03", "2007-04", "2007-05", "2007-06"],
      ],
    );
    expect(rows, "이미 사용 중인 자산 테스트 키 또는 회계 기간").toEqual([]);
    for (const [i, key] of keys.entries()) {
      const username = names[i];
      const client = await api.createUser({
        username,
        orgId: actorOrg,
        role: "FINANCE_MANAGER",
        dataScope: tag === "assets" && key === "second" ? "ORG" : "ALL",
      });
      const actor = (
        await db.query(
          "select id from app_users where issuer='local-password' and subject=$1",
          [username],
        )
      ).rows[0].id as string;
      users[key] = { actor, client };
      ids.push(actor);
    }
    accounts = (await assetView(users.manager.client, "1")).accounts;
  });
  afterAll(async () => {
    await db.query("delete from finance_periods where reviewed_by=any($1)", [
      ids,
    ]);
    await cleanupAssetRows(ids);
    await db.query("delete from finance_accounts where id=any($1)", [
      accountIds,
    ]);
    await api.cleanup();
  });
  const acct = (code: string) => accounts.find((row) => row.code === code)!.id;
  return { users, acct, accountIds };
}

// 전달받은 시험 전용 계정의 성공한 자산 명령으로 생성된 행만 정리한다.
export async function cleanupAssetRows(ids: string[]) {
  const classes = (
    await db.query(
      "select result->>'id' as id from command_results where actor_id=any($1) and operation='assets.class'",
      [ids],
    )
  ).rows.map((row) => row.id);
  const assets = (
    await db.query(
      `select id,acquisition_journal_id from fixed_assets where class_id=any($1) and id in
        (select (result->>'id')::uuid from command_results where actor_id=any($2) and operation='assets.acquire')`,
      [classes, ids],
    )
  ).rows;
  const assetIds = assets.map((row) => row.id);
  const charges = await db.query(
    "delete from asset_charges where asset_id=any($1) returning journal_id",
    [assetIds],
  );
  const disposals = await db.query(
    "delete from asset_disposals where asset_id=any($1) returning journal_id",
    [assetIds],
  );
  const journals = [
    ...assets.map((row) => row.acquisition_journal_id),
    ...[...charges.rows, ...disposals.rows]
      .map((row) => row.journal_id)
      .filter(Boolean),
  ];
  await db.query("delete from fixed_assets where id=any($1)", [assetIds]);
  await db.query("delete from asset_classes where id=any($1)", [classes]);
  await db.query(
    "delete from finance_ledger_entries where journal_id=any($1)",
    [journals],
  );
  await db.query("delete from finance_journals where id=any($1)", [journals]);
  await db.query("delete from command_results where actor_id=any($1)", [ids]);
}
