"use client";

import type { QualityStandard } from "@/packages/contracts/manufacturing";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { TextField } from "@/packages/ui/workspace/Workspace";
import "@/packages/ui/workspace/forms.css";

/** 품질 기준 하나의 항목별 측정값과 부적합 내용. */
export function InspectionFields({ standard }: { standard: QualityStandard }) {
  const { t } = useLanguage();
  return standard.checks.map((check) => (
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
  ));
}
