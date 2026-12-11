import type {
  OrgChartNode,
  ReorganizationChange,
  ReorganizationDiffRow,
} from "../contracts/reorganization";

export type OrgUnit = {
  id: string;
  code: string;
  name: string;
  parentId: string | null;
  closedOn: string | null;
  managerId: string | null;
};
// members는 사원 ID별 소속 부서 ID다.
export type OrgState = {
  units: Map<string, OrgUnit>;
  members: Map<string, string>;
};
export type OrgSnapshot = Pick<
  OrgUnit,
  "name" | "parentId" | "closedOn" | "managerId"
>;
export type Linked = { employees: Set<string>; orgs: Set<string> };
export type Footprint = {
  targets: Set<string>;
  closes: Set<string>;
  refs: Set<string>;
};

export function orgState(
  units: OrgUnit[],
  members: Iterable<[string, string]>,
): OrgState {
  return {
    units: new Map(units.map((unit) => [unit.id, { ...unit }])),
    members: new Map(members),
  };
}

function copy(state: OrgState): OrgState {
  return orgState([...state.units.values()], state.members);
}

const open = (state: OrgState, id: string | null) => {
  const unit = id === null ? undefined : state.units.get(id);
  return unit && unit.closedOn === null ? unit : undefined;
};

export function applyPlan(
  state: OrgState,
  changes: ReorganizationChange[],
  effectiveOn: string,
): OrgState {
  const next = copy(state);
  for (const change of changes) {
    const unit = next.units.get(change.orgId);
    if (change.kind === "CREATE")
      next.units.set(change.orgId, {
        id: change.orgId,
        code: change.code,
        name: change.name,
        parentId: change.parentId,
        closedOn: null,
        managerId: null,
      });
    else if (change.kind === "ASSIGN")
      next.members.set(change.employeeId, change.orgId);
    else if (unit && change.kind === "RENAME") unit.name = change.name;
    else if (unit && change.kind === "MOVE") unit.parentId = change.parentId;
    else if (unit && change.kind === "CLOSE") {
      unit.closedOn = effectiveOn;
      unit.managerId = null;
    }
  }
  return next;
}

// 적용한 개편안을 되돌린다. 사원 소속은 발령 이력으로 따로 되돌린다.
export function revertPlan(
  state: OrgState,
  changes: ReorganizationChange[],
  snapshot: (orgId: string) => OrgSnapshot | undefined,
): OrgState {
  const previous = copy(state);
  for (const change of [...changes].reverse()) {
    if (change.kind === "ASSIGN") continue;
    if (change.kind === "CREATE") {
      previous.units.delete(change.orgId);
      continue;
    }
    const unit = previous.units.get(change.orgId);
    const before = snapshot(change.orgId);
    if (!unit || !before) continue;
    if (change.kind === "RENAME") unit.name = before.name;
    if (change.kind === "MOVE") unit.parentId = before.parentId;
    if (change.kind === "CLOSE") {
      unit.closedOn = before.closedOn;
      unit.managerId = before.managerId;
    }
  }
  return previous;
}

const keyOf = (change: ReorganizationChange) =>
  change.kind === "ASSIGN"
    ? "ASSIGN:" + change.employeeId
    : change.kind + ":" + change.orgId;

export function validatePlan(
  state: OrgState,
  changes: ReorganizationChange[],
  linked: Linked,
  labels: Map<string, string> = new Map(),
): string[] {
  const keys = new Set(changes.map(keyOf));
  if (keys.size !== changes.length)
    return ["같은 대상의 같은 변경을 한 개편안에 두 번 넣을 수 없습니다."];
  const issues: string[] = [];
  const closing = new Set(
    changes.filter((c) => c.kind === "CLOSE").map((c) => c.orgId),
  );
  const after = applyPlan(state, changes, "9999-12-31");
  const nameOf = (id: string) =>
    after.units.get(id)?.name ?? state.units.get(id)?.name ?? id;
  const codes = new Set([...state.units.values()].map((unit) => unit.code));
  for (const change of changes) {
    if (change.kind === "CREATE") {
      if (state.units.has(change.orgId) || codes.has(change.code))
        issues.push("이미 사용 중인 부서 코드입니다: " + change.code);
      codes.add(change.code);
      continue;
    }
    if (change.kind === "ASSIGN") {
      const current = state.members.get(change.employeeId);
      const label = labels.get(change.employeeId) ?? change.employeeId;
      if (current === undefined)
        issues.push("이동할 사원을 찾을 수 없습니다: " + label);
      else if (current === change.orgId)
        issues.push("현재와 같은 부서로 이동할 수 없습니다: " + label);
      if (
        linked.employees.has(change.employeeId) ||
        [...after.units.values()].some(
          (unit) =>
            unit.closedOn === null && unit.managerId === change.employeeId,
        )
      )
        issues.push(
          "계정이 연결되었거나 조직 책임자인 사원은 개편안으로 이동할 수 없습니다: " +
            label,
        );
      continue;
    }
    const unit = open(state, change.orgId);
    if (!unit) {
      issues.push(
        "변경할 부서를 찾을 수 없거나 이미 폐지되었습니다: " +
          nameOf(change.orgId),
      );
      continue;
    }
    if (closing.has(unit.id) && change.kind !== "CLOSE")
      issues.push("폐지할 부서에는 다른 변경을 함께 넣을 수 없습니다.");
    if (change.kind === "RENAME" && unit.name === change.name)
      issues.push("현재와 같은 부서 이름입니다: " + unit.name);
    if (change.kind === "MOVE" && unit.parentId === change.parentId)
      issues.push("현재와 같은 상위 부서입니다: " + unit.name);
  }
  if (issues.length) return issues;

  for (const change of changes) {
    if (change.kind === "CLOSE" || change.kind === "RENAME") continue;
    const target = change.kind === "ASSIGN" ? change.orgId : change.parentId;
    if (target !== null && !open(after, target))
      issues.push(
        "폐지되었거나 없는 부서로 지정할 수 없습니다: " + nameOf(target),
      );
    if (change.kind === "ASSIGN") continue;
    const seen = new Set<string>();
    for (let id: string | null = change.orgId; id !== null; ) {
      if (seen.has(id)) {
        issues.push("부서 계층이 순환합니다: " + nameOf(change.orgId));
        break;
      }
      seen.add(id);
      id = after.units.get(id)?.parentId ?? null;
    }
  }
  for (const orgId of closing) {
    const name = nameOf(orgId);
    if (
      [...after.units.values()].some(
        (unit) => unit.closedOn === null && unit.parentId === orgId,
      )
    )
      issues.push("하위 부서가 남아 있는 부서는 폐지할 수 없습니다: " + name);
    const remaining = [...after.members.values()].filter(
      (id) => id === orgId,
    ).length;
    if (remaining)
      issues.push(
        `소속 사원이 남아 있는 부서는 폐지할 수 없습니다: ${name} (${remaining}명)`,
      );
    if (linked.orgs.has(orgId))
      issues.push("계정이 연결된 부서는 폐지할 수 없습니다: " + name);
  }
  return issues;
}

