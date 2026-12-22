import { expect, type Locator } from "@playwright/test";
import { textContrast } from "./text-contrast";

/** DataGrid와 table의 머리글이 브랜드 색 대신 같은 중립면, 글자 크기를 쓰는지 확인한다. */
export async function expectGridHeading(heading: Locator) {
  const expected = await heading.evaluate(() => {
    const sample = document.createElement("span");
    sample.style.backgroundColor = "var(--grid-heading-surface)";
    sample.style.fontSize = "var(--grid-font-size)";
    document.body.append(sample);
    const { backgroundColor, fontSize } = getComputedStyle(sample);
    sample.remove();
    return { backgroundColor, fontSize };
  });
  expect(expected.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  // AG Grid는 머리글 행의 ::after에, table은 th에 면을 칠한다.
  const actual = await heading.evaluate((element) => {
    const row = element.closest(".ag-header-row");
    return {
      backgroundColor: (row
        ? getComputedStyle(row, "::after")
        : getComputedStyle(element)
      ).backgroundColor,
      fontSize: getComputedStyle(element).fontSize,
    };
  });
  expect(actual).toEqual(expected);
  expect(await heading.evaluate(textContrast)).toBeGreaterThanOrEqual(4.5);
}
