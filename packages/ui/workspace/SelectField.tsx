"use client";
import { useId } from "react";
import { useLanguage } from "../i18n/LanguageProvider";

type Option = { id: string; label: string };
export function SelectField({
  label,
  name,
  options,
  value,
  onChange,
  disabled,
  optional,
}: {
  label: string;
  name?: string;
  options: Option[];
  value?: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
  optional?: string;
}) {
  const { t } = useLanguage();
  const id = useId();
  return (
    <label htmlFor={id} className="workField">
      {t(label)}
      <select
        id={id}
        name={name}
        required={!optional}
        value={value}
        defaultValue={value === undefined ? "" : undefined}
        disabled={disabled}
        onChange={onChange && ((event) => onChange(event.target.value))}
      >
        <option value="" disabled={!optional}>
          {t(optional ?? "선택")}
        </option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