export function footprint(
  state: OrgState,
  changes: ReorganizationChange[],
): Footprint {
  const result: Footprint = {
    targets: new Set(),
    closes: new Set(),
    refs: new Set(),
  };
  const ref = (id: string | null | undefined) => {
    if (id) result.refs.add(id);
  };
  for (const change of changes) {
    if (change.kind === "ASSIGN") {
      result.targets.add("employee:" + change.employeeId);
      ref(change.orgId);
      ref(state.members.get(change.employeeId));
      continue;
    }
    result.targets.add(change.orgId);
    if (change.kind === "CLOSE") result.closes.add(change.orgId);
    if (change.kind === "CREATE") ref(change.parentId);
    if (change.kind === "MOVE") {
      ref(change.parentId);
      ref(state.units.get(change.orgId)?.parentId);
    }
  }
  return result;
}

const meets = (a: Set<string>, b: Set<string>) =>
  [...a].some((value) => b.has(value));
export function overlaps(a: Footprint, b: Footprint) {
  return (
    meets(a.targets, b.targets) ||
    meets(a.closes, b.refs) ||
    meets(b.closes, a.refs)
  );
}

export function chartNodes(state: OrgState): OrgChartNode[] {
  const units = [...state.units.values()].filter(
    (unit) => unit.closedOn === null,
  );
  const direct = new Map<string, number>();
  for (const orgId of state.members.values())
    direct.set(orgId, (direct.get(orgId) ?? 0) + 1);
  const total = new Map<string, number>();
  for (const unit of units) {
    const seen = new Set<string>();
    for (let id: string | null = unit.id; id !== null && !seen.has(id); ) {
      seen.add(id);
      total.set(id, (total.get(id) ?? 0) + (direct.get(unit.id) ?? 0));
      id = open(state, state.units.get(id)?.parentId ?? null)?.id ?? null;
    }
  }
  return units
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((unit) => ({
      id: unit.id,
      code: unit.code,
      name: unit.name,
      parentId: open(state, unit.parentId)?.id ?? null,
      directCount: direct.get(unit.id) ?? 0,
      totalCount: total.get(unit.id) ?? 0,
    }));
}

export function diffRows(
  state: OrgState,
  changes: ReorganizationChange[],
  employees: Map<string, string>,
): ReorganizationDiffRow[] {
  const after = applyPlan(state, changes, "9999-12-31");
  const parentName = (s: OrgState, id: string | null) =>
    id === null ? "최상위 부서" : (s.units.get(id)?.name ?? id);
  return changes.map((change) => {
    if (change.kind === "ASSIGN")
      return {
        kind: change.kind,
        target: employees.get(change.employeeId) ?? change.employeeId,
        before: parentName(state, state.members.get(change.employeeId) ?? null),
        after: parentName(after, change.orgId),
      };
    const unit = after.units.get(change.orgId);
    const before = state.units.get(change.orgId);
    const target = unit ? unit.code + " / " + unit.name : change.orgId;
    if (change.kind === "CREATE")
      return {
        kind: change.kind,
        target: change.code + " / " + change.name,
        before: "없음",
        after: parentName(after, change.parentId),
      };
    if (change.kind === "RENAME")
      return {
        kind: change.kind,
        target: before ? before.code + " / " + before.name : target,
        before: before?.name ?? "",
        after: change.name,
      };
    if (change.kind === "MOVE")
      return {
        kind: change.kind,
        target,
        before: parentName(state, before?.parentId ?? null),
        after: parentName(after, change.parentId),
      };
    return { kind: change.kind, target, before: "운영", after: "폐지" };
  });
}
