// 역할 정책과 사원 필드 투영 벡터를 만든다. Rust ax-auth의 tests/policy.rs가 읽는다.
// 사용법:
//   pnpm exec tsx scripts/policy-vectors.mjs
// packages/core/authz.ts의 policyForRole, canReadField, projectEmployee 결과를 그대로 적는다.
// DB, 네트워크, 비밀값을 쓰지 않는다. 사원 행은 가상 값이다.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  canReadField,
  chatRoles,
  policyForRole,
  projectEmployee,
} from "../packages/core/authz.ts";

const out = fileURLToPath(
  new URL("../crates/auth/tests/fixtures/policy-vectors.json", import.meta.url),
);

// 시드와 화면에서 쓰는 역할 11개와, 정책이 없는 역할 1개.
const roles = [
  "PLATFORM_ADMIN",
  "HR_ADMIN",
  "ORG_MANAGER",
  "FINANCE_MANAGER",
  "PRODUCTION_MANAGER",
  "PRODUCTION_OPERATOR",
  "SALES_MANAGER",
  "PURCHASER",
  "PURCHASE_REQUESTER",
  "PURCHASE_MANAGER",
  "EDUCATION_REVIEWER",
  "UNKNOWN_ROLE",
];

const rows = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    employeeNo: "E-0001",
    name: "가상 사원",
    orgId: "11111111-1111-4111-8111-111111111111",
    orgName: "가상 조직",
    position: "사원",
    hireDate: "2026-01-02",
    status: "ACTIVE",
    email: "employee@example.invalid",
    monthlySalary: "3000000.00",
    rowVersion: 3,
  },
  {
    id: "00000000-0000-4000-8000-000000000002",
    employeeNo: "E-0002",
    name: "퇴직 사원",
    orgId: "11111111-1111-4111-8111-111111111111",
    orgName: "가상 조직",
    position: "",
    hireDate: "2020-03-01",
    status: "RETIRED",
    retiredOn: "2026-06-30",
    email: "",
    monthlySalary: null,
    rowVersion: 1,
  },
];

function context(roleCode) {
  const policy = policyForRole(roleCode);
  return {
    principal: {
      kind: "user",
      actorId: "00000000-0000-4000-8000-0000000000aa",
      employeeId: null,
      orgId: null,
      authzVersion: 1,
    },
    permissions: policy.permissions,
    dataScope: "ALL",
    fieldGrants: policy.fieldGrants,
    correlationId: "00000000-0000-4000-8000-0000000000bb",
  };
}

const vectors = {
  chatRoles,
  roles: roles.map((role) => {
    const policy = policyForRole(role);
    return {
      role,
      permissions: [...policy.permissions],
      fieldGrants: policy.fieldGrants,
    };
  }),
  projections: roles.flatMap((role) =>
    [false, true].flatMap((forExport) =>
      rows.map((row) => ({
        role,
        forExport,
        input: row,
        output: projectEmployee(context(role), row, forExport),
        // employees/service.ts: 급여를 읽을 수 있는 화면 조회만 employee.sensitive_read를 남긴다.
        auditSalaryRead: canReadField(context(role), "salary") && !forExport,
      })),
    ),
  ),
};

writeFileSync(out, JSON.stringify(vectors, null, 2) + "\n");
console.log(
  `${out}: 역할 ${vectors.roles.length}개, 투영 ${vectors.projections.length}건`,
);
