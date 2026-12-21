import { openSettings } from "./workspace-navigation";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("감사 기록에서 공통 메뉴로 이동하고 좁은 화면에서는 표만 가로로 스크롤한다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  const menu = page.getByRole("navigation", { name: "주 메뉴" });
  const audit = menu.getByRole("link", { name: "감사 기록", exact: true });
  await expect(audit).toBeVisible();
  const destinationsAndTools = menu
    .getByRole("link")
    .or(menu.getByRole("button"));
  const homeLabels = await destinationsAndTools.allTextContents();

  let unavailable = true;
  await page.route(/\/api\/audit(?:\?|$)/, (route) =>
    unavailable
      ? route.fulfill({ status: 503 })
      : route.fulfill({
          json: {
            rows: [
              {
                id: "test-audit-entry",
                actorId: "00000000-0000-4000-8000-000000000001",
                occurredAt: "2026-11-28T01:00:00Z",
                action: "employee.batch",
                outcome: "SUCCESS",
                source: "web",
                changedFields: ["position"],
              },
            ],
          },
        }),
  );
  await audit.click();
  await expect(page).toHaveURL("/audit");
  await expect(destinationsAndTools).toHaveText(homeLabels);
  await expect(audit).toHaveAttribute("aria-current", "page");
  await expect(audit).toHaveCSS("border-width", "0px");
  await expect(audit).toHaveCSS("background-color", "rgb(238, 241, 244)");
  await expect(audit).toHaveCSS("font-weight", "700");
  await expect(
    page.getByText("감사 기록을 불러오지 못했습니다."),
  ).toBeVisible();

  unavailable = false;
  await page.getByRole("button", { name: "새로고침", exact: true }).click();
  const table = page.getByRole("table");
  await expect(
    table.getByRole("cell", { name: "employee.batch" }),
  ).toBeVisible();
  const header = table.getByRole("columnheader", { name: "작업" });
  await expect(header).toHaveCSS("background-color", "rgb(0, 143, 212)");
  await expect(header).toHaveCSS("color", "rgb(0, 0, 0)");
  await expect(table.locator("thead tr")).toHaveCSS("height", "32px");
  await expect(table.locator("tbody tr")).toHaveCSS("height", "28px");
  await openSettings(page);
  const settings = page.getByRole("dialog", { name: "화면 설정" });
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "닫기" }).click();

  await page.setViewportSize({ width: 320, height: 740 });
  const scrollArea = page.getByRole("region", { name: /가로 스크롤/ });
  await expect(scrollArea).toBeVisible();
  expect(
    await scrollArea.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
      return element.scrollLeft;
    }),
  ).toBeGreaterThan(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.getByRole("link", { name: "홈", exact: true }).click();
  await expect(page).toHaveURL("/");
});

test("권한이 없는 계정은 감사 기록 주소를 열어도 기록을 볼 수 없다", async ({
  page,
}) => {
  await signInWithPassword(page, "org-manager");
  await expect(page).toHaveURL("/");
  const audit = page.getByRole("link", { name: "감사 기록", exact: true });
  await expect(audit).toHaveCount(0);
  await page.goto("/audit");
  await expect(
    page.getByText("감사 기록을 조회할 권한이 없습니다."),
  ).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(0);
  await expect(audit).toHaveCount(0);
});
