import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { AssetView } from "../../packages/contracts/assets";
import type { FinanceReports } from "../../packages/contracts/finance";
import { signInWithPassword } from "./login";

test("매각과 폐기를 화면에서 전기하고 처분손익과 원장 차대변을 확인한다", async ({
  page,
}) => {
  const tag = randomUUID().slice(0, 8);
  const disposalDate = "2025-02-10";
  await signInWithPassword(page, "finance-manager");
  await expect(page).toHaveURL("/");
  const workspace = await page.request.get("/api/assets");
  expect(workspace.ok()).toBe(true);
  const data: AssetView = await workspace.json();
  const account = (code: string) =>
    data.accounts.find((row) => row.code === code)!.id;
  const headers = { Origin: new URL(page.url()).origin };
  const vatCode =
    BigInt("0x" + tag)
      .toString()
      .padStart(10, "0") + "08";
  const vatResponse = await page.request.post("/api/finance/accounts", {
    headers,
    data: {
      requestId: randomUUID(),
      code: vatCode,
      name: "가상 부가세 예수금",
      type: "LIABILITY",
      active: true,
    },
  });
  expect(vatResponse.ok(), await vatResponse.text()).toBe(true);
  const { id: vatAccount } = (await vatResponse.json()) as { id: string };
  const cls = await page.request.post("/api/assets", {
    headers,
    data: {
      type: "class",
      requestId: randomUUID(),
      code: "DIS" + tag,
      name: "가상 장비분류 " + tag,
      months: 2,
      assetAccount: account("1500"),
      expenseAccount: account("5200"),
      accumulatedAccount: account("1510"),
    },
  });
  expect(cls.ok(), await cls.text()).toBe(true);
  const { id: classId } = (await cls.json()) as { id: string };
  await page.goto("/assets");

  for (const type of ["SALE", "SCRAP"] as const) {
    const code = type + tag;
    const name =
      (type === "SALE" ? "가상 매각 장비 " : "가상 폐기 장비 ") + tag;
    await page.getByRole("button", { name: "자산 취득", exact: true }).click();
    await page.getByLabel("코드", { exact: true }).fill(code);
    await page.getByLabel("이름", { exact: true }).fill(name);
    await page
      .getByRole("combobox", { name: "자산분류", exact: true })
      .selectOption(classId);
    await page.getByLabel("취득일", { exact: true }).fill("2025-01-01");
    await page.getByLabel("사용 시작일", { exact: true }).fill("2025-01-01");
    await page.getByLabel("취득가액").fill("100000");
    await page.getByLabel("잔존가액").fill("10000");
    await page
      .getByRole("combobox", { name: "지급 계정", exact: true })
      .selectOption(account("1010"));
    await page.getByRole("button", { name: "취득 전기", exact: true }).click();
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText("100,000");
    await page.getByRole("button", { name, exact: true }).click();
    const detail = page.getByRole("region", {
      name: "감가상각 이력",
      exact: true,
    });
    await detail
      .getByRole("button", { name: "2025-01-31 상각 전기", exact: true })
      .click();
    await expect(detail).toContainText("45,000");
    await expect(row).toContainText("55,000");

    await detail
      .getByRole("button", { name: "매각/폐기", exact: true })
      .click();
    const form = page.getByRole("form", { name: "자산 처분", exact: true });
    await form
      .getByRole("combobox", { name: "처분 유형", exact: true })
      .selectOption(type);
    await form.getByLabel("처분일", { exact: true }).fill(disposalDate);
    await form
      .getByLabel("처분 근거", { exact: true })
      .fill("가상 처분 증빙 " + code);
    if (type === "SALE") {
      await form.getByLabel("처분 대금(원)", { exact: true }).fill("70000");
      await form.getByLabel("매각 부가세(원)", { exact: true }).fill("7000");
      await form
        .getByRole("combobox", { name: "매각 부가세 계정", exact: true })
        .selectOption(vatAccount);
      await form
        .getByRole("combobox", { name: "대금 입금 계정", exact: true })
        .selectOption(account("1010"));
      await form
        .getByRole("combobox", { name: "처분이익 계정", exact: true })
        .selectOption(account("4100"));
      await expect(form).toContainText("15,000");
      await expect(form).toContainText("총 입금액(원) 77,000");
    } else {
      await expect(
        form.getByLabel("처분 대금(원)", { exact: true }),
      ).toHaveCount(0);
      await form
        .getByRole("combobox", { name: "처분손실 계정", exact: true })
        .selectOption(account("5300"));
      await expect(form).toContainText("-55,000");
    }
    await form
      .getByRole("button", { name: "처분 전표 전기", exact: true })
      .click();
    const history = page.getByRole("region", {
      name: "처분 이력",
      exact: true,
    });
    await expect(history).toContainText(
      type === "SALE" ? "매각 완료" : "폐기 완료",
    );
    await expect(history).toContainText("55,000");
    await expect(history).toContainText(/JV-[0-9]+/);
    if (type === "SALE") {
      await expect(history).toContainText("70,000");
      await expect(history.getByText("7,000", { exact: true })).toBeVisible();
    }
    await expect(history).toContainText(type === "SALE" ? "15,000" : "-55,000");
    await expect(detail.getByRole("button", { name: /상각 전기/ })).toHaveCount(
      0,
    );
  }

  const report = await page.request.get(
    "/api/finance/reports?" +
      new URLSearchParams({ from: disposalDate, to: disposalDate }),
  );
  expect(report.ok()).toBe(true);
  const { ledger }: FinanceReports = await report.json();
  for (const type of ["SALE", "SCRAP"] as const) {
    const rows = ledger.filter((row) =>
      row.description.startsWith(type + tag + " / "),
    );
    expect(rows).toHaveLength(type === "SALE" ? 5 : 3);
    expect(
      rows.map(({ accountCode, debit, credit }) => ({
        accountCode,
        debit,
        credit,
      })),
    ).toEqual(
      expect.arrayContaining([
        { accountCode: "1500", debit: "0", credit: "100000" },
        { accountCode: "1510", debit: "45000", credit: "0" },
        ...(type === "SALE"
          ? [
              { accountCode: "1010", debit: "77000", credit: "0" },
              { accountCode: "4100", debit: "0", credit: "15000" },
              { accountCode: vatCode, debit: "0", credit: "7000" },
            ]
          : [{ accountCode: "5300", debit: "55000", credit: "0" }]),
      ]),
    );
    expect(
      rows.reduce(
        (sum, row) => sum + BigInt(row.debit) - BigInt(row.credit),
        0n,
      ),
    ).toBe(0n);
  }
});
