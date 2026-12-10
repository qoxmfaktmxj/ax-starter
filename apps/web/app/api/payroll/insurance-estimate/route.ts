import { socialInsuranceEstimateInput } from "@/packages/contracts/social-insurance";
import {
  calculateSocialInsuranceEstimate,
  supportsSocialInsuranceEstimate,
} from "@/packages/core/social-insurance";
import { approvalActor } from "@/packages/server/approvals/service";
import { ApiError } from "@/packages/server/auth/context";
import { db } from "@/packages/server/db";
import { requireManager } from "@/packages/server/payroll/access";
import { workspaceRoute } from "../../approval-http";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  db.transaction(async (tx) => {
    requireManager(ctx, await approvalActor(tx, ctx));
    const parsed = socialInsuranceEstimateInput.safeParse(body);
    if (!parsed.success)
      throw new ApiError(
        422,
        "VALIDATION",
        "사회보험 귀속월과 보험별 산정 기준액을 확인하세요.",
      );
    if (!supportsSocialInsuranceEstimate(parsed.data.month))
      throw new ApiError(
        422,
        "INSURANCE_ESTIMATE_PERIOD",
        "사회보험 예상액은 2025년과 2026년 귀속월을 지원합니다.",
      );
    return calculateSocialInsuranceEstimate(parsed.data);
  }),
);
