import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("업무 이동과 뒤로/앞으로 이동 중 메뉴, 스크롤, 상단 바를 유지한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 640 });
  await signInWithPassword(page, "hr-admin");
  const nav = page.getByRole("navigation", { name: "주 메뉴" });
  const employees = nav.getByRole("link", { name: "사원관리", exact: true });
  await expect(employees).toBeVisible();
  const menu = await nav.elementHandle();
  const bar = await page.locator(".workspaceTopbar").first().elementHandle();
  const documents: string[] = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest()) documents.push(request.url());
  });
  await employees.click();
  await expect(
    page.getByRole("heading", { name: "사원관리", exact: true }),
  ).toBeVisible();
  const scroll = page.locator(".workspaceDesktopNav");
  await scroll.evaluate((el) => {
    el.scrollTop = 90;
  });
  const organization = nav.getByRole("link", {
    name: "인사/조직",
    exact: true,
  });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/me", async (route) => {
    await hold;
    await route.continue();
  });
  try {
    await organization.click();
    await expect(page.locator(".workspacePending")).toBeVisible();
    await expect(organization).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("grid")).toHaveCount(0);
    expect(await scroll.evaluate((el) => el.scrollTop)).toBe(90);
  } finally {
    release();
  }
  await expect(
    page.getByRole("heading", { name: "인사/조직", exact: true }),
  ).toBeVisible();
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(90);
  await page.goBack();
  await expect(employees).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("heading", { name: "사원관리", exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect(organization).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("heading", { name: "인사/조직", exact: true }),
  ).toBeVisible();
  expect(await menu.evaluate((el) => el.isConnected)).toBe(true);
  expect(await bar.evaluate((el) => el.isConnected)).toBe(true);
  expect(documents).toEqual([]);
});

test("권한 응답을 기다리는 중 다른 메뉴로 이동하면 마지막 업무만 연다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  const nav = page.getByRole("navigation", { name: "주 메뉴" });
  const link = (name: string) => nav.getByRole("link", { name, exact: true });
  await expect(link("사원관리")).toBeVisible();
  const bar = await page.locator(".workspaceTopbar").first().elementHandle();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    "**/api/me",
    async (route) => {
      await hold;
      await route.continue();
    },
    { times: 1 },
  );
  const request = page.waitForRequest("**/api/me");
  try {
    await link("사원관리").click();
    await request;
    await link("인사/조직").click();
    await expect(
      page.getByRole("heading", { name: "인사/조직", exact: true }),
    ).toBeVisible();
  } finally {
    release();
  }
  await expect(link("인사/조직")).toHaveAttribute("aria-current", "page");
  expect(await bar.evaluate((node) => node.isConnected)).toBe(true);
  await expect(page.getByRole("grid")).toHaveCount(0);
});

test("브라우저 뒤로 이동을 취소하면 편집한 사원 정보가 남는다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await page
    .getByRole("navigation", { name: "주 메뉴" })
    .getByRole("link", { name: "사원관리", exact: true })
    .click();
  await page.getByRole("button", { name: "일괄편집" }).click();
  await page.locator(".ag-row[row-index='0'] [col-id='name']").dblclick();
  const editor = page.locator(".ag-cell-inline-editing input");
  await editor.fill("이동 보류 확인");
  await editor.press("Enter");
  await page.goBack();
  await page.getByRole("button", { name: "계속 편집", exact: true }).click();
  await expect(page).toHaveURL("/employees");
  await expect(
    page.getByRole("gridcell", { name: "이동 보류 확인" }),
  ).toBeVisible();
  await page.goBack();
  await page.getByRole("button", { name: "버리고 이동", exact: true }).click();
  await expect(page).toHaveURL("/");
  await expect(
    page.getByRole("heading", { name: "그룹웨어", exact: true }),
  ).toBeVisible();
});
