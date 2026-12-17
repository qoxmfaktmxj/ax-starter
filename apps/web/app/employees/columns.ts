import type { EmployeeQuery } from "@/packages/contracts/employees";
import type { GridColumn } from "@/packages/grid/DataGrid";
import type { WorkspaceUser } from "../useWorkspaceUser";

export type EmployeeMode = "browse" | "batch-edit";

export const organizations = [
  { id: "11111111-1111-4111-8111-111111111111", name: "가상조직A" },
  { id: "22222222-2222-4222-8222-222222222222", name: "가상조직B" },
];

export const defaultQuery: EmployeeQuery = {
  filters: {},
  offset: 0,
  limit: 50,
  sort: [],
};
export const editableFields = [
  "name",
  "position",
  "hireDate",
  "status",
  "email",
  "monthlySalary",
] as const;

export function employeeColumns(
  me: WorkspaceUser | null,
  mode: EmployeeMode,
): GridColumn[] {
  const browse = mode === "browse";
  const number: GridColumn = {
    field: "employeeNo",
    label: "사번",
    kind: "text",
    display: "identifier",
    minWidth: browse ? 60 : undefined,
    editable: false,
  };
  const name: GridColumn = {
    field: "name",
    label: "이름",
    kind: "text",
    display: "person",
    minWidth: browse ? 104 : undefined,
    editable: true,
  };
  const position: GridColumn = {
    field: "position",
    minWidth: browse ? 64 : undefined,
    sortable: false,
    label: "직책",
    kind: "text",
    editable: true,
  };
  const status: GridColumn = {
    field: "status",
    label: "상태",
    kind: "status",
    minWidth: browse ? 76 : undefined,
    editable: true,
  };
  const date: GridColumn = {
    field: "hireDate",
    label: "입사일",
    kind: "date",
    minWidth: browse ? 96 : undefined,
    editable: true,
  };
  return [
    ...(mode === "browse" ? [name, number] : [number, name]),
    {
      field: "orgName",
      minWidth: browse ? 80 : undefined,
      label: "조직",
      kind: "text",
      editable: false,
      sortable: false,
    },
    ...(mode === "browse" ? [position, status, date] : [date]),
    ...(me?.fields.salary?.read
      ? [
          {
            field: "monthlySalary" as const,
            sortable: false,
            label: "월급",
            minWidth: browse ? 186 : undefined,
            kind: "decimal" as const,
            editable: Boolean(me.fields.salary.write),
            editableForRow: (id: string) => id.startsWith("new-"),
          },
        ]
      : []),
    ...(mode === "batch-edit" ? [position, status] : []),
    ...(me?.fields.contact?.read
      ? [
          {
            field: "email" as const,
            sortable: false,
            label: "이메일",
            minWidth: 196,
            kind: "text" as const,
            editable: Boolean(me.fields.contact.write),
          },
        ]
      : []),
  ];
}
