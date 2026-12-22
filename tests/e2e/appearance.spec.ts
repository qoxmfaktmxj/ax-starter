import { openSettings, closeSettings } from "./workspace-navigation";
import { expect, test } from "@playwright/test";
import { signInToEmployees } from "./login";
import { textContrast } from "./text-contrast";
import { expectBlueButton } from "./ledger-button";

test("appearance choices update the grid without losing selection and survive navigation", async ({
  page,
}) => {
  await signInToEmployees(page, "hr-admin");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-density", "compact");
  const settings = page.getByRole("button", { name: "화면 설정" });
  await expect(root).toHaveAttribute("data-theme", "isu");
  await expect(root).toHaveAttribute("data-mode", "light");
  await page
    .getByRole("row")
    .filter({ hasText: "E001" })
    .getByRole("checkbox")
    .click();
  await settings.click();
  const dialog = page.getByRole("dialog", { name: "화면 설정" });
  const surfaces = new Set<string>();
  const headers = new Set<string>();
  const query = page.locator('#employee-query button[type="submit"]');
  // 전환 중간색이 아니라 적용된 색을 비교한다.
  await page.addStyleTag({
    content: "*, *::before, *::after { transition-property: none !important }",
  });
  for (const [brand, mode, brandColor] of [
    ["이수 골드", "라이트", "rgb(180, 152, 90)"],
    ["블랙", "라이트", "rgb(0, 0, 0)"],
    ["이수 그린", "라이트", "rgb(153, 202, 60)"],
    ["이수 블루", "라이트", "rgb(0, 143, 212)"],
    ["이수 골드", "다크", "rgb(180, 152, 90)"],
    ["블랙", "다크", "rgb(0, 0, 0)"],
    ["이수 그린", "다크", "rgb(153, 202, 60)"],
    ["이수 블루", "다크", "rgb(0, 143, 212)"],
  ]) {
    await dialog.getByRole("radio", { name: brand }).check();
    await dialog.getByRole("radio", { name: mode }).check();
    const colors = await page.evaluate(() => {
      const style = (selector: string) =>
        getComputedStyle(document.querySelector(selector)!);
      return {
        surface: style(".ag-root-wrapper").backgroundColor,
        panel: style(".workspaceTablePanel").backgroundColor,
        header: getComputedStyle(
          document.querySelector(".ag-header-row")!,
          "::after",
        ).backgroundColor,
      };
    });
    expect(colors.header).not.toBe(brandColor);
    headers.add(colors.header);
    if (brand === "이수 블루") {
      await expectBlueButton(query);
    } else {
      await expect(query).toHaveCSS("background-color", brandColor);
      await expect(query).toHaveCSS(
        "color",
        brand === "블랙" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)",
      );
    }
    surfaces.add(colors.surface);
    expect(colors.surface).toBe(colors.panel);
    for (const selector of [
      ".modeAction",
      ".gridStatus[data-status=ACTIVE]",
      ".gridStatus[data-status=LEAVE]",
    ]) {
      expect(
        await page.locator(selector).first().evaluate(textContrast),
      ).toBeGreaterThanOrEqual(4.5);
    }
  }
  // 표 머리글은 브랜드가 아니라 명암에 따라서만 바뀐다.
  expect(headers.size).toBe(2);
  expect(surfaces.size).toBe(2);
  await page.keyboard.press("Escape");
  await expect(settings).toBeFocused();
  await expect(page.locator(".detailCard")).toContainText("E001");
  await page.reload();
  await settings.click();
  await expect(dialog.getByRole("radio", { name: "이수 블루" })).toBeChecked();
  await expect(dialog.getByRole("radio", { name: "다크" })).toBeChecked();
  for (const path of ["/audit", "/login"]) {
    const response = await page.goto(path);
    expect(await response!.text()).toMatch(
      /<html[^>]*data-theme="isu"[^>]*data-mode="dark"/,
    );
    await expect(root).toHaveCSS("color-scheme", "dark");
  }
});

test("mobile keyboard settings preserve the edit and recover from an invalid preference", async ({
  page,
  context,
  baseURL,
}) => {
  await context.addCookies([
    { name: "ax-appearance", value: "isu.invalid", url: baseURL! },
  ]);
  await signInToEmployees(page, "hr-admin");
  await page.getByRole("button", { name: "일괄편집" }).click();
  await page
    .getByRole("gridcell", { name: "가상사원01", exact: true })
    .dblclick();
  const input = page.locator(".ag-cell-inline-editing input");
  await input.fill("테마 변경 중인 초안");
  await input.press("Enter");
  await page.setViewportSize({ width: 320, height: 700 });
  await openSettings(page);
  const dialog = page.getByRole("dialog", { name: "화면 설정" });
  const light = dialog.getByRole("radio", { name: "라이트" });
  await expect(dialog.getByRole("radio", { name: "이수 블루" })).toBeChecked();
  await expect(light).toBeChecked();
  await light.focus();
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("radio", { name: "다크" })).toBeChecked();
  const box = await dialog.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(320);
  await closeSettings(page);
  await expect(page.getByRole("button", { name: "저장 1건" })).toBeEnabled();
});
