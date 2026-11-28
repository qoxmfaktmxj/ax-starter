"use client";
import { useLanguage } from "./i18n/LanguageProvider";

import { Dialog } from "@base-ui/react/dialog";

export function DirtyDialog({
  open,
  count,
  onContinue,
  onDiscard,
  onSave,
  canSave = true,
}: {
  open: boolean;
  count: number;
  onContinue: () => void;
  onDiscard: () => void;
  onSave: () => void;
  canSave?: boolean;
}) {
  const { t } = useLanguage();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onContinue();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="workspaceModalBackdrop" />
        <Dialog.Popup className="workspaceModalPopup">
          <Dialog.Title>
            {t("저장하지 않은 변경")} {count}
            {t("건")}
          </Dialog.Title>
          <Dialog.Description>
            {t("이동하면 현재 입력이 사라집니다.")}
          </Dialog.Description>
          <div className="workspaceModalActions">
            <Dialog.Close onClick={onContinue}>{t("계속 편집")}</Dialog.Close>
            <button type="button" onClick={onDiscard}>
              {t("버리고 이동")}
            </button>
            <button
              type="button"
              className="primary"
              onClick={onSave}
              disabled={!canSave}
            >
              {t("저장 후 이동")}
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
