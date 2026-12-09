import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("채용 담당자는 공고를 등록하고 지원자를 면접과 합격 단계로 진행한다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await page.goto("/recruiting");
  await expect(page.getByRole("heading", { name: "채용/입사" })).toBeVisible();
  const code = "QA-" + randomUUID().slice(0, 8).toUpperCase();
  await page.getByRole("textbox", { name: "코드" }).fill(code);
  await page.getByRole("textbox", { name: "공고명" }).fill("가상 채용");
  await page
    .getByRole("combobox", { name: "채용 조직" })
    .selectOption({ index: 1 });
  await page.getByRole("textbox", { name: "직책" }).fill("담당");
  await page.getByRole("button", { name: "공고 등록" }).click();
  await page.getByRole("textbox", { name: "성명" }).fill("가상 지원자");
  await page
    .getByRole("textbox", { name: "이메일" })
    .fill(code.toLowerCase() + "@example.test");
  await page.getByRole("button", { name: "지원자 등록" }).click();
  await page.getByLabel("면접 일시 (한국 시간)").fill("2024-02-12T10:30");
  await page.getByRole("button", { name: "면접 등록" }).click();
  await page.getByRole("button", { name: "합격 처리", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "사원 원장 등록" }),
  ).toBeVisible();
});
