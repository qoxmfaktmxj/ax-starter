import assert from "node:assert/strict";
import { employeeFlow } from "./employee-flow.ts";
import { randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const origin = process.env.AX_TEST_ORIGIN ?? "http://localhost:3194";
assert.equal(
  (await (await fetch(origin + "/api/runtime-config")).json()).profile,
  "test",
);
const profile = await mkdtemp(join(tmpdir(), "ax-workspace-device-"));
const proc = spawn(process.env.AX_WINDOWS_EXE, [], {
  windowsHide: true,
  env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: profile,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      "--remote-debugging-address=127.0.0.1 --remote-debugging-port=19468",
  },
});
const ended = once(proc, "exit");
const browser = await chromium.launch({ channel: "chrome" });
let app;
try {
  for (let i = 0; i < 100; i++) {
    try {
      app = await chromium.connectOverCDP("http://127.0.0.1:19468", {
        timeout: 400,
      });
      break;
    } catch {
      await delay(100);
    }
  }
  assert.ok(app, "WebView2 연결");
  const page = app.contexts()[0].pages()[0];
  await page.getByRole("button", { name: "SSO로 로그인" }).click();
  const code = page.getByLabel("기기 코드", { exact: true });
  await code.waitFor();
  const link = await page
    .getByRole("link", { name: "기본 브라우저 열기" })
    .getAttribute("href");
  assert.equal(link, "/desktop-link");
  const reviewer = await browser.newPage();
  await reviewer.goto(origin + link);
  await reviewer.getByRole("button", { name: "SSO로 로그인" }).click();
  await reviewer.getByPlaceholder("Enter any user/subject").fill("org-manager");
  await reviewer.getByPlaceholder("Enter any user/subject").press("Enter");
  await reviewer.getByLabel("기기 코드").fill(await code.textContent());
  await reviewer.getByRole("button", { name: "코드 확인" }).click();
  let cookieOnly = false;
  await page.route("**/api/auth/device/token", async (route) => {
    const response = await route.fetch();
    if (response.status() === 200) {
      const payload = await response.json();
      cookieOnly =
        payload.authorized === true &&
        Object.keys(payload).length === 1 &&
        (response.headers()["set-cookie"] ?? "")
          .toLowerCase()
          .includes("httponly");
    }
    await route.fulfill({ response });
  });
  await reviewer.getByRole("button", { name: "기기 연결 승인" }).click();

  await page.getByRole("heading", { name: "그룹웨어", exact: true }).waitFor();
  assert.ok(cookieOnly, "기기 세션은 HttpOnly 쿠키로만 전달");
  const auth = await page.evaluate(async () => ({
    me: await (await fetch("/api/me")).json(),
    reviewer: await (await fetch("/api/desktop-reviewer")).json(),
  }));
  assert.equal(auth.me.dataScope, "ORG");
  assert.equal(auth.reviewer.status, "sign-in");
  await page.goto(origin + "/employees");
  await page.getByText("전체 12건", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("columnheader", { name: "월급" }).count(),
    0,
  );
  console.log(
    "WebView2 기기 코드/브라우저 SSO 승인, HttpOnly 세션, 기기 재승인 차단, 조직 조회 확인",
  );
  await employeeFlow(page, origin, "E002");
  console.log("Windows 실창 사원 검색, 상세 수정, 저장과 재조회 확인");
  const c = await browser.newContext({
    baseURL: origin,
    extraHTTPHeaders: { Origin: origin },
  });
  assert.equal(
    (
      await c.request.post("/api/auth/sign-in/username", {
        data: {
          username: "hr-admin",
          password: process.env.LOCAL_FIXTURE_PASSWORD,
        },
      })
    ).status(),
    200,
  );
  const emp = (
    await (await c.request.get("/api/chat?view=people&q=E002")).json()
  ).people[0];
  const title = "AX 수신 " + randomUUID().slice(0, 8);
  const cmd = async (data) => {
    const r = await c.request.post("/api/chat", {
      data: { ...data, requestId: randomUUID() },
    });
    assert.equal(r.status(), 200);
    return r.json();
  };
  const room = await cmd({ action: "create", title, employeeIds: [emp.id] });
  await cmd({
    action: "send",
    roomId: room.roomId,
    body: "알림에서 숨길 본문",
  });
  function notifications() {
    const ps =
      "$h=[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]::History; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ConvertTo-Json -Compress -InputObject @($h.GetHistory('com.axstarter.workspace.test') | ForEach-Object {$_.Content.GetXml()})";
    return JSON.parse(
      execFileSync("powershell", ["-NoProfile", "-Command", ps], {
        encoding: "utf8",
      }),
    );
  }
  let xml;
  for (let i = 0; i < 18; i++) {
    xml = notifications().find((x) => x.includes(title));
    if (xml) break;
    await delay(300);
  }
  assert.ok(xml, "Windows 알림 센터에 방 제목이 있어야 합니다");
  assert.ok(!xml.includes("알림에서 숨길 본문"));
  execFileSync("powershell", [
    "-NoProfile",
    "-File",
    "tests/clients/activate-notification.ps1",
    "-RoomId",
    room.roomId,
    "-AppProcess",
    String(proc.pid),
  ]);
  await page.waitForURL(origin + "/chat?room=" + room.roomId);
  await page.bringToFront();
  await page.getByRole("log").getByText("알림에서 숨길 본문").waitFor();
  await page
    .getByRole("textbox", { name: "메시지", exact: true })
    .fill("윈도우 답장");
  await page.getByRole("button", { name: "보내기", exact: true }).click();
  await page.getByRole("log").getByText("윈도우 답장").waitFor();
  console.log(
    "Windows 알림 수신, 본문 비노출, 최소화 창 복원, 대상 방 열기와 답장 확인",
  );
  await page
    .getByRole("button", { name: "로그아웃", exact: true })
    .first()
    .click();
  await page.getByLabel("아이디").waitFor();
  assert.equal(
    await page.evaluate(async () => (await fetch("/api/me")).status),
    401,
  );
} finally {
  if (app) await app.close();
  proc.kill();
  await Promise.race([ended, delay(2000)]);
  await browser.close();
}
