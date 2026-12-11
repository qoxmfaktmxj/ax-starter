import { describe, expect, it } from "vitest";
import {
  availableShortcuts,
  canSeeSeverance,
  groupwareMenu,
} from "../../apps/web/app/home/navigation";

describe("권한별 업무 목적지", () => {
  it("급여 기준은 읽기 권한이 있는 조직 또는 전사 급여 담당자에게 표시한다", () => {
    const visible = (scope: "SELF" | "ORG" | "ALL", salaryRead: boolean) =>
      availableShortcuts(["payroll.manage"], {
        dataScope: scope,
        salaryRead,
      }).some((item) => item.href === "/pay-profiles");
    expect(visible("SELF", true)).toBe(false);
    expect(visible("ORG", false)).toBe(false);
    expect(visible("ORG", true)).toBe(true);
    expect(visible("ALL", true)).toBe(true);
  });
  it("구매 신청자는 교육 초안과 결재 처리를 보지 않고 상신한 요청을 조회한다", () => {
    const rows = availableShortcuts(["purchase.request", "mail.use"]);
    expect(rows.map((row) => row.href)).toEqual([
      "/purchasing",
      "/approvals?box=mine",
      "/mail",
    ]);
    expect(
      groupwareMenu(rows, "/approvals?box=mine&id=example")
        .filter((row) => row.active)
        .map((row) => row.href),
    ).toEqual(["/approvals?box=mine"]);
  });
  it("처리 이력은 내 결재함에 속하고 업무 권한 없는 사용자는 업무명이 보이지 않는다", () => {
    expect(availableShortcuts([])).toHaveLength(0);
    const rows = availableShortcuts(["approval.decide", "education.draft"]);
    for (const url of [
      "/approvals",
      "/approvals?box=processed",
      "/approvals?box=pending&id=example",
    ]) {
      expect(
        groupwareMenu(rows, url)
          .filter((row) => row.active)
          .map((row) => row.href),
      ).toEqual(["/approvals?box=pending"]);
    }
  });
  it("퇴직금은 전사 범위와 급여 읽기, 두 업무 권한이 모두 필요하다", () => {
    const permissions = ["retirement.manage", "payroll.manage"] as const;
    const salary = { read: true, write: false, export: false };
    const account = { dataScope: "ALL" as const, fields: { salary } };
    const otherLinks = ["/payroll", "/retirement"];
    const payrollLinks = ["/payroll", "/pay-profiles", "/retirement"];
    expect(availableShortcuts(permissions).map(({ href }) => href)).toEqual(
      otherLinks,
    );
    expect(
      availableShortcuts(permissions, { ...account, dataScope: "ORG" }).map(
        ({ href }) => href,
      ),
    ).toEqual(payrollLinks);
    expect(
      availableShortcuts(permissions, {
        dataScope: "ALL",
        salaryRead: false,
      }).map(({ href }) => href),
    ).toEqual(otherLinks);
    expect(
      availableShortcuts(permissions, account).map(({ href }) => href),
    ).toEqual([...payrollLinks, "/severance"]);
    expect(
      canSeeSeverance(permissions, { dataScope: "ALL", salaryRead: true }),
    ).toBe(true);
    expect(canSeeSeverance(["payroll.manage"], account)).toBe(false);
    expect(canSeeSeverance(["retirement.manage"], account)).toBe(false);
  });
});
