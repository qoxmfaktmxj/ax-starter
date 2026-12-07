import { expect, test } from "@playwright/test";
import { signInToEmployees } from "./login";

test("조회 표는 넓을 때 이름을 고정하고 긴 금액과 편집 열을 구분한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInToEmployees(page, "hr-admin");
  const grid = page.getByRole("grid");
  const row = grid.getByRole("row").filter({ hasText: "E001" });
  await row.getByRole("gridcell", { name: "E001", exact: true }).click();
  await expect(page.locator(".detailCard")).toContainText("E001");
  const name = row.getByRole("gridcell", { name: "가상사원01", exact: true });
  await expect(name).toHaveClass(/ag-cell-last-left-pinned/);
  const x = await name.evaluate((el) => el.getBoundingClientRect().left);
  const horizontal = page.locator(".ag-body-horizontal-scroll-viewport");
  await horizontal.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  await expect
    .poll(() => horizontal.evaluate((el) => el.scrollLeft))
    .toBeGreaterThan(0);
  expect(Math.abs((await name.boundingBox())!.x - x)).toBeLessThanOrEqual(1);
  const salary = row.locator('[col-id="monthlySalary"]');
  await expect(salary).toHaveText("9,999,999,999,999,999.99");
  expect(
    await salary.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  const body = page.locator(".ag-grid-viewport");
  const footer = page.locator(".ag-paging-panel");
  expect(
    (await body.boundingBox())!.y + (await body.boundingBox())!.height,
  ).toBeLessThanOrEqual((await footer.boundingBox())!.y + 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await horizontal.evaluate((el) => {
    el.scrollLeft = 0;
  });
  await expect(name).not.toHaveClass(/ag-cell-last-left-pinned/);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "일괄편집", exact: true }).click();
  await expect(
    grid
      .getByRole("columnheader", { name: "이름", exact: true })
      .locator(".gridEditableHeading"),
  ).toBeVisible();
  await expect(
    grid
      .getByRole("columnheader", { name: "사번", exact: true })
      .locator(".gridEditableHeading"),
  ).toHaveCount(0);
});
