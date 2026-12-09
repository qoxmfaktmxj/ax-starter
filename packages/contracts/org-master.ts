import { z } from "zod";
import type { DirectoryOrg } from "./organization";

export const departmentCommand = z
  .strictObject({
    requestId: z.uuid(),
    id: z.uuid().nullable(),
    rowVersion: z.number().int().positive().nullable(),
    code: z
      .string()
      .trim()
      .regex(/^[A-Z0-9_-]{1,20}$/),
    name: z.string().trim().min(1).max(120),
    parentId: z.uuid().nullable(),
  })
  .refine((value) => (value.id === null) === (value.rowVersion === null));

export type Department = DirectoryOrg & {
  rowVersion: number;
  directEmployeeCount: number;
};
