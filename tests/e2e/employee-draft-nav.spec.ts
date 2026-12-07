import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

for (const width of [1440, 390]) {
  test(`첫 편집 셀에서 업무 이동 취소와 폐기 ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    await signInWithPassword(page, "hr-admin");
    await expect(page).toHaveURL("/");
    await page.goto("/employees");
    await page.getByRole("button", { name: "일괄편집" }).click();
    await page.locator(".ag-row[row-index='0'] [col-id='name']").dblclick();
    const editor = page.locator(".ag-cell-inline-editing input");
    const original = await editor.inputValue();
    let writes = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().endsWith("/api/employees/batch"))
        writes++;
    });
    const warns = () =>
      page.evaluate(
        () =>
          !window.dispatchEvent(
            new Event("beforeunload", { cancelable: true }),
          ),
      );
    await editor.fill("보관할 편집 원문");
    expect(await warns()).toBe(true);
    await editor.fill(original);
    expect(await warns()).toBe(false);
    await editor.fill("보관할 편집 원문");
    const mail = page.getByRole("link", { name: "메일", exact: true });
    async function leave() {
      if (width <= 1080)
        await page
          .getByRole("button", { name: "업무 메뉴", exact: true })
          .click();
      await mail.click();
    }
    await leave();
    await page.getByRole("button", { name: "계속 편집", exact: true }).click();
    await expect(page).toHaveURL(/\/employees$/);
    await expect(editor).toHaveValue("보관할 편집 원문");
    await expect(editor).toBeFocused();
    await leave();
    await page
      .getByRole("button", { name: "버리고 이동", exact: true })
      .click();
    await expect(page).toHaveURL(/\/mail$/);
    expect(writes).toBe(0);
  });
}

for (const width of [1440, 390]) {
  test(`입력 중인 사원 셀은 영문 전환 후 같은 행에 남는다 ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 860 });
    await signInWithPassword(page, "org-manager");
    await expect(page).toHaveURL("/");
    await page.goto("/employees");
    await page.getByRole("button", { name: "일괄편집" }).click();
    const cell = page.locator(".ag-row[row-index='0'] [col-id='name']");
    await cell.dblclick();
    const original = await cell.locator("input").inputValue();
    let writes = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().endsWith("/api/employees/batch"))
        writes++;
    });
    await cell.locator("input").fill(original + " 미확정");
    if (width <= 1080)
      await page
        .getByRole("button", { name: "업무 메뉴", exact: true })
        .click();
    await page.getByRole("button", { name: "화면 설정" }).click();
    await page.getByRole("radio", { name: "English", exact: true }).check();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    if (width <= 1080) await page.keyboard.press("Escape");
    await expect(cell).toHaveText(original + " 미확정");
    await expect(page.getByRole("button", { name: /Save 1/ })).toBeEnabled();
    expect(writes).toBe(0);
  });
}

test("교육 초안 저장 중 만료되면 원문을 복사할 수 있고 폐기 후에만 로그인한다", async ({
  page,
}) => {
  await signInWithPassword(page, "org-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/my-requests?new=1");
  const reason = "메일 이동 전 입력한 가상 교육 사유";
  await page.getByRole("textbox", { name: /신청 사유/ }).fill(reason);
  await page.route("**/api/requests", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 401, json: { code: "UNAUTHENTICATED" } })
      : route.continue(),
  );
  await page.getByRole("link", { name: "메일", exact: true }).click();
  await page.getByRole("button", { name: "저장 후 이동" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "만료" }),
  ).toBeFocused();
  await expect(page.getByRole("textbox", { name: "신청 사유" })).toHaveValue(
    reason,
  );
  await expect(page.getByRole("navigation", { name: "주 메뉴" })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "입력 버리고 로그인" }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test("구매 전용 직원의 신청함 북마크는 구매요청 화면을 연다", async ({
  page,
}) => {
  await signInWithPassword(page, "purchase-user");
  await expect(page).toHaveURL("/");
  let education = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.startsWith("/api/requests")) education++;
  });
  await page.goto("/my-requests?new=1");
  await expect(page).toHaveURL(/\/purchasing$/);
  await expect(
    page.getByRole("link", { name: "구매요청", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  expect(education).toBe(0);
});
