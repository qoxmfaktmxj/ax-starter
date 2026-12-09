import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";
import { openWorkspacePage } from "./workspace-navigation";

test("교육 과정과 회차를 등록하고 기존 신청 화면에서 선택한 회차를 상신한다", async ({
  page,
}) => {
  const code = "T-" + randomUUID().slice(0, 8).toUpperCase();
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  await openWorkspacePage(page, "교육");
  await page.getByRole("button", { name: "교육 과정 관리" }).click();
  const course = page.getByRole("region", { name: "교육 과정 등록" });
  await course.getByLabel("과정 코드").fill(code);
  await course.getByLabel("과정명").fill("합성 교육 " + code);
  await course.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("교육 과정을 저장했습니다.")).toBeVisible();

  await page.getByRole("button", { name: "교육 회차 관리" }).click();
  const offering = page.getByRole("region", { name: "교육 회차 개설" });
  await offering
    .getByRole("combobox", { name: "교육 과정", exact: true })
    .selectOption({ label: code + " / 합성 교육 " + code });
  await offering.getByLabel("회차 코드").fill(code);
  await offering.getByLabel("모집 종료일").fill("2099-12-29");
  await offering.getByLabel("교육 시작일").fill("2099-12-30");
  await offering.getByLabel("교육 종료일").fill("2099-12-31");
  await offering.getByLabel("정원", { exact: true }).fill("1");
  await offering.getByLabel("신청 접수").check();
  await offering.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("교육 회차를 저장했습니다.")).toBeVisible();

  await page.getByRole("button", { name: "교육 신청과 이력" }).click();
  await page
    .getByRole("region", { name: "모집 중인 교육" })
    .getByRole("listitem")
    .filter({ hasText: code })
    .getByRole("button", { name: "신청서 작성" })
    .click();
  await expect(page).toHaveURL(/my-requests\?new=1&course=TR/);
  await page
    .getByRole("textbox", { name: /신청 사유/ })
    .fill("합성 교육 회차의 결재 호환 검증");
  await page.getByRole("button", { name: "검토하기" }).click();
  await expect(page.getByRole("region", { name: "상신 결재선" })).toContainText(
    "교육 담당자",
  );
  await page.getByRole("button", { name: "상신하기" }).click();
  await expect(page.getByRole("region", { name: "접수 상세" })).toContainText(
    code,
  );
  await page.goto("/training");
  await expect(
    page.getByRole("region", { name: "모집 중인 교육" }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "모집 중인 교육" }).getByText(code),
  ).toHaveCount(0);
});
