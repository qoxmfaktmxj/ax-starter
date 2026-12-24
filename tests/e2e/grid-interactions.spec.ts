import { expect, test, type Locator, type Page } from "@playwright/test";
import { signInToEmployees } from "./login";

async function openBatch(page: Page) {
  await signInToEmployees(page, "hr-admin");
  await page.getByRole("button", { name: "일괄편집" }).click();
  await expect(
    page.getByRole("gridcell", { name: "E001", exact: true }),
  ).toBeVisible();
}

function employeeCell(page: Page, employeeNo: string, value: string): Locator {
  return page
    .getByRole("row")
    .filter({ hasText: employeeNo })
    .getByRole("gridcell", { name: value, exact: true });
}

async function fillNewEmployee(page: Page, employeeNo: string, name: string) {
  const dialog = page.getByRole("dialog", { name: "사원 추가" });
  await dialog.getByLabel("사번", { exact: true }).fill(employeeNo);
  await dialog.getByLabel("이름", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "확인", exact: true }).click();
}

test("기존 사원의 원장 월급은 읽기 전용이고 신규 행만 초기 월급을 입력할 수 있다", async ({
  page,
}) => {
  await openBatch(page);
  const salary = (employeeNo: string) =>
    page
      .getByRole("row")
      .filter({
        has: page.getByRole("gridcell", { name: employeeNo, exact: true }),
      })
      .locator('[col-id="monthlySalary"]');
  await salary("E001").dblclick();
  await expect(salary("E001").locator("input")).toHaveCount(0);
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await fillNewEmployee(page, "QA-NEW-SAL", "가상 급여 기준");
  await salary("QA-NEW-SAL").dblclick();
  await expect(salary("QA-NEW-SAL").locator("input")).toBeVisible();
});

async function paste(cell: Locator, text: string) {
  await cell.click();
  await cell.evaluate((element, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData,
      }),
    );
  }, text);
}

async function copy(cell: Locator): Promise<string> {
  return cell.evaluate((element) => {
    const clipboardData = new DataTransfer();
    element.dispatchEvent(
      new ClipboardEvent("copy", {
        bubbles: true,
        cancelable: true,
        clipboardData,
      }),
    );
    return clipboardData.getData("text/plain");
  });
}

test("일괄편집 그리드에는 스크린 리더가 읽을 이름이 있다", async ({ page }) => {
  await openBatch(page);
  await expect(page.getByRole("grid", { name: "사원 목록" })).toBeVisible();
});

test("행 선택 칸에서 복사하거나 붙여넣어도 이전 셀을 사용하지 않는다", async ({
  page,
}) => {
  await openBatch(page);
  const name = employeeCell(page, "E001", "가상사원01");
  await name.click();
  expect(await copy(name)).toBe("가상사원01");
  const selection = page
    .getByRole("row")
    .filter({ hasText: "E002" })
    .getByRole("gridcell")
    .filter({ has: page.getByRole("checkbox") });
  await paste(selection, "다른 사원");
  expect(await copy(selection)).toBe("");
  await expect(name).toBeVisible();
});

test("clipboard paste is one unsaved action with undo and redo", async ({
  page,
}) => {
  await openBatch(page);
  const original = employeeCell(page, "E001", "가상사원01");
  await paste(original, "붙여넣기 이름");
  const changed = employeeCell(page, "E001", "붙여넣기 이름");
  await expect(changed).toBeVisible();
  expect(await copy(changed)).toBe("붙여넣기 이름");
  await page.getByRole("button", { name: "실행 취소" }).click();
  await expect(original).toBeVisible();
  await page.getByRole("button", { name: "다시 실행" }).click();
  await expect(changed).toBeVisible();
  await expect(page.getByRole("button", { name: "저장 1건" })).toBeEnabled();
});

