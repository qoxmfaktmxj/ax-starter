import { test, expect, type Page } from "@playwright/test";
import { signInWithPassword } from "./login";
import { randomUUID } from "node:crypto";

async function openChat(page: Page) {
  await signInWithPassword(page, "hr-admin");
  const rooms = ["첫 번째 방", "두 번째 방"].map((title) => ({
    id: randomUUID(),
    title,
    unread: 0,
    notificationMode: "all",
    notificationVersion: 1,
  }));
  const people = [
    {
      id: randomUUID(),
      name: "가상 사원",
      employeeNo: "E002",
      mentionable: true,
    },
  ];
  await page.route("**/api/chat?view=rooms", (route) =>
    route.fulfill({ json: { rooms, employeeId: randomUUID() } }),
  );
  await page.route("**/api/chat?view=room&*", (route) => {
    const id = new URL(route.request().url()).searchParams.get("roomId");
    const room = rooms.find((r) => r.id === id);
    return route.fulfill({
      json: { ...room, people, messages: [], hasOlder: false },
    });
  });
  await page.goto("/chat?room=" + rooms[0].id);
  await expect(page.getByRole("heading", { name: "첫 번째 방" })).toBeVisible();
}

test("다른 방에 남은 답장도 로그아웃을 취소하면 보존한다", async ({ page }) => {
  await openChat(page);
  const message = page.getByRole("textbox", { name: "메시지", exact: true });
  await message.fill("작성 중인 답장");
  await page.getByRole("button", { name: "두 번째 방" }).click();
  await expect(page.getByRole("heading", { name: "두 번째 방" })).toBeVisible();
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.getByRole("button", { name: "계속 편집" }).click();
  await expect(message).toBeFocused();
  await page.getByRole("button", { name: "첫 번째 방" }).click();
  await expect(message).toHaveValue("작성 중인 답장");
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.getByRole("button", { name: "버리고 이동" }).click();
  await expect(page).toHaveURL("/login");
});

test("초대 중 뒤로 가면 이전 방에 초대 양식이 남지 않는다", async ({
  page,
}) => {
  await openChat(page);
  await page.getByRole("button", { name: "두 번째 방" }).click();
  await expect(page.getByRole("heading", { name: "두 번째 방" })).toBeVisible();
  await page.getByRole("button", { name: "직원 초대" }).click();
  await page.getByLabel("대화 공개 범위").selectOption("all");
  await page.goBack();
  await expect(page.getByRole("heading", { name: "첫 번째 방" })).toBeVisible();
  await expect(page.getByLabel("대화 공개 범위")).toHaveCount(0);
});

test("메시지 전송 중 세션이 만료되면 로그인 전까지 원문을 유지한다", async ({
  page,
}) => {
  await openChat(page);
  await page.route("**/api/chat", (route) =>
    route.fulfill({ status: 401, json: { message: "로그인이 필요합니다" } }),
  );
  const message = page.getByRole("textbox", { name: "메시지", exact: true });
  const dialog = page.getByRole("dialog", { name: /세션이 만료되었습니다/ });
  await message.fill("아직 보내지 못한 답장");
  await message.press("Control+Enter");
  await dialog.getByRole("button", { name: "계속 편집" }).click();
  await expect(message).toBeFocused();
  await expect(message).toHaveValue("아직 보내지 못한 답장");
  await message.press("Control+Enter");
  await dialog.getByRole("button", { name: "입력 버리고 로그인" }).click();
  await expect(page).toHaveURL("/login");
});

test("전송 중에는 멘션을 바꾸지 못하고 실패하면 원문을 유지한다", async ({
  page,
}) => {
  await openChat(page);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/chat", async (route) => {
    await hold;
    await route.fulfill({ status: 503, json: { message: "전송 실패" } });
  });
  const message = page.getByRole("textbox", { name: "메시지", exact: true });
  const mention = page.getByRole("button", { name: /E002/ });
  await message.fill("@E002");
  await expect(mention).toBeEnabled();
  try {
    await message.press("Control+Enter");
    await expect(message).toBeDisabled();
    await expect(mention).toBeDisabled();
  } finally {
    release();
  }
  await expect(mention).toBeEnabled();
  await expect(message).toHaveValue("@E002");
});

