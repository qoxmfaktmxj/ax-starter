import { expect, test } from "@playwright/test";
import { signInToEmployees } from "./login";

test.beforeEach(async ({ page }) => {
  await signInToEmployees(page, "hr-admin");
  await page.getByRole("button", { name: "일괄편집" }).click();
  await expect(
    page.getByRole("gridcell", { name: "E001", exact: true }),
  ).toBeVisible();
});

test("일괄편집 재조회에 실패하면 이전 행을 편집할 수 없고 같은 조건으로 재조회할 수 있다", async ({
  page,
}) => {
  const search = page.getByRole("form", { name: "사원 검색" });
  const submit = search.getByRole("button", { name: "조회", exact: true });
  await search.getByLabel("사번", { exact: true }).fill("E002");
  await page.route(
    "**/api/employees/query",
    (route) =>
      route.fulfill({ status: 503, json: { message: "가상 조회 실패" } }),
    { times: 1 },
  );
  await submit.click();
  const failure = page.getByRole("alert").filter({ hasText: "가상 조회 실패" });
  await expect(failure).toBeVisible();
  await expect(
    page.getByRole("gridcell", { name: "E001", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "추가", exact: true }),
  ).toBeDisabled();
  await expect(page.getByText(/조회 조건에 맞는 사원이 없습니다/)).toHaveCount(
    0,
  );
  await submit.click();
  await expect(
    page.getByRole("gridcell", { name: "E002", exact: true }),
  ).toBeVisible();
  await expect(failure).toHaveCount(0);
  await expect(page.getByText("전체 1건")).toBeVisible();
});

test("서울 자정 직후 새 사원의 입사일 기본값은 서울 날짜다", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-23T15:30:00Z"));
  await page.getByRole("button", { name: "추가", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "사원 추가" });
  await dialog.getByLabel("사번", { exact: true }).fill("QA-NEW-DATE");
  await dialog.getByLabel("이름", { exact: true }).fill("가상 입사일");
  await dialog.getByRole("button", { name: "확인", exact: true }).click();
  await expect(
    page
      .getByRole("row")
      .filter({ hasText: "QA-NEW-DATE" })
      .locator('[col-id="hireDate"]'),
  ).toHaveText("2026-12-24");
});
