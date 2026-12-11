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
    const exhibit = page.locator(".loginExhibit");
    await expect(exhibit).toHaveText("");
    await exhibit
      .locator("img")
      .evaluate((image: HTMLImageElement) => image.decode());
    expect((await exhibit.boundingBox())?.height).toBe(
      (await exhibit.locator("img").boundingBox())?.height,
    );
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
    await page.screenshot({ path: `output/isu-login/login-${width}.png` });
  });
}

test("CI 매뉴얼에 없는 띠와 테두리 없이 공식 심볼과 슬로건 조합이 표시된다", async ({
  page,
}) => {
  await page.goto("/login");
  const signature = page.getByRole("img", {
    name: "이수그룹 - Challenge the Future, Share the Future",
  });
  await expect(signature).toHaveAttribute("src", "/images/isu-signature.svg");
  const colors = await signature.evaluate(async (image) => {
    const response = await fetch((image as HTMLImageElement).currentSrc);
    const svg = new DOMParser().parseFromString(
      await response.text(),
      "image/svg+xml",
    );
    return ["challenge", "share"].map((id) => [
      ...new Set(
        Array.from(svg.querySelectorAll("#" + id + " path"), (path) =>
          path.getAttribute("fill"),
        ),
      ),
    ]);
  });
  expect(colors).toEqual([["#99CA3C"], ["#008FD4"]]);
  await expect(page.locator(".loginBand")).toHaveCount(0);
  const artwork = page.locator(".loginArtwork");
  await expect(artwork).toHaveCSS("background-image", "none");
  expect(
    await artwork.evaluate(
      (el) => getComputedStyle(el, "::before").animationName,
    ),
  ).toBe("none");
  expect(
    await page
      .locator(".loginPage")
      .evaluate((el) => getComputedStyle(el, "::before").content),
  ).toBe("none");
});
