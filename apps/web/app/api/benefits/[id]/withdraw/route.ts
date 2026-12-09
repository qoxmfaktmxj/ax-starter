import { documentRoute } from "../../../approval-http";
import { withdrawBenefit } from "@/packages/server/benefits/service";

export const POST = documentRoute("POST", withdrawBenefit);
