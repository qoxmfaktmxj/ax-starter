import { describe, expect, it } from "vitest";
import type { ReorganizationChange } from "../../packages/contracts/reorganization";
import {
  applyPlan,
  chartNodes,
  diffRows,
  footprint,
  orgState,
  overlaps,
  revertPlan,
  validatePlan,
  type OrgUnit,
} from "../../packages/core/reorganization";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [root, sales, ops, team, created] = [1, 2, 3, 4, 5].map(id);
const [e1, e2, e3] = [11, 12, 13].map(id);
const unit = (
  unitId: string,
  code: string,
  parentId: string | null,
  extra: Partial<OrgUnit> = {},
): OrgUnit => ({
  id: unitId,
  code,
  name: code + " 부서",
  parentId,
  closedOn: null,
  managerId: null,
  ...extra,
});
const base = () =>
  orgState(
    [
      unit(root, "ROOT", null),
      unit(sales, "SALES", root),
      unit(ops, "OPS", root),
      unit(team, "TEAM", sales),
    ],
    [
      [e1, sales],
      [e2, sales],
      [e3, team],
    ],
  );
const day = "2099-01-01";
const linked = { employees: new Set<string>(), orgs: new Set<string>() };

describe("조직개편안 상태 계산", () => {
  it("신설, 이름 변경, 이동, 폐지, 사원 이동을 원본을 바꾸지 않고 적용한다", () => {
    const state = base();
    const plan: ReorganizationChange[] = [
      {
        kind: "CREATE",
        orgId: created,
        code: "NEW",
        name: "신설팀",
        parentId: ops,
      },
      { kind: "RENAME", orgId: ops, name: "운영본부" },
      { kind: "MOVE", orgId: team, parentId: created },
      { kind: "ASSIGN", employeeId: e1, orgId: created },
      { kind: "ASSIGN", employeeId: e2, orgId: ops },
      { kind: "CLOSE", orgId: sales },
    ];
    expect(validatePlan(state, plan, linked)).toEqual([]);
    const next = applyPlan(state, plan, day);
    expect(next.units.get(created)).toMatchObject({
      parentId: ops,
      name: "신설팀",
    });
    expect(next.units.get(ops)?.name).toBe("운영본부");
    expect(next.units.get(team)?.parentId).toBe(created);
    expect(next.units.get(sales)?.closedOn).toBe(day);
    expect(next.members.get(e1)).toBe(created);
    expect(state.units.has(created)).toBe(false);
    expect(state.members.get(e1)).toBe(sales);

    const nodes = chartNodes(next);
    expect(nodes.map((n) => n.code)).toEqual(["NEW", "OPS", "ROOT", "TEAM"]);
    expect(nodes.find((n) => n.id === created)).toMatchObject({
      directCount: 1,
      totalCount: 2,
    });
    expect(nodes.find((n) => n.id === root)?.totalCount).toBe(3);

    const snapshots = new Map([...state.units.values()].map((u) => [u.id, u]));
    const reverted = revertPlan(next, plan, (orgId) => snapshots.get(orgId));
    expect(
      chartNodes(reverted).map((n) => [n.code, n.name, n.parentId]),
    ).toEqual(
      chartNodes(orgState([...state.units.values()], [])).map((n) => [
        n.code,
        n.name,
        n.parentId,
      ]),
    );
  });

  it("순환, 남은 사원/하위 부서가 있는 폐지, 중복 코드, 연결 사원을 거부한다", () => {
    const state = base();
    expect(
      validatePlan(
        state,
        [{ kind: "MOVE", orgId: sales, parentId: team }],
        linked,
      ),
    ).toEqual(["부서 계층이 순환합니다: SALES 부서"]);
    expect(
      validatePlan(state, [{ kind: "CLOSE", orgId: sales }], linked),
    ).toEqual([
      "하위 부서가 남아 있는 부서는 폐지할 수 없습니다: SALES 부서",
      "소속 사원이 남아 있는 부서는 폐지할 수 없습니다: SALES 부서 (2명)",
    ]);
    expect(
      validatePlan(
        state,
        [
          {
            kind: "CREATE",
            orgId: created,
            code: "OPS",
            name: "중복",
            parentId: null,
          },
          { kind: "RENAME", orgId: team, name: "TEAM 부서" },
        ],
        linked,
      ),
    ).toEqual([
      "이미 사용 중인 부서 코드입니다: OPS",
      "현재와 같은 부서 이름입니다: TEAM 부서",
    ]);
    expect(
      validatePlan(
        state,
        [
          { kind: "ASSIGN", employeeId: e1, orgId: ops },
          { kind: "ASSIGN", employeeId: e1, orgId: root },
        ],
        linked,
      ),
    ).toEqual(["같은 대상의 같은 변경을 한 개편안에 두 번 넣을 수 없습니다."]);
    expect(
      validatePlan(
        state,
        [{ kind: "ASSIGN", employeeId: e1, orgId: ops }],
        { employees: new Set([e1]), orgs: new Set() },
        new Map([[e1, "e1"]]),
      ),
    ).toEqual([
      "계정이 연결되었거나 조직 책임자인 사원은 개편안으로 이동할 수 없습니다: e1",
    ]);
    const closed = applyPlan(
      state,
      [{ kind: "CLOSE", orgId: ops }],
      "2098-01-01",
    );
    expect(
      validatePlan(
        closed,
        [{ kind: "ASSIGN", employeeId: e1, orgId: ops }],
        linked,
      ),
    ).toEqual(["폐지되었거나 없는 부서로 지정할 수 없습니다: OPS 부서"]);
    expect(
      validatePlan(state, [{ kind: "CLOSE", orgId: ops }], {
        employees: new Set(),
        orgs: new Set([ops]),
      }),
    ).toEqual(["계정이 연결된 부서는 폐지할 수 없습니다: OPS 부서"]);
  });

  it("다른 예약과 같은 대상 또는 폐지 부서를 참조하면 겹침으로 판정한다", () => {
    const state = base();
    const rename = footprint(state, [
      { kind: "RENAME", orgId: ops, name: "가" },
    ]);
    const move = footprint(state, [
      { kind: "MOVE", orgId: ops, parentId: null },
    ]);
    const assign = footprint(state, [
      { kind: "ASSIGN", employeeId: e3, orgId: ops },
    ]);
    const closeTeam = footprint(state, [
      { kind: "MOVE", orgId: team, parentId: ops },
    ]);
    const closeOps = footprint(state, [{ kind: "CLOSE", orgId: ops }]);
    const other = footprint(state, [
      { kind: "RENAME", orgId: root, name: "본사" },
    ]);
    expect(overlaps(rename, move)).toBe(true);
    expect(overlaps(assign, closeOps)).toBe(true);
    expect(overlaps(closeTeam, closeOps)).toBe(true);
    expect(overlaps(rename, other)).toBe(false);
  });

  it("변경 전후 비교 행을 부서명과 사원 표시로 만든다", () => {
    const state = base();
    const rows = diffRows(
      state,
      [
        {
          kind: "CREATE",
          orgId: created,
          code: "NEW",
          name: "신설팀",
          parentId: null,
        },
        { kind: "MOVE", orgId: team, parentId: created },
        { kind: "ASSIGN", employeeId: e1, orgId: ops },
        { kind: "CLOSE", orgId: ops },
      ],
      new Map([[e1, "E001 가상사원"]]),
    );
    expect(rows).toEqual([
      {
        kind: "CREATE",
        target: "NEW / 신설팀",
        before: "없음",
        after: "최상위 부서",
      },
      {
        kind: "MOVE",
        target: "TEAM / TEAM 부서",
        before: "SALES 부서",
        after: "신설팀",
      },
      {
        kind: "ASSIGN",
        target: "E001 가상사원",
        before: "SALES 부서",
        after: "OPS 부서",
      },
      {
        kind: "CLOSE",
        target: "OPS / OPS 부서",
        before: "운영",
        after: "폐지",
      },
    ]);
  });
});
