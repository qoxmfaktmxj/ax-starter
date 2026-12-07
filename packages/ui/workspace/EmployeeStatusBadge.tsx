import { useLanguage } from "../i18n/LanguageProvider";
export function employeeStatusLabel(value: unknown): string {
  if (value === "ACTIVE") return "재직";
  if (value === "LEAVE") return "휴직";
  return String(value ?? "");
}

export function EmployeeStatusBadge({ status }: { status: string }) {
  const { t } = useLanguage();
  return (
    <span className="gridStatus" data-status={status}>
      {(status === "ACTIVE" || status === "LEAVE") && (
        <svg
          aria-hidden="true"
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={status === "ACTIVE" ? "m3 8 3 3 7-7" : "M6 4v8m4-8v8"} />
        </svg>
      )}
      {t(employeeStatusLabel(status))}
    </span>
  );
}
