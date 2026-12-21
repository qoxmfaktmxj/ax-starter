import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";
import { openSettings, closeSettings } from "./workspace-navigation";

test("상단 메뉴 미리보기, 고정, 해제와 키보드 탐색", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInWithPassword(page, "hr-admin");
  await openSettings(page);
  await page.getByRole("radio", { name: "상단 메뉴", exact: true }).check();
  await closeSettings(page);
  const nav = page.locator(".workspaceDesktopNav");
  const hr = nav.getByRole("button", { name: "HR", exact: true });
  const first = nav.getByRole("link", { name: "내 인사정보", exact: true });
  await hr.hover();
  await expect(hr).toHaveCSS("border-inline-start-width", "0px");
  await expect(hr).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(first).toBeVisible();
  await page
    .getByRole("link", { name: "받은편지함 열기", exact: true })
    .hover();
  await expect(first).toBeHidden();
  await hr.click();
  await expect(hr).toHaveCSS("box-shadow", "none");
  await nav.getByRole("button", { name: "ERP", exact: true }).hover();
  await expect(first).toBeVisible();
  await hr.click();
  await expect(first).toBeHidden();
  await hr.press("ArrowDown");
  await expect(first).toBeFocused();
  await expect(first).toHaveCSS("background-color", "rgb(0, 109, 166)");
  await expect(first).toHaveCSS("color", "rgb(255, 255, 255)");
  await expect(first).toHaveCSS("outline-style", "none");
  await expect(first).toHaveCSS("box-shadow", "none");
  await first.press("Escape");
  await expect(hr).toBeFocused();
  await expect(first).toBeHidden();
  await hr.click();
  await nav.getByRole("link", { name: "사원관리", exact: true }).click();
  await expect(page).toHaveURL(/\/employees$/);
  await expect(page.locator(".workspaceShell")).toHaveAttribute(
    "data-menu",
    "top",
  );
  await hr.hover();
  const current = page.locator(
    '.workspaceNavigation a[aria-current="page"]:visible',
  );
  await expect(current).toHaveText("사원관리");
  await expect(current).toHaveCSS("border-width", "0px");
  await expect(current).toHaveCSS("background-color", "rgb(238, 241, 244)");
  await expect(first).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "업무 메뉴" }).click();
  await expect(current).toHaveCSS("border-width", "0px");
  await expect(current).toHaveCSS("background-color", "rgb(238, 241, 244)");
  await expect(
    page
      .getByRole("dialog")
      .getByRole("link", { name: "내 인사정보", exact: true }),
  ).toBeVisible();
});
test("홈에서 받은 메일을 읽고 메일 쓰기로 이동한다", async ({ page }) => {
  const row = {
    id: "4:2",
    address: "sender@example.invalid",
    subject: "구매 일정 확인",
    date: "2026-12-01T03:00:00Z",
    unread: true,
  };
  await page.route("**/api/mail?box=inbox&page=1", (r) =>
    r.fulfill({
      json: { address: "demo@example.invalid", rows: [row], hasNext: false },
    }),
  );
  await page.route("**/api/mail/open", (r) =>
    r.fulfill({ json: { ...row, body: "수요일 회의 자료입니다." } }),
  );
  await page.route("**/api/home", async (route) => {
    const response = await route.fetch();
    const home = await response.json();
    await route.fulfill({
      json: {
        ...home,
        pendingApprovals: [
          {
            id: "2dcb9952-8c01-41ac-8e35-a265df941adb",
            receipt: "TEST-001",
            title: "사무용품 구매 요청",
          },
        ],
        latestDraft: {
          id: "858247a0-de20-4128-8c3e-a4225d36abb0",
          course: { name: "데이터 분석 실무 교육" },
          updatedAt: "2026-12-01T03:00:00Z",
        },
      },
    });
  });
  await signInWithPassword(page, "hr-admin");
  const inbox = page.getByRole("region", { name: "받은편지함", exact: true });
  await inbox.getByRole("button", { name: /구매 일정 확인/ }).click();
  await expect(inbox.getByText("수요일 회의 자료입니다.")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const work = page.getByRole("radio", { name: "내 업무", exact: true });
  await work.check();
  await expect(inbox).toBeHidden();
  await expect(
    page.getByRole("link", { name: /사무용품 구매 요청/ }),
  ).toHaveAttribute("href", /box=pending&id=/);
  await expect(page.getByRole("link", { name: "이어서 작성" })).toHaveAttribute(
    "href",
    "/my-requests?draft=858247a0-de20-4128-8c3e-a4225d36abb0",
  );
  await work.press("ArrowLeft");
  await expect(inbox.getByText("수요일 회의 자료입니다.")).toBeVisible();
  await inbox.getByRole("button", { name: "메시지 닫기" }).click();
  await expect(
    inbox.getByRole("button", { name: /구매 일정 확인/ }),
  ).toBeVisible();
  await inbox.getByRole("link", { name: "메일 쓰기" }).click();
  await expect(page.getByLabel("받는 사람")).toBeVisible();
});
