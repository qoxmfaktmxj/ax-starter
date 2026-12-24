"use client";

import type { FormEvent, ReactNode } from "react";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { Notice } from "@/packages/ui/workspace/Notice";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { useDraft } from "../PageShell";

export type FormProps = { orgId: string; saved: () => void };
export const quantityPattern = "[0-9]{1,12}(\\.[0-9]{1,6})?";
export const text = (form: FormData, name: string) =>
  String(form.get(name) ?? "").trim();

/** 기준정보 하나를 저장하는 폼. command가 던진 오류도 저장 버튼 위에 보인다. */
export function MasterForm({
  title,
  orgId,
  saved,
  command,
  children,
}: FormProps & {
  title: string;
  command: (form: FormData) => object;
  children: ReactNode;
}) {
  const { t } = useLanguage();
  const { mutation, capture, clear } = useDraft();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void mutation.run(async () => {
      await mutation.send("/api/mes/masters", { orgId, ...command(form) });
      clear();
      saved();
    });
  }
  return (
    <form
      className="manufacturingForm"
      onSubmit={submit}
      onInput={(event) => capture(event.currentTarget)}
    >
      <fieldset disabled={mutation.busy}>
        <legend>{title}</legend>
        {children}
        <Notice tone="error">{t(mutation.error)}</Notice>
        <div>
          <ActionButton
            type="submit"
            primary
            pending={mutation.busy}
            pendingLabel={t("저장 중")}
          >
            {t("저장")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}
