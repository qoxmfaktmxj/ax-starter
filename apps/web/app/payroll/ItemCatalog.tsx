"use client";

import type { PayrollItemKind } from "@/packages/contracts/payroll";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { CheckboxField } from "@/packages/ui/workspace/CheckboxField";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { kinds } from "./Statement";
import { initialItem } from "./usePayrollItems";
import type { PayrollRun } from "./usePayrollRun";

const kindKeys = Object.keys(kinds) as PayrollItemKind[];

// 지급/공제 항목 목록과 등록/수정 폼.
export function ItemCatalog({ run }: { run: PayrollRun }) {
  const { t } = useLanguage();
  const { mutation, item, setItem, catalog, itemDirty, saveItem } = run;

  return (
    <details className="inboxPanel payrollCatalog">
      <summary>{t("지급/공제 항목 관리")}</summary>
      {catalog.length > 0 && (
        <ul className="payrollCatalogList">
          {catalog.map((entry) => (
            <li key={entry.code}>
              <span>
                {entry.name} / {entry.code} / {t(kinds[entry.kind])} /{" "}
                {t(entry.enabled ? "사용" : "사용 중지")} /{" "}
                {entry.accountCode
                  ? t("계정") + " " + entry.accountCode
                  : t("기본 계정")}
                {entry.nonTaxable === "MEAL" && <> / {t("식대 비과세")}</>}
              </span>
              <ActionButton
                aria-label={entry.name + " " + t("수정")}
                onClick={() => setItem(entry)}
                disabled={mutation.busy || itemDirty}
              >
                {t("수정")}
              </ActionButton>
            </li>
          ))}
        </ul>
      )}
      <form className="payrollForm" onSubmit={saveItem}>
        <fieldset disabled={mutation.busy}>
          <legend>{t(item.rowVersion ? "항목 수정" : "새 항목 등록")}</legend>
          <div className="payrollFormRow">
            <TextField
              label="항목 코드"
              required
              pattern="[A-Z][A-Z0-9_]{1,23}"
              maxLength={24}
              readOnly={Boolean(item.rowVersion)}
              value={item.code}
              onChange={(e) =>
                setItem({ ...item, code: e.target.value.toUpperCase() })
              }
            />
            <TextField
              label="항목 이름"
              required
              maxLength={60}
              value={item.name}
              onChange={(e) => setItem({ ...item, name: e.target.value })}
            />
            <label>
              {t("항목 구분")}
              <select
                value={item.kind}
                onChange={(e) =>
                  setItem({
                    ...item,
                    kind: e.target.value as PayrollItemKind,
                  })
                }
              >
                {kindKeys.map((kind) => (
                  <option key={kind} value={kind}>
                    {t(kinds[kind])}
                  </option>
                ))}
              </select>
            </label>
            <TextField
              label="전기 계정 코드"
              hint="비우면 지급은 급여(5100), 공제는 예수금(2300), 지방소득세는 2310 계정을 씁니다."
              pattern="[0-9]{3,12}"
              maxLength={12}
              inputMode="numeric"
              value={item.accountCode ?? ""}
              onChange={(e) =>
                setItem({ ...item, accountCode: e.target.value || null })
              }
            />
            <SelectField
              label="비과세 구분"
              optional="과세"
              options={[{ id: "MEAL", label: t("식대 비과세") }]}
              value={item.kind === "earning" ? (item.nonTaxable ?? "") : ""}
              disabled={item.kind !== "earning"}
              onChange={(value) =>
                setItem({
                  ...item,
                  nonTaxable: value === "MEAL" ? "MEAL" : null,
                })
              }
            />
            <CheckboxField
              label="사용"
              checked={item.enabled}
              onChange={(e) => setItem({ ...item, enabled: e.target.checked })}
            />
          </div>
          <div className="inboxActions">
            {(item.rowVersion > 0 || itemDirty) && (
              <ActionButton onClick={() => setItem(initialItem)}>
                {t("편집 취소")}
              </ActionButton>
            )}
            <ActionButton primary type="submit" pending={mutation.busy}>
              {t("항목 저장")}
            </ActionButton>
          </div>
        </fieldset>
      </form>
    </details>
  );
}
