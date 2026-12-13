import { afterEach, describe, expect, it, vi } from "vitest";
import {
  documentNumber,
  documentPrefixes,
} from "../../packages/core/document-number";
import { likeContains } from "../../packages/core/search";
import { spreadsheetText } from "../../packages/core/spreadsheet";
import { businessDate } from "../../packages/core/time-zone";
import {
  conflict,
  forbidden,
  invalid,
  notFound,
} from "../../packages/server/errors";
import { appOrigin, isFixtureProfile } from "../../packages/server/runtime";

describe("documentNumber", () => {
  it("접두어와 8자리 순번으로 문서 번호를 만든다", () => {
    expect(documentNumber("purchaseOrder", 12n)).toBe("PO-00000012");
    expect(documentNumber("purchaseReturn", "7")).toBe("PR-00000007");
    expect(documentNumber("journal", 123456789)).toBe("JV-123456789");
  });

  it("접두어는 문서 종류마다 하나다", () => {
    const values = Object.values(documentPrefixes);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe("likeContains", () => {
  it("LIKE 와일드카드와 이스케이프 문자를 글자로 취급한다", () => {
    expect(likeContains("E0%1_\\")).toBe("%E0\\%1\\_\\\\%");
    expect(likeContains("홍길동")).toBe("%홍길동%");
  });
});

describe("spreadsheetText", () => {
  it("수식으로 해석될 수 있는 값은 작은따옴표를 붙여 글자로 둔다", () => {
    for (const value of ["=1+1", "+82", "-3", "@SUM(A1)", "\tx", "\rx"])
      expect(spreadsheetText(value)).toBe("'" + value);
  });

  it("일반 값과 빈 값은 그대로 둔다", () => {
    expect(spreadsheetText("홍길동")).toBe("홍길동");
    expect(spreadsheetText("")).toBe("");
    expect(spreadsheetText(null)).toBe("");
  });
});

describe("businessDate", () => {
  it("업무 기준 시간대의 날짜를 YYYY-MM-DD로 돌려준다", () => {
    // UTC 2026-12-31 15:00은 서울 2027-01-01 00:00이다.
    expect(businessDate(new Date("2026-12-31T15:00:00Z"))).toBe("2027-01-01");
    expect(businessDate(new Date("2026-12-31T14:59:59Z"))).toBe("2026-12-31");
  });
});

describe("server errors", () => {
  it("업무 오류의 상태 코드와 오류 코드를 한 곳에서 정한다", () => {
    expect(invalid("x")).toMatchObject({
      status: 422,
      code: "VALIDATION",
      message: "x",
    });
    expect(conflict("x")).toMatchObject({ status: 409, code: "CONFLICT" });
    expect(conflict("x", "VERSION_CONFLICT")).toMatchObject({
      status: 409,
      code: "VERSION_CONFLICT",
    });
    expect(notFound("x")).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(forbidden("x")).toMatchObject({ status: 403, code: "FORBIDDEN" });
  });
});

describe("runtime", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("local과 test만 fixture 프로필이다", () => {
    expect(isFixtureProfile("local")).toBe(true);
    expect(isFixtureProfile("test")).toBe(true);
    expect(isFixtureProfile("production")).toBe(false);
    expect(isFixtureProfile(undefined)).toBe(false);
  });

  it("APP_ORIGIN이 있으면 그 값을 쓴다", () => {
    vi.stubEnv("APP_ORIGIN", "https://ax.example.test");
    vi.stubEnv("APP_PROFILE", "production");
    expect(appOrigin()).toBe("https://ax.example.test");
  });

  it("fixture 프로필에서만 로컬 기본 주소를 쓴다", () => {
    vi.stubEnv("APP_ORIGIN", "");
    vi.stubEnv("APP_PROFILE", "local");
    expect(appOrigin()).toBe("http://host.docker.internal:3000");
    vi.stubEnv("APP_PROFILE", "production");
    expect(() => appOrigin()).toThrow(/APP_ORIGIN/);
  });
});
