import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { Pool } from "pg";
import type { InventoryValuationSnapshot } from "../../packages/contracts/inventory-valuation";
import { signInWithPassword } from "./login";

function isolatedDatabase() {
  const source = process.env.E2E_DATABASE_URL ?? process.env.DATABASE_URL;
  if (process.env.APP_PROFILE !== "test" || !source)
    throw new Error("재고 평가 검사는 test 프로필의 ax_e2e DB가 필요합니다.");
  const url = new URL(source);
  const explicit = Boolean(process.env.E2E_DATABASE_URL);
  if (
    !explicit &&
    url.hostname === "test-db" &&
    url.pathname === "/ax_integration"
  )
    url.pathname = "/ax_e2e";
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !(explicit
      ? ["test-db", "127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      : url.hostname === "test-db") ||
    url.pathname !== "/ax_e2e" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "재고 평가 검사의 DB는 허용된 격리 경로 E2E_DATABASE_URL로 지정하세요.",
    );
  return new Pool({
    connectionString: url.href,
    max: 1,
    statement_timeout: 5000,
  });
}

async function restoreFixture(
  pool: Pool,
  orgId: string,
  originalOrg: string | null,
  accounts: string[],
  openingJournal: string | undefined,
) {
  await pool.query(
    "update app_users set org_id = $2 where org_id = $1 and issuer = 'local-password' and subject = 'production-manager'",
    [orgId, originalOrg],
  );
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query<{ journal_id: string | null }>(
      "delete from inventory_valuation_movements where org_id = $1 returning journal_id",
      [orgId],
    );
    const journals = [
      ...new Set(
        [openingJournal, ...rows.map((row) => row.journal_id)].filter(Boolean),
      ),
    ];
    for (const name of [
      "inventory_valuation_openings",
      "inventory_valuation_balances",
      "inventory_valuation_settings",
    ]) {
      await client.query(`delete from ${name} where org_id = $1`, [orgId]);
    }
    await client.query(
      "delete from stock_movements using stock_entries where stock_movements.entry_id = stock_entries.id and stock_entries.org_id = $1",
      [orgId],
    );
    for (const name of [
      "stock_entries",
      "manufacturing_items",
      "manufacturing_warehouses",
    ]) {
      await client.query(`delete from ${name} where org_id = $1`, [orgId]);
    }
    await client.query(
      "delete from finance_ledger_entries where journal_id = any($1::uuid[])",
      [journals],
    );
    await client.query(
      "delete from finance_journals where id = any($1::uuid[])",
      [journals],
    );
    await client.query(
      "delete from finance_accounts where id = any($1::uuid[])",
      [accounts],
    );
    await client.query("delete from organizations where id = $1", [orgId]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

test("재무 관리자가 재고 평가를 개시하고 생산 담당이 근거 단가로 입고한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const db = isolatedDatabase();
  const orgId = randomUUID();
  const suffix = orgId.slice(0, 7);
  const newAccounts: string[] = [];
  let originalOrg: string | null = null;
  let openingJournal: string | undefined;
  const producerContext = await browser.newContext({ baseURL });
  const producer = await producerContext.newPage();
  async function post<T>(
    actor: Page,
    url: string,
    payload: object,
  ): Promise<T> {
    const response = await actor.request.post(url, {
      headers: { Origin: baseURL! },
      data: { ...payload, requestId: randomUUID() },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  }
  try {
    const producerBinding = await db.query<{
      id: string;
      org_id: string | null;
    }>(
      "select id, org_id from app_users where issuer = 'local-password' and subject = 'production-manager' and role_code = 'PRODUCTION_MANAGER'",
    );
    expect(producerBinding.rowCount).toBe(1);
    originalOrg = producerBinding.rows[0].org_id;
    await db.query(
      "insert into organizations (id, code, name) values ($1, $2, $3)",
      [orgId, "QA-VAL-" + suffix, "가상 평가 조직 " + suffix],
    );
    await db.query("update app_users set org_id = $1 where id = $2", [
      orgId,
      producerBinding.rows[0].id,
    ]);
    await signInWithPassword(page, "finance-manager");
    await expect(page).toHaveURL("/");
    await signInWithPassword(producer, "production-manager");
    await expect(producer).toHaveURL("/");
    const productionWorkspace =
      await producer.request.get("/api/manufacturing");
    expect(productionWorkspace.ok()).toBe(true);
    expect((await productionWorkspace.json()).orgId).toBe(orgId);
    const valuationPath = "/api/manufacturing/valuation?orgId=" + orgId;
    expect((await producer.request.get(valuationPath)).status()).toBe(403);
    const before: InventoryValuationSnapshot = await (
      await page.request.get(valuationPath)
    ).json();
    expect(before.active).toBe(false);
    expect(before.balances).toEqual([]);
    const { id: itemId } = await post<{ id: string }>(
      producer,
      "/api/manufacturing",
      {
        action: "item",
        orgId,
        code: "VAL-" + suffix,
        name: "가상 평가 품목",
        unit: "EA",
      },
    );
    const { id: warehouseId } = await post<{ id: string }>(
      producer,
      "/api/manufacturing",
      {
        action: "warehouse",
        orgId,
        code: "VAL-W-" + suffix,
        name: "가상 평가 창고",
      },
    );
    await post(producer, "/api/manufacturing", {
      action: "movement",
      orgId,
      kind: "RECEIPT",
      itemId,
      targetId: warehouseId,
      quantity: "2",
    });
    const accountChart = [
      ["ASSET", "가상 전용 재고"],
      ["LIABILITY", "가상 미청구"],
      ["EXPENSE", "가상 매출원가"],
      ["EXPENSE", "가상 재고조정"],
      ["EXPENSE", "가상 가격차이"],
      ["EQUITY", "가상 개시 자본"],
    ];
    for (const [index, [type, name]] of accountChart.entries()) {
      const code =
        "97" + Number.parseInt(suffix, 16).toString().padStart(9, "0") + index;
      const account = await post<{ id: string }>(
        page,
        "/api/finance/accounts",
        { code, type, name, active: true },
      );
      newAccounts.push(account.id);
    }
    const postingDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Seoul",
    }).format(new Date(Date.now() - 86400000));
    const journal = await post<{ id: string; rowVersion: number }>(
      page,
      "/api/finance/journals",
      {
        postingDate,
        description: "가상 개시 장부",
        lines: [
          { accountId: newAccounts[0], debit: "100", credit: "0" },
          { accountId: newAccounts[5], debit: "0", credit: "100" },
        ],
      },
    );
    openingJournal = journal.id;
    await post(page, "/api/finance/post", {
      id: journal.id,
      rowVersion: journal.rowVersion,
    });

    await page.goto("/inventory-valuation");
    const active = page.getByRole("region", { name: "재고 평가 상태" });
    await expect(active).toContainText("재고 평가 개시 전");
    const organization = page.getByRole("combobox", { name: "조직" });
    if ((await organization.inputValue()) !== orgId)
      await organization.selectOption(orgId);
    await page
      .getByRole("combobox", { name: "재고 자산 계정" })
      .selectOption(newAccounts[0]);
    await page
      .getByRole("combobox", { name: "미청구 입고 계정" })
      .selectOption(newAccounts[1]);
    await page
      .getByRole("combobox", { name: "매출원가 계정" })
      .selectOption(newAccounts[2]);
    await page
      .getByRole("combobox", { name: "재고 조정 계정" })
      .selectOption(newAccounts[3]);
    await page
      .getByRole("combobox", { name: "구매 가격차이 계정" })
      .selectOption(newAccounts[4]);
    await page
      .getByRole("textbox", { name: "개시 평가 근거", exact: true })
      .fill("QA-기존 실사 장부");
    const amount = page.getByRole("textbox", {
      name: /개시 장부가.*가상 평가 품목/,
    });
    await amount.fill("99");
    await expect(
      page.getByRole("button", { name: "재고 평가 개시 확정" }),
    ).toBeDisabled();
    await amount.fill("100");
    await page
      .getByRole("combobox", { name: "개시 증빙 전표" })
      .selectOption(journal.id);
    await page.getByRole("button", { name: "재고 평가 개시 확정" }).click();
    await expect(active).toContainText("QA-기존 실사 장부");
    await expect(active).toContainText("100");

    await producer.goto("/manufacturing");
    await expect(
      producer.getByText("재고 평가 적용 중", { exact: true }),
    ).toBeVisible();
    await producer
      .getByRole("button", { name: "재고 입출고/이동", exact: true })
      .click();
    const form = producer.getByRole("group", { name: "재고 입출고/이동" });
    await form.getByRole("combobox", { name: "품목" }).selectOption(itemId);
    await form
      .getByRole("combobox", { name: "도착 창고" })
      .selectOption(warehouseId);
    await form.getByRole("textbox", { name: "수량", exact: true }).fill("3");
    await form.getByRole("textbox", { name: "입고 평가 단가(원)" }).fill("80");
    await form
      .getByRole("textbox", { name: "입고 평가 근거", exact: true })
      .fill("QA-입고 증빙");
    await form
      .getByRole("button", { name: "재고 입출고/이동", exact: true })
      .click();
    await expect(
      producer.getByRole("status").filter({ hasText: "저장했습니다." }),
    ).toBeVisible();
    await page.getByRole("button", { name: "새로고침", exact: true }).click();
    await expect(active).toContainText("340");
    const after: InventoryValuationSnapshot = await (
      await page.request.get(valuationPath)
    ).json();
    expect(after.balances.find((row) => row.itemId === itemId)).toMatchObject({
      quantity: expect.stringMatching(/^5(?:\.0+)?$/),
      amount: "340",
      unitCost: expect.stringMatching(/^68(?:\.0+)?$/),
    });
    expect(
      after.entries.find((row) => row.reference === "QA-입고 증빙"),
    ).toMatchObject({ journalId: expect.any(String), amount: "240" });
  } finally {
    try {
      await producerContext.close();
      await restoreFixture(db, orgId, originalOrg, newAccounts, openingJournal);
    } finally {
      await db.end();
    }
  }
});
