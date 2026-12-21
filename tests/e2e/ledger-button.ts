import { expect, type Locator } from "@playwright/test";
import { textContrast } from "./text-contrast";

export async function expectBlueButton(button: Locator) {
  const fill = await button.evaluate(() => {
    const sample = document.createElement("span");
    sample.style.backgroundColor = "var(--color-primary-fill)";
    document.body.append(sample);
    const color = getComputedStyle(sample).backgroundColor;
    sample.remove();
    return color;
  });
  await expect(button).toHaveCSS("background-color", fill);
  await expect(button).toHaveCSS("color", "rgb(255, 255, 255)");
  expect(await button.evaluate(textContrast)).toBeGreaterThanOrEqual(4.5);
}
