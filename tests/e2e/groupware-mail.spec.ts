import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { expect, test } from "@playwright/test";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { signInWithPassword } from "./login";
import { expectBlueButton } from "./ledger-button";

const partner = "partner@partner.example.test";
const admin = "hr-admin@ax.example.test";

test("그룹웨어 로그인에서 HR과 ERP의 실제 업무로 진입한다", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByText("ISU 그룹웨어", { exact: true })).toBeVisible();
  await signInWithPassword(page, "hr-admin");
  await expect(
    page.getByRole("heading", { name: "그룹웨어", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: "output/groupware/groupware-home.png" });
  const apps = page.getByRole("navigation", { name: "업무 시스템" });
  await apps.getByRole("link", { name: /HR 시스템/ }).click();
  await page
    .getByRole("region", { name: "업무 바로가기" })
    .getByRole("link", { name: "사원관리", exact: true })
    .click();
  await expect(page).toHaveURL("/employees");
  await page.getByRole("link", { name: "홈", exact: true }).click();
  await apps.getByRole("link", { name: /ERP 시스템/ }).click();
  await page
    .getByRole("region", { name: "업무 바로가기" })
    .getByRole("link", { name: "구매요청", exact: true })
    .click();
  await expect(page).toHaveURL("/purchasing");
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect(page).toHaveURL("/login");
  await signInWithPassword(page, "purchase-buyer");
  await expect(apps.getByRole("link", { name: /HR 시스템/ })).toBeVisible();
  await apps.getByRole("link", { name: /ERP 시스템/ }).click();
  await page
    .getByRole("region", { name: "업무 바로가기" })
    .getByRole("link", { name: "발주 대기", exact: true })
    .click();
  await expect(page).toHaveURL("/purchase-orders");
});

test("그룹웨어에서 외부 주소로 보내고 독립 사서함의 답장을 받아 다시 회신한다", async ({
  page,
}) => {
  const subject = "구매 일정 확인 " + randomUUID();
  await signInWithPassword(page, "hr-admin");
  await page
    .getByRole("navigation", { name: "업무 시스템" })
    .getByRole("link", { name: /메일/ })
    .click();
  await expect(page.getByText(admin, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "메일 쓰기" }).click();
  await page.getByLabel("받는 사람").fill(partner);
  await page.getByLabel("제목").fill(subject);
  await page.getByLabel("본문").fill("다음 주 납품 일정을 확인해 주세요.");
  await page.getByRole("button", { name: "보내기", exact: true }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "메일 서버가 발송 요청을 접수했습니다." }),
  ).toBeVisible();
  await page.getByRole("button", { name: new RegExp(subject) }).click();
  await expect(
    page.getByText("다음 주 납품 일정을 확인해 주세요.", { exact: true }),
  ).toBeVisible();

  const auth = { user: partner, pass: "fixture-mail" };
  const client = new ImapFlow({
    host: "groupware-mail",
    port: 3143,
    secure: false,
    doSTARTTLS: false,
    auth,
    logger: false,
  });
  const transport = nodemailer.createTransport({
    host: "groupware-mail",
    port: 3025,
    secure: false,
    ignoreTLS: true,
    auth,
  });
  await client.connect();
  try {
    await client.mailboxOpen("INBOX");
    async function readSubject(title: string) {
      const ids = await client.search({ subject: title }, { uid: true });
      if (!ids || !ids.length) return null;
      const uid = ids[ids.length - 1];
      const msg = await client.fetchOne(uid, { envelope: true }, { uid: true });
      // 본문이 하나인 text/plain 메일이라 1번이 본문이다. 전송 부호화는 ImapFlow가 푼다.
      const { content } = await client.download(uid, "1", { uid: true });
      if (!msg || !content) return null;
      return { ...msg.envelope, text: (await text(content)).trim() };
    }
    await expect
      .poll(async () => (await readSubject(subject))?.text)
      .toBe("다음 주 납품 일정을 확인해 주세요.");
    const first = await readSubject(subject);
    expect(first?.from?.[0].address).toBe(admin);
    await transport.sendMail({
      from: partner,
      to: admin,
      subject: "회신 " + subject,
      text: "화요일 오전에 가능합니다.",
      inReplyTo: first!.messageId,
    });
    await page
      .getByRole("group", { name: "편지함 선택" })
      .getByRole("button", { name: "받은편지함" })
      .click();
    await page
      .getByRole("button", { name: new RegExp("회신 " + subject) })
      .click();
    await expect(
      page.getByText("화요일 오전에 가능합니다.", { exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: "output/groupware/mail-mobile.png" });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.getByRole("button", { name: "답장", exact: true }).click();
    await expect(page.getByLabel("받는 사람")).toHaveValue(partner);
    await page.getByLabel("본문").fill("일정 확인했습니다.");
    await page.getByRole("button", { name: "보내기", exact: true }).click();
    await expect
      .poll(async () => (await readSubject("Re: 회신 " + subject))?.text)
      .toBe("일정 확인했습니다.");
  } finally {
    transport.close();
    client.close();
  }
});

test("메일 연결 오류에서 다시 조회하고 보내기 오류 뒤 작성 내용을 유지한다", async ({
  page,
}) => {
  await signInWithPassword(page, "purchase-user");
  await expect(page).toHaveURL("/");
  // 홈의 받은 메일 미리보기도 같은 주소를 부르므로 /mail 화면의 첫 조회만 실패시킨다.
  let failed = false;
  await page.route("**/api/mail?box=inbox&*", (route) => {
    if (failed || new URL(route.request().frame().url()).pathname !== "/mail")
      return route.continue();
    failed = true;
    return route.fulfill({
      status: 503,
      json: { message: "메일 서버에 연결할 수 없습니다." },
    });
  });
  await page.goto("/mail");
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "메일 서버에 연결할 수 없습니다.",
  );
  await page.getByRole("button", { name: "새로고침" }).click();
  await expect(page.getByText("받은 메일이 없습니다.")).toBeVisible();
  const compose = page.getByRole("button", { name: "메일 쓰기" });
  await expect(compose).toHaveCSS("height", "32px");
  await expectBlueButton(compose);
  await compose.hover();
  await expectBlueButton(compose);
  await compose.click();
  await page.getByLabel("받는 사람").fill(partner);
  await page.getByLabel("제목").fill("입력 보존 검사");
  await page.getByLabel("본문").fill("네트워크 연결을 기다립니다.");
  await page.route(
    "**/api/mail",
    (route) =>
      route.fulfill({
        status: 503,
        json: { message: "보내기 요청을 확인하지 못했습니다." },
      }),
    { times: 1 },
  );
  await page.getByRole("button", { name: "보내기", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "보내기 요청",
  );
  await expect(page.getByLabel("본문")).toHaveValue(
    "네트워크 연결을 기다립니다.",
  );
});
