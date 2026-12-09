import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { signInWithPassword } from "./login";

test("재무 담당자가 자산 분류, 취득, 월별 상각을 원장과 대사한다", async ({
  page,
}) => {
  const prefix = randomUUID().slice(0, 8),
    name = "검사장비 " + prefix;
  await signInWithPassword(page, "finance-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/assets");
  await page.getByRole("button", { name: "자산분류", exact: true }).click();
  await page.getByLabel("코드", { exact: true }).fill("C" + prefix);
  await page.getByLabel("이름", { exact: true }).fill("분류 " + prefix);
  await page.getByLabel("내용연수(개월)").fill("2");
  await page
    .getByRole("combobox", { name: "자산 계정", exact: true })
    .selectOption({ label: "1500 / 기계장치" });
  await page
    .getByRole("combobox", { name: "상각비 계정", exact: true })
    .selectOption({ label: "5200 / 감가상각비" });
  await page
    .getByRole("combobox", { name: "상각누계액 계정", exact: true })
    .selectOption({ label: "1510 / 감가상각누계액" });
  await page.getByRole("button", { name: "분류 등록", exact: true }).click();
  await expect(page.getByText("자산분류를 등록했습니다.")).toBeVisible();
  await page.getByRole("button", { name: "자산 취득", exact: true }).click();
  await page.getByLabel("코드", { exact: true }).fill("A" + prefix);
  await page.getByLabel("이름", { exact: true }).fill(name);
  await page
    .getByRole("combobox", { name: "자산분류", exact: true })
    .selectOption({ label: "C" + prefix + " / 분류 " + prefix });
  await page.getByLabel("취득일").fill("2025-01-01");
  await page.getByLabel("사용 시작일").fill("2025-01-02");
  await page.getByLabel("취득가액").fill("100000");
  await page.getByLabel("잔존가액").fill("10000");
  await page
    .getByRole("combobox", { name: "지급 계정", exact: true })
    .selectOption({ label: "1010 / 보통예금" });
  await page.getByRole("button", { name: "취득 전기", exact: true }).click();
  const openAsset = page.getByRole("button", { name, exact: true });
  await openAsset.click();
  await page.getByRole("button", { name: "2025-01-31 상각 전기" }).click();
  await expect(page.getByRole("row").filter({ hasText: name })).toContainText(
    "55,000",
  );
  await expect(
    page.getByRole("region", { name: "감가상각 이력" }),
  ).toContainText("45,000");
});
