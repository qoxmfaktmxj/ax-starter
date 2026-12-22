import { expectGridHeading } from "./grid-heading";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("인사 담당자는 기준을 등록하고 좁은 화면에서 사원을 조회한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInWithPassword(page, "hr-admin");
  await page.goto("/hr-register");
  await expect(
    page.getByRole("heading", { name: "인사 기준관리" }),
  ).toBeVisible();
  const kind = page.getByRole("combobox", { name: "구분" });
  await expect(kind).toBeVisible();
  expect(
    await kind.evaluate((select) => {
      const label = (select as HTMLSelectElement).labels![0];
      const text = Array.from(label.childNodes).find(
        (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
      )!;
      const range = document.createRange();
      range.selectNodeContents(text);
      return range.getClientRects().length;
    }),
  ).toBe(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await kind.selectOption("POSITION");
  const code = "E2E-" + randomUUID().slice(0, 8).toUpperCase();
  await page.getByRole("textbox", { name: "코드" }).fill(code);
  await page.getByRole("textbox", { name: "명칭" }).fill("가상 직책");
  await page.getByRole("button", { name: "기준 등록" }).click();
  await expect(page.getByText("인사 기준을 등록했습니다.")).toBeVisible();

  // 사원관리와 같은 표 영역과 머리글을 쓴다.
  await expect(
    page.locator(".workspaceGridArea").getByRole("grid"),
  ).toBeVisible();
  await expectGridHeading(page.getByRole("columnheader", { name: "구분" }));

  await page.getByRole("button", { name: "발령 관리" }).click();
  await page.getByRole("textbox", { name: "사번/성명" }).fill("ZZ-QA-NOTFOUND");
  await page.getByRole("textbox", { name: "사번/성명" }).press("Enter");
  await expect(page.getByRole("combobox", { name: "대상 사원" })).toHaveValue(
    "",
  );
  await expect(
    page.getByRole("option", { name: "검색된 사원이 없습니다." }),
  ).toBeAttached();

  await page.getByRole("textbox", { name: "사번/성명" }).fill("E001");
  await page.getByRole("textbox", { name: "사번/성명" }).press("Enter");
  const employee = page.getByRole("combobox", { name: "대상 사원" });
  await expect(
    employee.getByRole("option", { name: /\(E001\)/ }),
  ).toBeAttached();
  await employee.selectOption({ index: 1 });
  await expect(page.getByRole("heading", { name: "발령 이력" })).toBeVisible();
  await expect(
    page
      .getByRole("combobox", { name: "직책" })
      .getByRole("option", { name: "가상 직책 (" + code + ")" }),
  ).toBeAttached();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});
