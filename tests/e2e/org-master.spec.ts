import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";
import { openWorkspacePage } from "./workspace-navigation";

test("좁은 화면에서 부서를 만들고 조직도의 상위 부서 관계를 확인한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 780 });
  const prefix = "ORG-" + randomUUID().slice(0, 8).toUpperCase();
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  await openWorkspacePage(page, "조직 기준관리");
  const create = page.getByRole("region", { name: "부서 등록" });
  await create.getByLabel("부서 코드").fill(prefix + "-A");
  await create.getByLabel("부서 이름").fill("가상 상위 부서");
  await create.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("부서 정보를 저장했습니다.")).toBeVisible();

  await page.getByRole("button", { name: "새 부서" }).click();
  await create.getByLabel("부서 코드").fill(prefix + "-B");
  await create.getByLabel("부서 이름").fill("가상 하위 부서");
  await create.getByRole("combobox", { name: "상위 부서" }).selectOption({
    label: prefix + "-A / 가상 상위 부서",
  });
  await create.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByText("부서 정보를 저장했습니다.")).toBeVisible();

  const tree = page.getByRole("region", { name: "조직도" });
  await expect(
    tree.getByRole("button", { name: new RegExp(prefix + "-B") }),
  ).toBeVisible();
  await tree.getByRole("button", { name: new RegExp(prefix + "-A") }).click();
  const edit = page.getByRole("region", { name: "부서 수정" });
  await expect(edit.getByLabel("부서 코드")).toHaveValue(prefix + "-A");
  await expect(
    edit.getByRole("option", { name: new RegExp(prefix + "-B") }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});
