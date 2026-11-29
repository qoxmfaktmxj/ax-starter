import { chromium } from "playwright";
import { readFileSync } from "node:fs";

const [choice] = process.argv.slice(2);
if (!["approve", "deny"].includes(choice)) throw Error("Unknown decision");
const code = readFileSync(0, "utf8").trim();
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage();
  await page.goto("http://localhost:3297/desktop-link");
  await page.getByRole("button", { name: "SSO로 로그인" }).click();
  const subject = page.getByPlaceholder("Enter any user/subject");
  await subject.fill("org-manager");
  await subject.press("Enter");
  await page.getByLabel("기기 코드").fill(code);
  await page.getByRole("button", { name: "코드 확인" }).click();
  await page.getByText("org-manager", { exact: true }).waitFor();
  await page
    .getByRole("button", {
      name: choice === "approve" ? "기기 연결 승인" : "거부",
      exact: true,
    })
    .click();
  await page
    .getByText(
      choice === "approve"
        ? "연결을 승인했습니다."
        : "기기 연결을 거부했습니다.",
      { exact: false },
    )
    .waitFor();
} finally {
  await browser.close();
}
