import { describe, it, expect } from "vitest";
import {
  depreciationDate,
  depreciationThrough,
} from "../../packages/core/assets";
describe("고정자산 월별 정액상각", () => {
  it("사용 개시월 말일부터 계산하고 마지막 회차는 잔존가액을 보존한다", () => {
    expect(depreciationDate("2024-02-29", 1)).toBe("2024-02-29");
    expect(depreciationDate("2024-12-19", 2)).toBe("2025-01-31");
    const charged = [1, 2, 3].map(
      (p) =>
        depreciationThrough("10001", "1", 3, p) -
        depreciationThrough("10001", "1", 3, p - 1),
    );
    expect(charged).toEqual([3333n, 3333n, 3334n]);
  });
  it("원 단위 정수를 유효숫자 손실 없이 처리한다", () =>
    expect(depreciationThrough("9999999999999999", "1", 60, 60)).toBe(
      9999999999999998n,
    ));
});
