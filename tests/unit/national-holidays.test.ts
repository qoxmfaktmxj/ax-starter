import { expect, it } from "vitest";
import vectors from "../../crates/rules/tests/fixtures/national-holidays.json";
import { nationalHolidayYears } from "../../packages/core/national-holidays";

it("화면의 연도 목록은 서버 데이터셋의 연도와 같다", () => {
  expect(nationalHolidayYears).toEqual(
    Object.keys(vectors.dataset.years).map(Number),
  );
});
