import { describe, expect, it } from "vitest";
import {
  availableShortcuts,
  groupwareMenu,
} from "../../apps/web/app/home/navigation";

describe("권한별 업무 목적지", () => {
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
});
