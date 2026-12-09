import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("프로젝트와 작업을 등록하고 투입시간의 원가를 확인한다", async ({
  page,
}) => {
  await signInWithPassword(page, "sales-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/projects");
  const title = "가상 프로젝트 " + randomUUID().slice(0, 8);
  await page
    .getByRole("button", { name: "프로젝트 등록", exact: true })
    .click();
  await page.getByRole("textbox", { name: "이름", exact: true }).fill(title);
  await page
    .getByRole("combobox", { name: "책임자" })
    .selectOption({ index: 1 });
  await page
    .getByRole("textbox", { name: "예산(KRW)", exact: true })
    .fill("50000");
  await page
    .getByRole("button", { name: "프로젝트 등록", exact: true })
    .click();
  const detail = page.getByRole("region", { name: title });
  await expect(detail).toBeVisible();
  await detail.getByRole("button", { name: "작업 등록" }).click();
  await page
    .getByRole("textbox", { name: "이름", exact: true })
    .fill("가상 현장 설치");
  await page
    .getByRole("combobox", { name: "책임자" })
    .selectOption({ index: 1 });
  await page.getByRole("button", { name: "작업 등록" }).click();
  await detail.getByRole("button", { name: "작업 시작" }).click();
  await page.getByRole("button", { name: "작업 시작" }).click();
  await detail.getByRole("button", { name: "투입시간 등록" }).click();
  await page
    .getByRole("combobox", { name: "투입 사원" })
    .selectOption({ index: 1 });
  await page.getByLabel("투입일").fill("2026-11-29");
  await page.getByRole("spinbutton", { name: "투입시간(분)" }).fill("30");
  await page.getByRole("textbox", { name: "시간당 원가(KRW)" }).fill("80001");
  await page.getByRole("button", { name: "투입시간 등록" }).click();
  await expect(detail.getByText("₩40,001", { exact: true })).toBeVisible();
  await expect(detail.getByText("₩9,999", { exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "작업 완료" }).click();
  await page.getByRole("button", { name: "작업 완료" }).click();
  await expect(
    detail.getByRole("button", { name: "투입시간 등록" }),
  ).toHaveCount(0);
  await expect(detail.getByText("1 / 1", { exact: true })).toBeVisible();
});
