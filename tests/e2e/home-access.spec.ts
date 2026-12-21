import { expect, test } from "@playwright/test";
import { signInToEmployees, signInWithPassword } from "./login";

for (const menu of ["side", "top"]) {
  test(`ISU 홈 이동 중 메뉴 위치를 유지하고 권한 확인 후에만 업무를 표시한다 (${menu})`, async ({
    page,
    context,
    baseURL,
  }) => {
    await context.addCookies([{ name: "ax-menu", value: menu, url: baseURL! }]);
    await page.emulateMedia({
      reducedMotion: menu === "side" ? "no-preference" : "reduce",
    });
    await signInWithPassword(page, "hr-admin");
    await page.goto("/employees");
    const home = page.getByRole("link", { name: "홈", exact: true });
    const logo = page.locator(".workspaceBrand img");
    await expect(home).toBeVisible();
    const rail = await page.locator(".workspaceRail").elementHandle();
    const bar = await page.locator(".workspaceTopbar").first().elementHandle();
    const position = await logo.boundingBox();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/home", async (route) => {
      await pending;
      await route.continue();
    });
    const request = page.waitForRequest("**/api/home");
    try {
      await home.press("Enter");
      await request;
      const status = page.getByRole("status");
      await expect(status).toHaveText("권한을 확인하고 있습니다.");
      await expect(page.locator(".workspaceShell")).toHaveAttribute(
        "data-menu",
        menu,
      );
      expect(await logo.boundingBox()).toEqual(position);
      await expect(
        page.locator(".workspaceContent :is(a, button, [role=grid])"),
      ).toHaveCount(0);
      expect(await rail.evaluate((node) => node.isConnected)).toBe(true);
      expect(await bar.evaluate((node) => node.isConnected)).toBe(true);
      await expect(status.locator(".accessTrace")).toHaveCSS(
        "animation-name",
        menu === "side" ? "accessSweep" : "none",
      );
      await page.setViewportSize({ width: 320, height: 740 });
      await expect(status).toBeInViewport({ ratio: 1 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    } finally {
      release();
    }
    await expect(home).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".workspacePending")).toHaveCount(0);
    expect(await rail.evaluate((node) => node.isConnected)).toBe(true);
    expect(await bar.evaluate((node) => node.isConnected)).toBe(true);
    await expect(page.locator(".workspaceAccess")).toHaveCount(0);
  });
}

test("홈 접근 거부 시 진행 표시를 종료하고 로그인 링크를 제공한다", async ({
  page,
}) => {
  await signInToEmployees(page, "hr-admin");
  await page.route("**/api/home", (route) =>
    route.fulfill({ status: 403, json: {} }),
  );
  await page.getByRole("link", { name: "홈", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "업무 계정에 접근할 수 없습니다.",
  );
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "로그인으로 이동" }),
  ).toHaveAttribute("href", "/login");
  await expect(page.getByRole("navigation")).toHaveCount(0);
});
