import { test, expect } from "@playwright/test";
import { fixturePassword } from "./login";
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
    for (const [context, username] of [
      [web, "org-manager"],
      [mobile, "hr-admin"],
    ] as const) {
      const auth = await context.request.post("/api/auth/sign-in/username", {
        headers: { Origin: baseURL! },
        data: { username, password: fixturePassword() },
      });
      expect(auth.ok()).toBeTruthy();
    }
    const owner = await web.newPage(),
      member = await mobile.newPage();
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
