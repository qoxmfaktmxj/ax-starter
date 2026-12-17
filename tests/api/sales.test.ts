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

it("영업 기회 상태와 담당자를 한 번만 변경하고 이전 버전의 덮어쓰기를 막는다", async () => {
  const client = target(await api.as("sales-manager"));
  const ownerId = "00000000-0000-4000-8000-000000000001";
  const nextOwner = "00000000-0000-4000-8000-000000000002";
  const keys: string[] = [];
  const key = () => {
    const id = randomUUID();
    keys.push(id);
    return id;
  };
  const send = (body: unknown) => request(client, root, body);
  try {
    const customer = z.object({ id: z.uuid() }).parse(
      await send({
        action: "customer",
        requestId: key(),
        orgId: org,
        code: "API84_OPP",
        name: "기회 시험 거래처",
      }),
    );
    const create = {
      action: "opportunity",
      requestId: key(),
      orgId: org,
      customerId: customer.id,
      ownerId,
      title: " 신규 제안 ",
    };
    const saved = z
      .strictObject({
        id: z.uuid(),
        number: z.string().regex(/^OPP-[0-9]{8,}$/),
      })
      .parse(await send(create));
    await expectCommand(
      seller,
      "sales.opportunity",
      create.requestId,
      salesCommand.parse(create),
      saved,
    );
    const change = {
      action: "opportunity.update",
      requestId: key(),
      orgId: org,
      sourceId: saved.id,
      ownerId: nextOwner,
      rowVersion: 1,
      stage: "LOST",
      lossReason: " 기간 종료 ",
    };
    await expect(send({ ...change, lossReason: " " })).rejects.toMatchObject(
      invalid,
    );
    expect(await Promise.all([send(change), send(change)])).toEqual([
      saved,
      saved,
    ]);
    await expectCommand(
      seller,
      "sales.opportunity.update",
      change.requestId,
      salesCommand.parse(change),
      saved,
    );
    await expect(
      send({ ...change, lossReason: "다른 사유" }),
    ).rejects.toMatchObject(reused);
    await expect(send({ ...change, requestId: key() })).rejects.toMatchObject({
      status: 409,
      code: "VERSION_CONFLICT",
    });
    const { rows } = await db.query(
      "select owner_id,stage,loss_reason,row_version from sales_opportunities where document_id=$1",
      [saved.id],
    );
    expect(rows).toEqual([
      {
        owner_id: nextOwner,
        stage: "LOST",
        loss_reason: "기간 종료",
        row_version: 2,
      },
    ]);
  } finally {
    const { rows } = await db.query(
      "delete from command_results where actor_id=$1 and operation=any($2) and idempotency_key=any($3) returning operation,result->>'id' as id",
      [
        seller,
        ["sales.customer", "sales.opportunity", "sales.opportunity.update"],
        keys,
      ],
    );
    const ids = (operation: string) =>
      rows.filter((r) => r.operation === operation).map((r) => r.id);
    await db.query(
      "delete from sales_opportunities where document_id=any($1)",
      [ids("sales.opportunity")],
    );
    await db.query(
      "delete from sales_documents where created_by=$1 and id=any($2)",
      [seller, ids("sales.opportunity")],
    );
    await db.query(
      "delete from sales_customers where created_by=$1 and id=any($2)",
      [seller, ids("sales.customer")],
    );
  }
});

it("종료된 기회를 견적할 수 없고 유효 견적은 한 번만 주문으로 전환한다", async () => {
  const client = target(await api.as("sales-manager"));
  const customerId = randomUUID(),
    sourceId = randomUUID(),
    itemId = randomUUID();
  const keys: string[] = [];
  function key() {
    const id = randomUUID();
    keys.push(id);
    return id;
  }
  const command = (input: unknown) => request(client, root, input);
  await db.query(
    "insert into sales_customers (id,org_id,code,name,created_by) values ($1,$2,'API84_QUOTE','가상 견적처',$3)",
    [customerId, org, seller],
  );
  try {
    await db.query(
      "insert into manufacturing_items(id,org_id,code,name,unit) values ($1,$2,'API84_ITEM','견적 품목','EA')",
      [itemId, org],
    );
    await db.query(
      "insert into sales_documents(id,org_id,kind,customer_id,customer_name,title,lines,total,created_by) values ($1,$2,'opportunity',$3,'가상 견적처','검사 기회','[]',0,$4)",
      [sourceId, org, customerId, seller],
    );
    await db.query(
      "insert into sales_opportunities(document_id,owner_id,stage,loss_reason) values ($1,$2,'LOST','미선정')",
      [sourceId, "00000000-0000-4000-8000-000000000001"],
    );
    const quote = {
      requestId: key(),
      action: "quotation",
      orgId: org,
      sourceId,
      lines: [{ itemId, quantity: "3", unitPrice: "1200" }],
    };
    await expect(command(quote)).rejects.toMatchObject({ status: 409 });
    await db.query(
      "update sales_opportunities set stage='OPEN',loss_reason='' where document_id=$1",
      [sourceId],
    );
    const input = { ...quote, requestId: key() };
    const result = z
      .strictObject({
        id: z.uuid(),
        number: z.string().regex(/^QT-[0-9]{8,}$/),
      })
      .parse(await command(input));
    await expectCommand(
      seller,
      "sales.quotation",
      input.requestId,
      salesCommand.parse(input),
      result,
    );
    await expect(
      command({
        action: "invoice",
        orgId: org,
        requestId: key(),
        sourceId: result.id,
      }),
    ).rejects.toMatchObject(missing);
    const order = {
      action: "order",
      orgId: org,
      requestId: key(),
      sourceId: result.id,
    };
    const first = z
      .strictObject({
        id: z.uuid(),
        number: z.string().regex(/^SO-[0-9]{8,}$/),
      })
      .parse(await command(order));
    expect(await command(order)).toEqual(first);
    await expect(command({ ...order, requestId: key() })).rejects.toMatchObject(
      { status: 409 },
    );
    await expectCommand(
      seller,
      "sales.order",
      order.requestId,
      salesCommand.parse(order),
      first,
    );
    const { rows } = await db.query(
      "select id,total::text from sales_documents where source_id=$1",
      [result.id],
    );
    expect(rows).toEqual([{ id: first.id, total: "3600" }]);
  } finally {
    const { rows } = await db.query(
      "delete from command_results where actor_id=$1 and idempotency_key=any($2) returning result->>'id' as id",
      [seller, keys],
    );
    await db.query("delete from sales_opportunities where document_id=$1", [
      sourceId,
    ]);
    await db.query(
      "delete from sales_documents where created_by=$1 and id=any($2)",
      [seller, [sourceId, ...rows.map((r) => r.id)]],
    );
    await db.query("delete from manufacturing_items where id=$1", [itemId]);
    await db.query("delete from sales_customers where id=$1", [customerId]);
  }
});
