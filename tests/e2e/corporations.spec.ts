import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("법인 기준에서 등록한 법인을 부서에 배정하고 시작일 전후 소속을 확인한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  await page.goto("/org-master");
  const code = "C-" + randomUUID().slice(0, 8).toUpperCase(),
    name = "가상법인 " + code;
  // 독립 부서를 만들어 같은 조직을 쓰는 다른 업무의 소속 이력을 보존한다.
  const department = page.getByRole("region", {
    name: "부서 등록",
    exact: true,
  });
  await department.getByLabel("부서 코드").fill(code);
  await department.getByLabel("부서 이름").fill("검사부서 " + code);
  await department.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("부서 정보를 저장했습니다.")).toBeVisible();
  await page.getByRole("button", { name: "법인 기준", exact: true }).click();
  await page.getByLabel("법인 코드").fill(code);
  await page.getByLabel("법인명", { exact: true }).fill(name);
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("법인 정보를 저장했습니다.")).toBeVisible();
  await page
    .getByRole("button", { name: "부서 법인 소속", exact: true })
    .click();
  await page
    .getByRole("button", { name: new RegExp("검사부서 " + code) })
    .click();
  await page
    .getByLabel("배정 법인")
    .selectOption({ label: code + " / " + name });
  await page.getByLabel("소속 시작일").fill("2020-01-01");
  await page.getByLabel("배정 근거").fill("검증용 창립 발령");
  await page.getByRole("button", { name: "소속 배정", exact: true }).click();
  await expect(
    page.getByText("부서의 법인 소속을 저장했습니다."),
  ).toBeVisible();
  await page.getByLabel("조회 기준일").fill("2019-12-31");
  await expect(
    page.getByRole("button", { name: new RegExp("검사부서 " + code) }),
  ).toContainText("법인 미배정");
  await page.getByLabel("조회 기준일").fill("2020-01-01");
  await expect(
    page.getByRole("button", { name: new RegExp("검사부서 " + code) }),
  ).toContainText(name);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
