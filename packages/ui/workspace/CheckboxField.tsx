"use client";
import type { InputHTMLAttributes } from "react";
import { useLanguage } from "../i18n/LanguageProvider";

/** 켜고 끄는 조건 하나. data-ui가 있어 화면 CSS의 label, input 기본값을 받지 않는다. */
export function CheckboxField({
  label,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & { label: string }) {
  const { t } = useLanguage();
  return (
    <label className="workCheck" data-ui="">
      <input data-ui="" {...props} type="checkbox" />
      {t(label)}
    </label>
  );
}
