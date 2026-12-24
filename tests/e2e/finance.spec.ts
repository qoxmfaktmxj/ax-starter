import { randomInt } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";
import { expectBlueButton } from "./ledger-button";

test("재무 담당자가 차대변 전표를 전기하고 원장/시산표에 반영한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInWithPassword(page, "finance-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/finance");
  await expect(page.getByRole("heading", { name: "재무회계" })).toBeVisible();
  await page.getByRole("button", { name: "계정과목", exact: true }).click();

  const suffix = String(randomInt(100000000, 1000000000));
  const codes = ["8" + suffix, "9" + suffix];
  const names = ["검사 현금 " + suffix, "검사 자본 " + suffix];
  for (const [index, code] of codes.entries()) {
    await page.getByRole("button", { name: "새 계정과목" }).click();
    const accountCode = page.getByLabel("계정코드", { exact: true });
    await accountCode.fill(code);
    await page.getByLabel("계정명", { exact: true }).fill(names[index]);
    const category = page.getByRole("combobox", { name: "분류", exact: true });
    await category.selectOption(index === 0 ? "ASSET" : "EQUITY");
    const save = page.getByRole("button", { name: "저장", exact: true });
    if (index === 0) {
      const panel = page.getByRole("region", { name: "계정과목 등록" });
      const panelBounds = (await panel.boundingBox())!;
      const inputBounds = (await accountCode.boundingBox())!;
      expect(inputBounds.x - panelBounds.x).toBeGreaterThanOrEqual(12);
      expect(
        panelBounds.x + panelBounds.width - inputBounds.x - inputBounds.width,
      ).toBeGreaterThanOrEqual(12);
      for (const control of [accountCode, category, save]) {
        await expect(control).toHaveCSS("height", "32px");
      }
      await expectBlueButton(save);
      await save.hover();
      await expectBlueButton(save);
    }
    await save.click();
    await expect(page.getByText("계정과목을 저장했습니다.")).toBeVisible();
    const accountList = page.getByRole("region", { name: "계정과목 목록" });
    const codeButton = page.getByRole("button", {
      name: code,
      exact: true,
    });
    const accountButton = accountList.locator(codeButton);
    await expect(accountButton).toBeVisible();
    if (index === 0) {
      await expect(page.locator("html")).toHaveAttribute(
        "data-density",
        "compact",
      );
      const accountRow = accountList
        .getByRole("row")
        .filter({ has: codeButton });
      await expect(accountRow).toHaveCSS("height", "28px");
      await expect(accountButton).toHaveCSS("height", "24px");
    }
  }

  const description = "검사 전표 " + suffix;
  await page.getByRole("button", { name: "전표", exact: true }).click();
  const line1 = page.getByRole("group", { name: "분개 1" });
  const line2 = page.getByRole("group", { name: "분개 2" });
  await page.getByLabel("적요").fill(description);
  await line1
    .getByRole("combobox", { name: "계정과목" })
    .selectOption({ label: codes[0] + " " + names[0] });
  await line1.getByLabel("차변 (원)").fill("129000");
  await line2
    .getByRole("combobox", { name: "계정과목" })
    .selectOption({ label: codes[1] + " " + names[1] });
  await line2.getByLabel("대변 (원)").fill("129000");
  await page.getByRole("button", { name: "초안 저장", exact: true }).click();
  await page.getByRole("button", { name: "전기", exact: true }).click();
  await expect(page.getByText("전표를 원장에 전기했습니다.")).toBeVisible();

  await page.getByRole("button", { name: "원장/시산표", exact: true }).click();
  const ledger = page.getByRole("region", { name: "총계정원장 (원)" });
  const trial = page.getByRole("region", { name: "합계잔액시산표 (원)" });
  await page
    .getByRole("combobox", { name: "원장 계정" })
    .selectOption({ label: codes[0] + " " + names[0] });
  await page.getByRole("button", { name: "조회", exact: true }).click();
  await expect(
    ledger.getByRole("row").filter({ hasText: description }),
  ).toHaveCount(1);
  await expect(
    trial.getByRole("row").filter({ hasText: names[1] }),
  ).toContainText("129,000");
  await page.getByRole("button", { name: "재무제표", exact: true }).click();
  await expect(
    page
      .getByRole("region", { name: "재무상태표 (원)" })
      .getByText(names[1], { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "손익계산서 (원)" }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole("region", { name: "재무상태표 (원)" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.body.scrollWidth),
  ).toBeLessThanOrEqual(390);
  // 열이 많은 표는 화면을 넓히지 않고 표 안에서 옆으로 민다.
  await page.getByRole("button", { name: "원장/시산표", exact: true }).click();
  await expect(trial.getByRole("row").nth(1)).toBeVisible();
  expect(
    await page.evaluate(() => document.body.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test("조직 담당자는 재무 화면 및 API를 사용할 수 없다", async ({ page }) => {
  await signInWithPassword(page, "org-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/finance");
  await expect(
    page.getByText("이 업무에 접근할 권한이 없습니다.", { exact: true }),
  ).toBeVisible();
  expect((await page.request.get("/api/finance")).status()).toBe(403);
});
