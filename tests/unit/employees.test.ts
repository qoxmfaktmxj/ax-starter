import { expect, it } from "vitest";
import { batchSaveRequest } from "../../packages/contracts/employees";

it("사원 일괄 저장은 UUID 대소문자가 다른 동일 행을 거절하고 원문은 유지한다", () => {
  const requestId = "D0000000-0000-4000-8000-000000000001";
  const rowId = "E0000000-0000-4000-8000-000000000001";
  const update = {
    kind: "update",
    rowId,
    rowVersion: 1,
    values: { name: "김" },
  };
  const body = { requestId, changes: [update] };
  expect(batchSaveRequest.parse(body)).toEqual(body);
  const duplicate = batchSaveRequest.safeParse({
    requestId,
    changes: [
      update,
      { kind: "delete", rowId: rowId.toLowerCase(), rowVersion: 1 },
    ],
  });
  expect(duplicate.error?.issues).toMatchObject([
    { path: ["changes", 1], message: "같은 행을 두 번 변경할 수 없습니다" },
  ]);
});
