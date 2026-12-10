"use client";

import { useState, type FormEvent } from "react";
import type { LeaveOverview } from "@/packages/contracts/leave";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { usePurchaseExpiry } from "../purchasing/PurchaseNavigation";
import { FetchState } from "../purchasing/Workspace";

type Staff = LeaveOverview["employees"][number];

export function StaffPicker({
  value,
  select,
}: {
  value: string;
  select: (staff: Staff) => void;
}) {
  const { t } = useLanguage();
  const onExpiry = usePurchaseExpiry();
  const [query, setQuery] = useState("");
  const result = useRemote<LeaveOverview>(
    query
      ? "/api/leave?view=manage&employee=" + encodeURIComponent(query)
      : null,
    onExpiry,
  );
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = String(
      new FormData(event.currentTarget).get("query") ?? "",
    ).trim();
    if (!next) return;
    if (next === query) result.reload();
    else setQuery(next);
  }
  return (
    <div className="accrualSearch">
      <form className="inboxActions" onSubmit={search}>
        <TextField
          label="사번 또는 이름"
          name="query"
          maxLength={80}
          required
        />
        <ActionButton type="submit">{t("사원 검색")}</ActionButton>
      </form>
      {query && !result.data && <FetchState {...result} />}
      {result.data &&
        (result.data.employees.length ? (
          <label className="workField">
            {t("대상 사원")}
            <select
              aria-label={t("대상 사원")}
              value={
                result.data.employees.some(
                  (staff) => staff.employeeNo === value,
                )
                  ? value
                  : ""
              }
              onChange={(event) => {
                const selected = result.data?.employees.find(
                  (staff) => staff.employeeNo === event.target.value,
                );
                if (selected) select(selected);
              }}
            >
              <option value="" disabled>
                {t("선택")}
              </option>
              {result.data.employees.map((staff) => (
                <option value={staff.employeeNo} key={staff.id}>
                  {staff.employeeNo} / {staff.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p role="status">{t("조회된 사원이 없습니다.")}</p>
        ))}
    </div>
  );
}
