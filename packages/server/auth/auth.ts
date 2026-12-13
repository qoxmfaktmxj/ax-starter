import { createHash } from "node:crypto";
import { setSessionCookie } from "better-auth/cookies";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { and, eq, gt, lte } from "drizzle-orm";
import { resolveRequestContext } from "./context";
import {
  bearer,
  deviceAuthorization,
  genericOAuth,
  username,
} from "better-auth/plugins";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { db } from "../db";
import * as authSchema from "./auth-schema";
import { appOrigin as configuredOrigin, isFixtureProfile } from "../runtime";

const appOrigin = configuredOrigin();
const issuer =
  process.env.OIDC_ISSUER ?? "http://host.docker.internal:8090/default";

if (process.env.NODE_ENV === "production" && !isFixtureProfile()) {
  throw new Error("OIDC fixture is only available in local or test profiles");
}

// fixture OIDC의 기본 client secret은 local/test에서만 쓴다.
function oidcClientSecret(): string {
  const configured = process.env.OIDC_CLIENT_SECRET;
  if (configured) return configured;
  if (isFixtureProfile()) return "local-secret";
  throw new Error(
    "OIDC_CLIENT_SECRET is required outside local and test profiles",
  );
}

const desktopClient = "isu-workspace";
const sessionBearer = bearer();
export type Reviewer =
  | { status: "sign-in" | "forbidden" }
  | { status: "ready"; account: string };

export async function getDesktopReviewer(headers: Headers): Promise<Reviewer> {
  if (!headers.has("cookie") || headers.has("authorization"))
    return { status: "sign-in" };
  const browser = await auth.api.getSession({ headers });
  if (!browser) return { status: "sign-in" };
  const [linked] = await db
    .select({ account: authSchema.account.accountId })
    .from(authSchema.account)
    .innerJoin(
      authSchema.session,
      eq(authSchema.session.userId, authSchema.account.userId),
    )
    .where(
      and(
        eq(authSchema.account.userId, browser.user.id),
        eq(authSchema.session.id, browser.session.id),
        eq(authSchema.session.desktopAuthorized, false),
        eq(authSchema.account.providerId, "local-oidc"),
      ),
    )
    .limit(1);
  if (!linked) return { status: "sign-in" };
  try {
    await resolveRequestContext(headers);
  } catch (err) {
    if (
      err instanceof Error &&
      "status" in err &&
      (err.status === 401 || err.status === 403)
    )
      return { status: "forbidden" };
    throw err;
  }
  return { status: "ready", account: linked.account };
}

export const auth = betterAuth({
  baseURL: appOrigin,
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins: [appOrigin],
  rateLimit: {
    enabled: true,
    window: 60,
    max: 100,
    customRules: {
      "/device/code": { window: 60, max: 12 },
      "/sign-in/social": { window: 60, max: 30 },
      "/sign-in/username": { window: 60, max: 30 },
    },
  },
  database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
  session: { cookieCache: { enabled: false } },
  // 테스트 계정은 seed만 만든다. 공개 가입 엔드포인트는 막는다.
  emailAndPassword: { enabled: true, disableSignUp: true },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      const headers = ctx.request?.headers ?? ctx.headers;
      const authorization = headers?.get("authorization");
      if (authorization?.toLowerCase().startsWith("bearer ")) {
        const token = authorization.slice(7).trim();
        const [device] = await db
          .select({ id: authSchema.session.id })
          .from(authSchema.session)
          .where(
            and(
              eq(authSchema.session.token, token),
              eq(authSchema.session.desktopAuthorized, true),
              gt(authSchema.session.expiresAt, new Date()),
            ),
          )
          .limit(1);
        if (!device)
          throw new APIError("UNAUTHORIZED", {
            message: "유효한 데스크톱 세션이 필요합니다.",
          });
      }
      if (
        ctx.path === "/device/code" &&
        (ctx.body?.user_id !== undefined || ctx.body?.scope !== undefined)
      ) {
        throw new APIError("BAD_REQUEST", {
          message: "지원하지 않는 기기 연결 요청입니다.",
        });
      }
      if (
        ctx.path === "/device" ||
        ctx.path === "/device/approve" ||
        ctx.path === "/device/deny"
      ) {
        if (
          !headers ||
          headers.get("x-ax-desktop-review") !== "1" ||
          (ctx.path !== "/device" && headers.get("origin") !== appOrigin)
        ) {
          throw new APIError("FORBIDDEN", {
            message: "브라우저 기기 연결 화면에서 확인하세요.",
          });
        }
        const reviewer = await getDesktopReviewer(headers);
        if (reviewer.status !== "ready")
          throw new APIError(
            reviewer.status === "sign-in" ? "UNAUTHORIZED" : "FORBIDDEN",
            { message: "활성 SSO 업무 계정이 필요합니다." },
          );
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/device/token" && ctx.context.newSession) {
        await db
          .update(authSchema.session)
          .set({ desktopAuthorized: true })
          .where(eq(authSchema.session.id, ctx.context.newSession.session.id));
        if (
          ctx.request?.headers.get("x-ax-device-cookie") === "1" &&
          ctx.request.headers.get("origin") === appOrigin
        ) {
          await setSessionCookie(ctx, ctx.context.newSession);
          return ctx.json({ authorized: true });
        }
      }
    }),
  },
  plugins: [
    // 데스크톱 발급 세션만 Bearer로 받는다. 일반 웹 응답에 인증 헤더를 추가하지 않는다.
    { ...sessionBearer, hooks: { before: sessionBearer.hooks.before } },
    deviceAuthorization({
      validateClient: (id) => id === desktopClient,
      verificationUri: new URL("/desktop-link", appOrigin).toString(),
      expiresIn: "5m",
      interval: "5s",
      onDeviceAuthRequest: async () => {
        await db
          .delete(authSchema.deviceCode)
          .where(lte(authSchema.deviceCode.expiresAt, new Date()));
      },
    }),
    genericOAuth({
      config: [
        {
          providerId: "local-oidc",
          discoveryUrl: `${issuer}/.well-known/openid-configuration`,
          clientId: process.env.OIDC_CLIENT_ID ?? "ax-starter",
          clientSecret: oidcClientSecret(),
          scopes: ["openid", "profile", "email"],
          pkce: true,
          mapProfileToUser: (profile) => {
            const subject = String(profile.sub ?? "");
            if (!subject) throw new Error("OIDC subject missing");
            return {
              email: `fixture-${createHash("sha256").update(subject).digest("hex").slice(0, 24)}@example.invalid`,
              name: subject,
              emailVerified: false,
            };
          },
        },
      ],
    }),
    // 기본 검사기는 하이픈을 막는다. hr-admin 같은 아이디를 허용한다.
    username({
      usernameValidator: (value) => /^[a-z0-9._-]{3,30}$/.test(value),
    }),
  ],
});
