import { expect, test } from "@playwright/test";
import { signInToEmployees } from "./login";

test("창과 메뉴 배치가 바뀌어도 목록과 상세는 같은 높이이고 페이징이 창 안에 남는다", async ({
  page,
  context,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInToEmployees(page, "hr-admin");
  const grid = page.locator(".workspaceTablePanel");
  const detail = page.locator(".workspaceDetail");
  await grid.locator('.ag-row[row-index="0"] [col-id="name"]').first().click();
  await expect(detail.locator(".detailCard")).toBeVisible();
  for (const layout of ["side", "top"]) {
    await context.addCookies([
      { name: "ax-menu", value: layout, url: baseURL! },
    ]);
    await page.reload();
    await grid
      .locator('.ag-row[row-index="0"] [col-id="name"]')
      .first()
      .click();
    for (const [width, height] of [
      [1440, 900],
      [1152, 736],
      [1280, 620],
    ]) {
      await page.setViewportSize({ width, height });
      await expect
        .poll(async () => {
          const a = await grid.boundingBox(),
            b = await detail.boundingBox();
          return (
            !!a &&
            !!b &&
            b.x >= a.x + a.width - 1 &&
            Math.abs(a.y - b.y) <= 1 &&
            Math.abs(a.height - b.height) <= 1 &&
            a.y + a.height <= height
          );
        })
        .toBe(true);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const root = document.documentElement,
              content = document.querySelector(".workspaceContent")!;
            return (
              document.body.scrollWidth <= innerWidth &&
              root.scrollHeight <= innerHeight + 1 &&
              content.scrollHeight <= content.clientHeight + 1
            );
          }),
        )
        .toBe(true);
      await expect(grid.locator(".ag-paging-panel")).toBeInViewport({
        ratio: 1,
      });
      await detail.evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await expect(detail.locator(".selectedExport")).toBeInViewport();
    }
  }
});
