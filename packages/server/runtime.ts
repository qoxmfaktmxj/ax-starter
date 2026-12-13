// 실행 프로필과 공개 주소는 환경 변수에서 읽는다.
// 로컬 기본 주소는 가상 데이터로 실행하는 local/test 프로필에서만 쓴다.
const fixtureProfiles = new Set(["local", "test"]);
const localAppOrigin = "http://host.docker.internal:3000";

export function isFixtureProfile(
  profile: string | undefined = process.env.APP_PROFILE,
): boolean {
  return fixtureProfiles.has(profile ?? "");
}

export function appOrigin(): string {
  const configured = process.env.APP_ORIGIN;
  if (configured) return configured;
  if (isFixtureProfile()) return localAppOrigin;
  throw new Error("APP_ORIGIN is required outside local and test profiles");
}
