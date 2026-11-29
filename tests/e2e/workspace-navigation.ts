import { expect, type Page } from "@playwright/test";

const menuName = /^(업무 메뉴|Workspace navigation)$/;
const settingsName = /^(화면 설정|Display settings)$/;

export async function workspaceMenu(page: Page) {
  if ((page.viewportSize()?.width ?? Infinity) <= 1080) {
    const dialog = page.getByRole("dialog", { name: menuName });
    if (!(await dialog.isVisible())) {
      await page.getByRole("button", { name: menuName }).click();
    }
    await expect(dialog).toBeVisible();
  }
  return page.getByRole("navigation", { name: /^(주 메뉴|Main navigation)$/ });
}

export async function openWorkspacePage(page: Page, name: string) {
  const nav = await workspaceMenu(page);
  await nav.getByRole("link", { name, exact: true }).click();
}

export async function openSettings(page: Page) {
  await workspaceMenu(page);
  await page.getByRole("button", { name: settingsName }).click();
}

export async function closeSettings(page: Page) {
  const settings = page.getByRole("dialog", { name: settingsName });
  await settings.getByRole("button", { name: /^(닫기|Close)$/ }).click();
  if ((page.viewportSize()?.width ?? Infinity) <= 1080) {
    const drawer = page.getByRole("dialog", { name: menuName });
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  }
}
