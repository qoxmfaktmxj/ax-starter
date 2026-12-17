import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import { salesCommand } from "../../packages/contracts/sales";
import { api, db, type Client } from "./harness";
import {
  request,
  expectCommand,
  denied,
  invalid,
  missing,
  reused,
  org,
} from "./approval-fixtures";

const root = "/api/sales";
const seller = "b39fe2e5-d523-4a11-95e0-d748e089de03";
const target = (client: Client) =>
  process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", client) : client;
it("판매와 세금계산서는 출처와 본문 형식을 먼저 검사하고 로그인 후 입력을 검증한다", async () => {
  const anon = target(api.anonymous());
  const manager = target(await api.as("sales-manager"));
  for (const path of [root, root + "/tax-invoices"]) {
    await expect(
      request(
        anon,
        path,
        {},
        { origin: "https://invalid.example", "content-type": "text/plain" },
      ),
    ).rejects.toMatchObject(denied);
    await expect(
      request(anon, path, {}, { "content-type": "text/plain" }),
    ).rejects.toMatchObject(invalid);
    await expect(request(anon, path, {})).rejects.toMatchObject({
      status: 401,
    });
    await expect(request(manager, path, {})).rejects.toMatchObject(invalid);
  }
  for (const path of [root, root + "/returns", root + "/tax-invoices"]) {
    await expect(request(anon, path)).rejects.toMatchObject({ status: 401 });
  }
  await expect(
    request(manager, root + "/returns?orgId=bad&deliveryId=bad"),
  ).rejects.toMatchObject({
    ...invalid,
    issues: [{ path: ["orgId"] }, { path: ["deliveryId"] }],
  });
});

it("거래처 생성의 코드 정규화, 범위, 동시 재생과 감사 기록을 확인한다", async () => {
  const client = target(await api.as("sales-manager"));
  const payload = {
    action: "customer",
    requestId: randomUUID(),
    orgId: org,
    code: " api84_customer ",
    name: " 가상 거래처 ",
  };
  const parsed = salesCommand.parse(payload);
  const save = async (body: unknown) =>
    z
      .strictObject({ id: z.uuid(), number: z.literal("API84_CUSTOMER") })
      .parse(await request(client, root, body));
  const ids = [payload.requestId, randomUUID()];
  try {
    await expect(
      save({
        ...payload,
        orgId: "22222222-2222-4222-8222-222222222222",
        requestId: ids[1],
      }),
    ).rejects.toMatchObject(missing);
    const [first, replay] = await Promise.all([save(payload), save(payload)]);
    expect(first).toEqual(replay);
    expect(await save(parsed)).toEqual(first);
    await expect(
      save({ ...payload, name: "다른 거래처" }),
    ).rejects.toMatchObject(reused);
    await expectCommand(
      seller,
      "sales.customer",
      payload.requestId,
      parsed,
      first,
    );
    expect(
      (
        await db.query(
          "select id, name from sales_customers where org_id=$1 and code=$2",
          [org, first.number],
        )
      ).rows,
    ).toEqual([{ id: first.id, name: "가상 거래처" }]);
  } finally {
    const { rows } = await db.query(
      "delete from command_results where actor_id=$1 and operation='sales.customer' and idempotency_key=any($2) returning result->>'id' as id",
      [seller, ids],
    );
    await db.query(
      "delete from sales_customers where created_by=$1 and id=any($2)",
      [seller, rows.map((r) => r.id)],
    );
  }
});
