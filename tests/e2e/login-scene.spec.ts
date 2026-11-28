import { expect, test } from "@playwright/test";

for (const [width, height] of [
  [1440, 900],
  [390, 844],
  [320, 568],
]) {
  test(`정적 ISU 로그인 ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    await page.goto("/login");
    const mark = page.getByRole("img", { name: "이수그룹" });
    await expect(mark).toBeVisible();
    await expect(mark).toHaveJSProperty("complete", true);
    expect(
      await mark.evaluate((node) => (node as HTMLImageElement).naturalWidth),
    ).toBeGreaterThan(0);
    await expect(
      page.getByRole("button", { name: "로그인", exact: true }),
    ).toBeInViewport();
    await expect(page.locator("canvas")).toHaveCount(0);
    expect(
      requests.filter((url) =>
        /\/login-scene\/|\.glb\b|draco|three\.module/i.test(url),
      ),
    ).toEqual([]);
    const transition = await page.locator(".loginBand").evaluate((band) => {
      const style = getComputedStyle(band, "::after");
      return [style.width, style.backgroundImage];
    });
    expect(transition[0]).toBe("28px");
    expect(transition[1]).toContain("110deg");
    expect(transition[1]).toContain("rgb(221, 235, 198)");
    await page.screenshot({ path: `output/isu-login/login-${width}.png` });
  });
}

test("배경 빛은 한 번 지나가고 모션 감소 설정에서는 정지한다", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/login");
  const artwork = page.locator(".loginArtwork");
  const motion = () =>
    artwork.evaluate((node) => {
      const style = getComputedStyle(node, "::before");
      return [style.animationName, style.animationIterationCount];
    });
  expect(await motion()).toEqual(["loginLight", "1"]);
  await page.getByLabel("아이디").fill("test");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect((await motion())[0]).toBe("none");
  await expect(page.getByLabel("아이디")).toHaveValue("test");
});