test("paste rejects a locked cell without changing the adjacent editable cell", async ({
  page,
}) => {
  await openBatch(page);
  await paste(employeeCell(page, "E001", "E001"), "E999\t바뀐 이름");
  await expect(
    page.getByRole("alert").filter({ hasText: "편집할 수 없는 셀" }),
  ).toBeVisible();
  await expect(employeeCell(page, "E001", "가상사원01")).toBeVisible();
  await expect(page.getByRole("button", { name: "저장 0건" })).toBeDisabled();
});

test("dragging a range copies its visible cells", async ({ page }) => {
  await openBatch(page);
  const first = employeeCell(page, "E001", "가상사원01");
  const second = employeeCell(page, "E002", "김가람");
  const start = await first.boundingBox();
  const end = await second.boundingBox();
  expect(start && end).toBeTruthy();
  await page.mouse.move(
    start!.x + start!.width / 2,
    start!.y + start!.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(end!.x + end!.width / 2, end!.y + end!.height / 2, {
    steps: 5,
  });
  await page.mouse.up();
  expect(await copy(second)).toBe("가상사원01\r\n김가람");
});

test("drag fill repeats a text value and undo restores the target row", async ({
  page,
}) => {
  await openBatch(page);
  const first = employeeCell(page, "E001", "가상사원01");
  const second = employeeCell(page, "E002", "김가람");
  await first.click();
  const start = await first.boundingBox();
  const end = await second.boundingBox();
  expect(start && end).toBeTruthy();
  await page.mouse.move(
    start!.x + start!.width - 5,
    start!.y + start!.height - 5,
  );
  await page.mouse.down();
  await page.mouse.move(end!.x + end!.width / 2, end!.y + end!.height / 2, {
    steps: 5,
  });
  await page.mouse.up();
  await expect(employeeCell(page, "E002", "가상사원01")).toBeVisible();
  await page.getByRole("button", { name: "실행 취소" }).click();
  await expect(second).toBeVisible();
});

test("adding a row can be undone and redone as one action", async ({
  page,
}) => {
  await openBatch(page);
  await page.getByRole("button", { name: "추가" }).click();
  const dialog = page.getByRole("dialog", { name: "사원 추가" });
  await dialog.getByRole("button", { name: "확인", exact: true }).click();
  await expect(dialog.getByLabel("사번", { exact: true })).toBeFocused();
  await fillNewEmployee(page, "E999", "추가 테스트");
  await expect(employeeCell(page, "E999", "추가 테스트")).toBeVisible();
  await page.getByRole("button", { name: "실행 취소" }).click();
  await expect(employeeCell(page, "E999", "추가 테스트")).toHaveCount(0);
  await page.getByRole("button", { name: "다시 실행" }).click();
  await expect(employeeCell(page, "E999", "추가 테스트")).toBeVisible();
});

test("첨부 갱신 후에도 사원 일괄편집 초안을 유지한다", async ({ page }) => {
  await openBatch(page);
  const row = page.getByRole("row").filter({ hasText: "E001" });
  await row.getByRole("checkbox").click();
  const name = row.locator('[col-id="name"]');
  await name.dblclick();
  await name.locator("input").fill("첨부 전 초안");
  await page.keyboard.press("Enter");
  await expect(name).toContainText("첨부 전 초안");
  await page.route("**/api/employees/*/files", (route) =>
    route.fulfill({
      json:
        route.request().method() === "POST"
          ? { state: "QUARANTINED" }
          : {
              rows: [
                {
                  id: "fixture",
                  originalName: "draft.png",
                  state: "QUARANTINED",
                },
              ],
            },
    }),
  );
  await page.getByLabel("첨부할 PNG 또는 PDF 파일").setInputFiles({
    name: "draft.png",
    mimeType: "image/png",
    buffer: Buffer.from("fixture"),
  });
  await page.getByRole("button", { name: "첨부 업로드" }).click();
  await expect(page.getByText("draft.png")).toBeVisible();
  await expect(name).toContainText("첨부 전 초안");
  await expect(page.getByRole("button", { name: "실행 취소" })).toBeEnabled();
});
