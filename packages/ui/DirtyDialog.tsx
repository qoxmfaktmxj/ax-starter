"use client";
import { useLanguage } from "./i18n/LanguageProvider";

import { useRef, type RefObject } from "react";
import { Dialog } from "@base-ui/react/dialog";

export function DirtyDialog({
  open,
  count,
  onContinue,
  onDiscard,
  onSave,
  canSave = true,
  description = "이동하면 현재 입력이 사라집니다.",
  returnFocusRef,
}: {
  open: boolean;
  count: number;
  onContinue: () => void;
  onDiscard: () => void;
  onSave?: () => void;
  description?: string;
  returnFocusRef?:
    | RefObject<HTMLElement | null>
    | (() => HTMLElement | boolean | null | undefined);
  canSave?: boolean;
}) {
  const { t } = useLanguage();
  const continuing = useRef(false);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          continuing.current = true;
          onContinue();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="workspaceModalBackdrop" />
        <Dialog.Popup
          className="workspaceModalPopup"
          finalFocus={() => {
            if (!continuing.current) return false;
            return (
              (typeof returnFocusRef === "function"
                ? returnFocusRef()
                : returnFocusRef?.current) ?? true
            );
          }}
        >
          <Dialog.Title>
            {t("저장하지 않은 변경")} {count}
            {t("건")}
          </Dialog.Title>
          <Dialog.Description>{t(description)}</Dialog.Description>
          <div className="workspaceModalActions">
            <Dialog.Close>{t("계속 편집")}</Dialog.Close>
            <button
              type="button"
              onClick={() => {
                continuing.current = false;
                onDiscard();
              }}
            >
              {t("버리고 이동")}
            </button>
            {onSave && (
              <button
                type="button"
                className="primary"
                onClick={() => {
                  continuing.current = false;
                  onSave();
                }}
                disabled={!canSave}
              >
                {t("저장 후 이동")}
              </button>
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
