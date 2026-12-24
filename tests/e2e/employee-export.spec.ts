import { expect, test, type Page } from "@playwright/test";
import ExcelJS from "exceljs";
import { signInToEmployees } from "./login";

function excelButton(page: Page) {
  return page
    .getByRole("group", { name: "목록 내보내기" })
    .getByRole("button", { name: "Excel" });
}

test("조직 담당자가 선택한 사원의 Excel 명부를 월 급여 없이 내려받는다", async ({
  page,
}) => {
  await signInToEmployees(page, "org-manager");
  await page
    .getByRole("row")
    .filter({ hasText: "E001" })
    .getByRole("checkbox")
    .click();
  await page
    .getByRole("group", { name: "선택 행 내보내기" })
    .getByRole("button", { name: /Excel/ })
    .click();
  const link = page.getByRole("link", { name: "출력물 다운로드" });
  await expect(link).toBeVisible({ timeout: 30_000 });
  const response = await page.request.get((await link.getAttribute("href"))!);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-disposition"]).toBe(
    'attachment; filename="employee-list.xlsx"',
  );
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Uint8Array.from(await response.body()).buffer);
  const sheet = workbook.getWorksheet("사원명부")!;
  expect(sheet.rowCount).toBe(2);
  expect(sheet.getCell("A2").value).toBe("E001");
  expect(sheet.getCell("G1").value).toBe("이메일");
  expect(sheet.columnCount).toBe(7);
});

test("출력 응답을 잃고 다시 누르면 같은 요청 번호로 보낸다", async ({
  page,
}) => {
  await signInToEmployees(page, "hr-admin");
  const sent: string[] = [];
  // 출력 작업을 실제로 만들지 않는다. 첫 응답만 잃은 것으로 처리한다.
  await page.route("**/api/exports", async (route) => {
    sent.push(route.request().postDataJSON().requestId);
    if (sent.length === 1) await route.abort("failed");
    else
      await route.fulfill({
        status: 202,
        json: { jobId: crypto.randomUUID(), status: "FAILED" },
      });
  });
  let checks = 0;
  await page.route("**/api/exports/*", (route) => {
    checks++;
    return route.fulfill({ json: { status: "FAILED" } });
  });
  const excel = excelButton(page);
  for (const count of [1, 2, 3]) {
    await excel.click();
    await expect.poll(() => sent.length).toBe(count);
    await expect(excel).toBeEnabled();
  }
  expect(sent[1]).toBe(sent[0]);
  // 접수된 뒤의 요청은 새 출력이다.
  expect(sent[2]).not.toBe(sent[1]);
  expect(checks).toBe(2);
});

for (const [status, message] of [
  [401, "로그인이 필요합니다"],
  [403, "출력 권한이 없습니다"],
  [404, "출력 작업을 찾을 수 없습니다"],
] as const) {
  test(`출력 상태가 ${status}이면 확인을 멈추고 편집한 사원은 유지한다`, async ({
    page,
  }) => {
    await signInToEmployees(page, "hr-admin");
    await page.getByRole("button", { name: "일괄편집" }).click();
    const cell = page.locator(".ag-row[row-index='0'] [col-id='name']");
    await cell.dblclick();
    await cell.locator("input").fill("보관할 편집 원문");
    await cell.locator("input").press("Enter");
    const jobId = crypto.randomUUID();
    await page.route("**/api/exports", (route) =>
      route.fulfill({ status: 202, json: { jobId, status: "PENDING" } }),
    );
    await page.route("**/api/exports/" + jobId, (route) =>
      route.fulfill({ status, json: { message } }),
    );
    const excel = excelButton(page);
    await excel.click();
    await expect(
      page.getByRole("alert").filter({ hasText: message }),
    ).toBeVisible();
    await expect(excel).toBeEnabled();
    await expect(page.getByText(/다시 확인 중/)).toHaveCount(0);
    await expect(cell).toHaveText("보관할 편집 원문");
    await expect(page.getByRole("button", { name: "저장 1건" })).toBeEnabled();
  });
}

test("출력 상태 조회가 복구되면 재시도 안내를 지우고 완료한 작업을 표시한다", async ({
  page,
}) => {
  await signInToEmployees(page, "hr-admin");
  const jobId = crypto.randomUUID();
  await page.route("**/api/exports", (route) =>
    route.fulfill({ status: 202, json: { jobId, status: "FAILED" } }),
  );
  let checks = 0;
  await page.route("**/api/exports/" + jobId, (route) => {
    checks++;
    if (checks === 1) return route.fulfill({ status: 503 });
    return route.fulfill({
      json: { status: checks === 2 ? "PENDING" : "SUCCEEDED" },
    });
  });
  const excel = excelButton(page);
  await excel.click();
  const retry = page.getByText(/다시 확인 중/);
  await expect(retry).toBeVisible();
  await expect(excel).toBeDisabled();
  await expect(
    page.getByRole("link", { name: "출력물 다운로드" }),
  ).toHaveAttribute("href", "/api/exports/" + jobId + "/content");
  await expect(retry).toHaveCount(0);
  await expect(excel).toBeEnabled();
  expect(checks).toBe(3);
});
