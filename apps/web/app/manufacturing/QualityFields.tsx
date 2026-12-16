"use client";

import type { ReactNode } from "react";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { amount } from "./columns";
import type { RegisterForm } from "./useRegister";

/** 품질 탭 등록 입력: 품질 기준, 품질 검사. */
export function QualityFields({
  form,
  codeField,
}: {
  form: RegisterForm;
  codeField: ReactNode;
}) {
  const {
    action,
    data,
    items,
    pendingInspection,
    entry,
    entryId,
    setEntryId,
    standardId,
    setStandardId,
  } = form;
  return (
    <>
      {action === "qualityStandard" && (
        <>
          {codeField}
          <SelectField label="검사 품목" name="itemId" options={items} />
        </>
      )}
      {action === "inspection" && (
        <>
          <SelectField
            label="생산 실적"
            name="entryId"
            value={entryId}
            onChange={(id) => {
              setEntryId(id);
              setStandardId("");
            }}
            options={pendingInspection.map((row) => ({
              id: row.id,
              label:
                (data.orders.find((order) => order.id === row.orderId)?.code ??
                  "") +
                " / " +
                items.find((item) => item.id === row.itemId)?.label +
                " / " +
                amount(row.quantity) +
                " / " +
                row.id.slice(0, 8),
            }))}
          />
          <SelectField
            label="품질 기준"
            name="standardId"
            value={standardId}
            onChange={setStandardId}
            disabled={!entry}
            options={data.standards
              .filter((row) => row.itemId === entry?.itemId)
              .map((row) => ({ id: row.id, label: row.code }))}
          />
        </>
      )}
    </>
  );
}

/** 품질 기준의 검사 항목 행과 품질 검사의 항목별 측정값. */
export function QualityLines({ form }: { form: RegisterForm }) {
  const { t } = useLanguage();
  const { action, standard, checks, setChecks } = form;
  return (
    <>
      {action === "qualityStandard" && (
        <div className="manufacturingForm">
          <h3>{t("검사 항목")}</h3>
          {checks.map(({ key, kind }) => (
            <div key={key} className="manufacturingFields">
              <TextField
                label="항목 코드"
                name={"checkCode" + key}
                maxLength={40}
                required
              />
              <TextField
                label="항목 명칭"
                name={"checkName" + key}
                maxLength={120}
                required
              />
              <SelectField
                label="검사 방식"
                name={"kind" + key}
                value={kind}
                onChange={(next) =>
                  setChecks(
                    checks.map((row) =>
                      row.key === key ? { ...row, kind: next } : row,
                    ),
                  )
                }
                options={[
                  { id: "VISUAL", label: t("육안 검사") },
                  { id: "MEASURED", label: t("수치 검사") },
                ]}
              />
              {kind === "MEASURED" && (
                <>
                  <TextField
                    label="하한"
                    name={"min" + key}
                    inputMode="decimal"
                    required
                    pattern="-?[0-9]{1,12}(\.[0-9]{1,6})?"
                  />
                  <TextField
                    label="상한"
                    name={"max" + key}
                    inputMode="decimal"
                    required
                    pattern="-?[0-9]{1,12}(\.[0-9]{1,6})?"
                  />
                </>
              )}
              {checks.length > 1 && (
                <ActionButton
                  onClick={() =>
                    setChecks(checks.filter((row) => row.key !== key))
                  }
                >
                  {t("제거")}
                </ActionButton>
              )}
            </div>
          ))}
          <div>
            <ActionButton
              disabled={checks.length >= 30}
              onClick={() =>
                setChecks([
                  ...checks,
                  {
                    key: Math.max(...checks.map((row) => row.key)) + 1,
                    kind: "VISUAL",
                  },
                ])
              }
            >
              {t("검사 항목 추가")}
            </ActionButton>
          </div>
        </div>
      )}
      {action === "inspection" &&
        standard?.checks.map((check) => (
          <div className="manufacturingFields" key={standard.id + check.code}>
            {check.kind === "MEASURED" ? (
              <TextField
                label={check.name}
                hint={t("허용 범위") + " " + check.min + " ~ " + check.max}
                name={"value" + check.code}
                inputMode="decimal"
                required
                pattern="-?[0-9]{1,12}(\.[0-9]{1,6})?"
              />
            ) : (
              <SelectField
                label={check.name}
                name={"value" + check.code}
                options={[
                  { id: "PASS", label: t("합격") },
                  { id: "FAIL", label: t("부적합") },
                ]}
              />
            )}
            <TextField
              label={check.name + " / " + t("부적합 내용")}
              name={"note" + check.code}
              maxLength={500}
            />
          </div>
        ))}
    </>
  );
}
