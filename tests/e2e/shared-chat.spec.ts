import { test, expect } from "@playwright/test";
import { signInWithPassword } from "./login";
import { randomUUID } from "node:crypto";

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
