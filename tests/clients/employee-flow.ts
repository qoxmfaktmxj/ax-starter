import { expect, type Page, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";

export async function employeeFlow(
  page: Page,
  origin: string,
  employeeNo: string,
  { mobile = false } = {},
) {
  await page.goto(origin + "/employees");
  const search = page.getByRole("form", { name: "사원 검색" });
  const detail = page.getByRole("complementary", { name: "상세와 작업" });
  const dialog = page.getByRole("dialog", { name: "사원 정보 수정" });
  async function activate(locator: Locator) {
    if (!mobile) {
      await locator.click();
      return;
    }
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    if (!box) throw Error("터치할 항목을 찾을 수 없습니다.");
    const session = await page.context().newCDPSession(page);
    try {
      await session.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
      });
      await session.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
    } finally {
      await session.detach();
    }
  }
  async function find() {
    await search.getByLabel("사번", { exact: true }).fill(employeeNo);
    await search.getByRole("button", { name: "조회", exact: true }).click();
    await expect(page.getByText("전체 1건", { exact: true })).toBeVisible();
    const cell = page.getByRole("gridcell", { name: employeeNo, exact: true });
    await activate(cell);
    await expect(detail.locator(".detailCard")).toContainText(employeeNo);
    if (mobile)
      await activate(
        page.getByRole("link", {
          name: new RegExp(employeeNo + ".*상세 보기"),
        }),
      );
  }
  async function edit() {
    await detail.getByRole("button", { name: "수정", exact: true }).click();
    await expect(dialog).toBeVisible();
    return dialog.getByLabel("이름", { exact: true });
  }
  async function save(value: string) {
    await dialog.getByLabel("이름", { exact: true }).fill(value);
    await dialog.getByRole("button", { name: "저장", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(detail.getByText(value, { exact: true })).toBeVisible();
    if (mobile) await activate(detail.getByRole("link", { name: "목록으로" }));
    await expect(
      page.getByRole("row").filter({ hasText: employeeNo }),
    ).toContainText(value);
    await expect(search.getByLabel("사번", { exact: true })).toHaveValue(
      employeeNo,
    );
  }
  await find();
  const name = await edit();
  const original = await name.inputValue();
  const next = "검증-" + randomUUID().slice(0, 6);
  await save(next);
  try {
    await page.reload();
    await find();
    await expect(await edit()).toHaveValue(next);
    if (mobile)
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
  } finally {
    if (!(await dialog.isVisible())) await edit();
    await save(original);
  }
}
