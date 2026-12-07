import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ApiError, PASSWORD_ISSUER } from "../auth/context";
import { appUsers } from "../db/schema";
import { db } from "../db";
import { eq } from "drizzle-orm";
import { can, policyForRole, type ExecutionContext } from "../../core/authz";

const endpoint = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  secure: z.boolean(),
});
const configuration = z.object({
  smtp: endpoint,
  imap: endpoint,
  accounts: z.record(
    z.uuid(),
    z.object({
      address: z.email(),
      user: z.string().min(1),
      pass: z.string().min(1),
    }),
  ),
});
const unavailable = () =>
  new ApiError(503, "MAIL_CONFIG", "이 계정의 메일 연결 설정을 확인하세요.");

export async function mailAccount(ctx: ExecutionContext) {
  if (ctx.principal.kind !== "user" || !can(ctx, "mail.use"))
    throw new ApiError(403, "FORBIDDEN", "메일 사용 권한이 없습니다.");
  const [actor] = await db
    .select()
    .from(appUsers)
    .where(eq(appUsers.id, ctx.principal.actorId));
  if (
    !actor?.active ||
    actor.authzVersion !== ctx.principal.authzVersion ||
    !policyForRole(actor.roleCode).permissions.has("mail.use")
  )
    throw new ApiError(403, "FORBIDDEN", "메일 사용 권한이 변경되었습니다.");
  const path = process.env.AX_MAIL_CONFIG_FILE;
  if (path) {
    const config = await readFile(path, "utf8")
      .then((raw) => configuration.parse(JSON.parse(raw)))
      .catch(() => {
        throw unavailable();
      });
    const account = config.accounts[actor.id];
    if (!account) throw unavailable();
    return { ...account, smtp: config.smtp, imap: config.imap, fixture: false };
  }
  const local =
    ["local", "test"].includes(process.env.APP_PROFILE ?? "") &&
    process.env.AX_MAIL_FIXTURE === "1";
  if (
    !local ||
    ![PASSWORD_ISSUER, process.env.OIDC_ISSUER].includes(actor.issuer) ||
    (!(actor.subject === "admin" && actor.issuer === PASSWORD_ISSUER) &&
      ![
        "hr-admin",
        "org-manager",
        "education-reviewer",
        "purchase-user",
        "purchase-buyer",
        "purchase-manager",
      ].includes(actor.subject))
  )
    throw unavailable();
  const address =
    (actor.issuer === PASSWORD_ISSUER ? "" : "sso-") +
    actor.subject +
    "@ax.example.test";
  return {
    address,
    user: address,
    pass: "fixture-mail",
    fixture: true,
    smtp: { host: "groupware-mail", port: 3025, secure: false },
    imap: { host: "groupware-mail", port: 3143, secure: false },
  };
}
export type MailAccount = Awaited<ReturnType<typeof mailAccount>>;
