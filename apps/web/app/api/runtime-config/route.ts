import { BRAND_NAME } from "@/packages/core/brand";
import { isFixtureProfile } from "@/packages/server/runtime";

// 인증 없이 열리는 경로다. 실행 프로필은 가상 데이터 프로필(local/test)일 때만
// 알려 주어 검사 도구가 대상 환경을 확인하게 하고, 그 밖의 환경은 숨긴다.
export async function GET() {
  return Response.json({
    brand: BRAND_NAME,
    ...(isFixtureProfile() ? { profile: process.env.APP_PROFILE } : {}),
  });
}
