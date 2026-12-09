import { documentRoute } from "../../../approval-http";
import { decideBenefit } from "@/packages/server/benefits/service";

export const POST = documentRoute("POST", decideBenefit);
