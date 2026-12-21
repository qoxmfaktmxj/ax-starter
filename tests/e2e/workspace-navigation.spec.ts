import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";
import { openWorkspacePage, workspaceMenu } from "./workspace-navigation";

test("PC에서 교육 접수 상세의 같은 메뉴로 홈을 거치지 않고 메일을 연다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  const menu = await workspaceMenu(page);
  const inbox = menu.getByRole("link", { name: "내 신청함", exact: true });
  await expect(inbox).toBeVisible();
  const rail = await page.locator(".workspaceRail").elementHandle();
  await expect(inbox).toHaveAttribute("href", "/my-requests");
  const labels = await menu.getByRole("link").allTextContents();
  await inbox.click();
  await expect(inbox).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "새 신청", exact: true }).click();
  await page.getByRole("button", { name: "과정 찾기" }).click();
  const picker = page.getByRole("dialog", { name: "교육 과정 찾기" });
  await picker.getByRole("radio", { name: /ED-002/ }).check();
  await picker.getByRole("button", { name: "선택 적용" }).click();
  await page
    .getByRole("textbox", { name: /신청 사유/ })
    .fill("업무 메뉴 검증용 교육 신청");
  await page.getByRole("button", { name: "검토하기" }).click();
  await expect(page.getByRole("region", { name: "상신 결재선" })).toBeVisible();
  await page.getByRole("button", { name: "상신하기" }).click();
  const detail = page.getByRole("region", { name: "접수 상세" });
  await expect(detail.getByText(/^AX-\d+$/)).toBeVisible();
  await expect(
    menu.getByRole("link", { name: "상신한 건", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(menu.getByRole("link")).toHaveText(labels);
  const visits: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) visits.push(new URL(frame.url()).pathname);
  });
  await menu.getByRole("link", { name: "메일", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "받은편지함", exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL("/mail");
  expect(visits).not.toContain("/");
  await expect(menu.getByRole("link")).toHaveText(labels);
  await expect(
    menu.getByRole("link", { name: "메일", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  expect(await rail.evaluate((element) => element.isConnected)).toBe(true);
});

test("작은 화면에서 언어를 바꾸고 설정과 업무 메뉴를 차례로 닫으면 호출 위치로 돌아온다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "purchase-buyer");
  await expect(page).toHaveURL("/");
  const navButton = page.getByRole("button", {
    name: "업무 메뉴",
    exact: true,
  });
  await expect(navButton).toBeVisible();
  await expect(page.getByRole("navigation", { name: "주 메뉴" })).toHaveCount(
    0,
  );
  await navButton.press("Enter");
  const drawer = page.getByRole("dialog", { name: "업무 메뉴", exact: true });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("link", { name: "사원관리" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "화면 설정", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "화면 설정", exact: true });
  await settings.getByRole("radio", { name: "English", exact: true }).check();
  const englishSettings = page.getByRole("dialog", {
    name: "Display settings",
    exact: true,
  });
  await expect(englishSettings).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(englishSettings.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  const englishDrawer = page.getByRole("dialog", {
    name: "Workspace navigation",
    exact: true,
  });
  await expect(
    englishDrawer.getByRole("button", {
      name: "Display settings",
      exact: true,
    }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Workspace navigation", exact: true }),
  ).toBeFocused();
  await expect(englishDrawer).toBeHidden();
  await openWorkspacePage(page, "Goods receipt register");
  await expect(page).toHaveURL("/purchase-receipts");
  await expect(
    page.getByRole("heading", { name: "Goods receipt register", exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 320, height: 740 });
  const menu = await workspaceMenu(page);
  await expect(
    menu.getByRole("link", { name: "Goods receipt register", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("높이가 낮은 PC에서 두 메뉴 배치의 마지막 도구와 업무 제목까지 키보드로 이동한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await signInWithPassword(page, "hr-admin");
  await openWorkspacePage(page, "디자인 시스템");
  for (const layout of ["side", "top"]) {
    await page.getByLabel("메뉴 배치").selectOption(layout);
    const menu = await workspaceMenu(page);
    const links = menu.getByRole("link");
    await links.first().focus();
    const total = await links.count();
    for (let index = 0; index < total; index++) {
      await expect(links.nth(index)).toBeFocused();
      await expect(links.nth(index)).toBeInViewport();
      await page.keyboard.press("Tab");
    }
    const settings = page.getByRole("button", {
      name: "화면 설정",
      exact: true,
    });
    await expect(settings).toBeFocused();
    await page.keyboard.press("Tab");
    const logout = page.getByRole("button", { name: "로그아웃", exact: true });
    await expect(logout).toBeFocused();
    await expect(logout).toBeInViewport();
    await page.keyboard.press("Shift+Tab");
    await expect(settings).toBeFocused();
    const skip = page.getByRole("link", { name: "본문 건너뛰기", exact: true });
    await skip.focus();
    await skip.press("Enter");
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "디자인 시스템",
        exact: true,
      }),
    ).toBeFocused();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
});

test("왼쪽 메뉴와 모바일 메뉴는 아래에 항목이 남을 때만 끝이 흐려진다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await signInWithPassword(page, "hr-admin");
  const checkScroll = async () => {
    const menu = page.locator(".workspaceMenuScroll:visible");
    await expect(menu).toHaveCSS("scrollbar-width", "none");
    await expect(menu).toHaveAttribute("data-more-below", "true");
    await expect(menu).toHaveCSS("mask-image", /linear-gradient/);
    await menu.getByRole("button", { name: "로그아웃", exact: true }).focus();
    await menu.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(menu).toHaveCSS("mask-image", "none");
    await expect(
      menu.getByRole("button", { name: "로그아웃", exact: true }),
    ).toBeInViewport();
  };
  await checkScroll();
  await page.setViewportSize({ width: 390, height: 620 });
  await page.getByRole("button", { name: "업무 메뉴" }).click();
  await checkScroll();
});
