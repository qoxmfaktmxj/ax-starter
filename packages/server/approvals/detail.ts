import type { ExecutionContext } from "../../core/authz";
import type { EducationApprovalDetail } from "../../contracts/education-requests";
import { db } from "../db";
import { educationSnapshot } from "../education-requests/approval";
import { notFound, readApproval } from "./service";

// 업무 상세 조회는 공통 행 인가와 같은 스냅샷에서 실행한다.
export function approvalDetail(
  ctx: ExecutionContext,
  id: string,
): Promise<EducationApprovalDetail> {
  return db.transaction(
    async (tx) => {
      const detail = await readApproval(tx, ctx, id);
      if (detail.kind === "education")
        return { ...detail, education: await educationSnapshot(tx, id) };
      throw notFound();
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
