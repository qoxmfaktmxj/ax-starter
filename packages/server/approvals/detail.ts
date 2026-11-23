import type { ExecutionContext } from "../../core/authz";
import type { EducationApprovalDetail } from "../../contracts/education-requests";
import type { PurchaseApprovalDetail } from "../../contracts/purchasing";
import { purchaseSnapshot } from "../purchasing/service";
import { db } from "../db";
import { educationSnapshot } from "../education-requests/approval";
import { notFound, readApproval } from "./service";

// 업무 상세 조회는 공통 행 인가와 같은 스냅샷에서 실행한다.
export function approvalDetail(
  ctx: ExecutionContext,
  id: string,
): Promise<EducationApprovalDetail | PurchaseApprovalDetail> {
  return db.transaction(
    async (tx) => {
      const detail = await readApproval(tx, ctx, id);
      if (detail.kind === "education")
        return {
          ...detail,
          kind: "education" as const,
          education: await educationSnapshot(tx, id),
        };
      if (detail.kind === "purchase")
        return {
          ...detail,
          kind: "purchase" as const,
          purchase: await purchaseSnapshot(tx, id),
        };
      throw notFound();
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