test("웹에서 만든 방을 모바일에서 열어 멘션을 수신하고 읽음과 알림 설정을 동기화한다", async ({
  browser,
  baseURL,
}) => {
  const web = await browser.newContext({
    baseURL,
    viewport: { width: 1280, height: 900 },
  });
  const mobile = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const owner = await web.newPage(),
      member = await mobile.newPage();
    await signInWithPassword(owner, "org-manager");
    await expect(owner).toHaveURL("/");
    await signInWithPassword(member, "hr-admin");
    await expect(member).toHaveURL("/");
    const title = "공통 채팅 " + randomUUID().slice(0, 8);
    let disconnected = false;
    let disconnect = () => {};
    await member.routeWebSocket("**/api/chat/live", (route) => {
      if (disconnected) {
        route.close({ code: 1012 });
        return;
      }
      const server = route.connectToServer();
      disconnect = () => {
        route.close({ code: 1012 });
        server.close({ code: 1012 });
      };
    });
    await owner.goto("/chat");
    await member.goto("/chat");
    await owner.getByRole("button", { name: "새 대화방", exact: true }).click();
    await owner.getByLabel("대화방 이름").fill(title);
    await owner.getByLabel("직원 검색").fill("E001");
    await owner.getByRole("button", { name: /E001/ }).click();
    await owner.getByRole("button", { name: "대화방 만들기" }).click();
    await expect(owner.getByRole("heading", { name: title })).toBeVisible();
    await member.getByRole("button", { name: title }).click();
    await expect(member.getByRole("heading", { name: title })).toBeVisible();
    await member.getByLabel("방 알림").selectOption("mentions");
    await expect(member.getByLabel("방 알림")).toHaveValue("mentions");
    await member
      .getByRole("textbox", { name: "메시지", exact: true })
      .fill("작성 중인 답장");
    await owner
      .getByRole("textbox", { name: "메시지", exact: true })
      .fill("@E001");
    await owner.getByRole("button", { name: /E001/ }).click();
    await owner.getByRole("button", { name: "보내기", exact: true }).click();
    await member.bringToFront();
    await expect(member.getByRole("log")).toContainText("[E001]");
    await expect(
      member.getByRole("textbox", { name: "메시지", exact: true }),
    ).toHaveValue("작성 중인 답장");
    const roomId = new URL(member.url()).searchParams.get("room");
    await expect
      .poll(async () => {
        const rows = (
          await (await mobile.request.get("/api/chat?view=rooms")).json()
        ).rooms as { id: string; unread: number }[];
        return rows.find((r) => r.id === roomId)?.unread;
      })
      .toBe(0);
    disconnected = true;
    disconnect();
    await expect(
      member.getByRole("status").filter({ hasText: "채팅 연결을 복구" }),
    ).toBeVisible();
    const message = "연결 복구 확인";
    await owner
      .getByRole("textbox", { name: "메시지", exact: true })
      .fill(message);
    await owner.getByRole("button", { name: "보내기", exact: true }).click();
    await expect(owner.getByRole("log")).toContainText(message);
    disconnected = false;
    await expect(member.getByRole("log")).toContainText(message);
    await expect(
      member.getByRole("textbox", { name: "메시지", exact: true }),
    ).toHaveValue("작성 중인 답장");
    await member.getByRole("button", { name: "보내기", exact: true }).click();
    await expect(owner.getByRole("log")).toContainText("작성 중인 답장");
    expect(
      await member.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBeTruthy();
    await member.reload();
    await expect(member.getByRole("log")).toContainText("작성 중인 답장");
    await expect(member.getByLabel("방 알림")).toHaveValue("mentions");
  } finally {
    await web.close();
    await mobile.close();
  }
});

test("대화 보관 기간은 확인 창에서 확인해야 바뀐다", async ({ page }) => {
  await signInWithPassword(page, "hr-admin");
  await page.goto("/chat");
  await page.getByRole("button", { name: "채팅 보관 설정" }).click();
  const days = page.getByLabel("대화 보관 기간");
  await expect(days).toHaveValue("0");
  let saves = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/chat"))
      saves++;
  });
  const dialog = page.getByRole("dialog", {
    name: "30일 이전 대화가 삭제됩니다. 보관 기간을 변경할까요?",
  });
  await days.selectOption("30");
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(dialog).toBeHidden();
  await expect(days).toHaveValue("0");
  expect(saves).toBe(0);
  await days.selectOption("30");
  await dialog.getByRole("button", { name: "확인" }).click();
  await expect(days).toHaveValue("30");
  expect(saves).toBe(1);
  // 무기한으로 되돌릴 때는 지우는 대화가 없어 묻지 않는다.
  await days.selectOption("0");
  await expect(days).toHaveValue("0");
  await expect(days).toBeEnabled();
  expect(saves).toBe(2);
});
