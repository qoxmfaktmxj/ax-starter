"use client";

import type {
  PayrollItemKind,
  PayrollStatement,
} from "@/packages/contracts/payroll";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { businessTimeZone } from "@/packages/core/time-zone";
export const kinds: Record<PayrollItemKind, string> = {
  earning: "지급",
  companyDeduction: "회사 공제",
  statutoryDeduction: "법정 공제",
};
export const currentMonth = () =>
  new Intl.DateTimeFormat("sv-SE", {
    timeZone: businessTimeZone,
    year: "numeric",
    month: "2-digit",
  }).format(new Date());
export const won = (v: string, locale: string) => {
  const whole = v.replace(/\.0+$/, "");
  return (
    (/^-?\d+$/.test(whole) ? BigInt(whole) : Number(v)).toLocaleString(locale) +
    " KRW"
  );
};

export function Statement({
  item,
  management,
  embedded,
}: {
  item: PayrollStatement;
  management: boolean;
  embedded?: boolean;
}) {
  const { t, dateFormat } = useLanguage();
  const locale = dateFormat.resolvedOptions().locale;
  return (
    <section
      className={
        embedded ? "payrollEmbeddedStatement" : "inboxPanel payrollStatement"
      }
      aria-label={t("급여명세서")}
    >
      <h2>
        {management && item.status === "calculated"
          ? t("계산 결과 검토")
          : t("급여명세서")}
      </h2>
      <dl className="payrollFacts">
        <div>
          <dt>{t("사원")}</dt>
          <dd>
            {item.employeeName} / {item.employeeNo}
          </dd>
        </div>
        <div>
          <dt>{t("귀속월")}</dt>
          <dd>{item.month}</dd>
        </div>
        <div>
          <dt>{t("지급일")}</dt>
          <dd>{item.payDate}</dd>
        </div>
        <div>
          <dt>{t("처리 상태")}</dt>
          <dd>{t(item.status === "finalized" ? "확정" : "계산 완료")}</dd>
        </div>
        {management && (
          <>
            <div>
              <dt>{t("소정근로")}</dt>
              <dd>
                {item.attendance.plannedMinutes}
                {t("분")}
              </dd>
            </div>
            <div>
              <dt>{t("실근로")}</dt>
              <dd>
                {item.attendance.workedMinutes}
                {t("분")}
              </dd>
            </div>
          </>
        )}
      </dl>
      <ul className="payrollAmounts">
        {item.amounts.map((line) => (
          <li key={line.code}>
            <div>
              <strong>{line.code === "BASE" ? t(line.name) : line.name}</strong>
              <span>
                {t(kinds[line.kind])}
                {line.kind === "statutoryDeduction" &&
                  line.amount.startsWith("-") && <> / {t("반환")}</>}
              </span>
            </div>
            <strong>{won(line.amount, locale)}</strong>
            <p>
              {line.code === "BASE" ||
              line.code.startsWith("BENEFIT_") ||
              line.reason === "사회보험 고지 반영" ||
              line.reason === "지방소득세 특별징수(소득세의 10%)" ||
              line.reason === "과세 프로필 기준 국세청 근로소득 간이세액표" ||
              line.reason === "국세청 근로소득 간이세액표"
                ? t(line.reason)
                : line.reason}
            </p>
          </li>
        ))}
      </ul>
      <dl className="payrollFacts payrollTotals">
        <div>
          <dt>{t("지급 합계")}</dt>
          <dd>{won(item.gross, locale)}</dd>
        </div>
        <div>
          <dt>{t("공제 합계")}</dt>
          <dd>{won(item.deductions, locale)}</dd>
        </div>
        <div>
          <dt>{t("실지급액")}</dt>
          <dd>{won(item.net, locale)}</dd>
        </div>
      </dl>
    </section>
  );
}
