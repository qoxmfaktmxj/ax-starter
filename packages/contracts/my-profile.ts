import type { DataScope, Permission } from "../core/authz";
import type { EmployeeStatus } from "./employees";

// GET /api/my-profile/view 응답. emp.read가 없거나 연결된 사원이 없으면 profile은 null이다.
export type MyProfile = {
  permissions: Permission[];
  dataScope: DataScope;
  salaryRead: boolean;
  profile: {
    employeeNo: string;
    name: string;
    status: EmployeeStatus;
    organization: string | null;
    corporation: string | null;
    manager: string | null;
  } | null;
};
