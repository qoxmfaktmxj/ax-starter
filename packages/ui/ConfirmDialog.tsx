"use client";
import type { ReactNode, RefObject } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { useLanguage } from "./i18n/LanguageProvider";
import { ActionButton } from "./workspace/Workspace";

/**
 * 입력을 잃거나 되돌리기 어려운 행동 앞에서 묻는다. window.confirm과 window.prompt 대신 쓴다.
 * children에 입력을 넣으면 확인이 폼 제출이라 required 같은 검증이 먼저 돈다.
 * 취소가 첫 버튼이라 입력이 없을 때 처음 포커스를 받는다. Esc와 바깥 클릭도 취소다.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "확인",
  cancelLabel = "취소",
  pending = false,
  onConfirm,
  onCancel,
  children,
  returnFocusRef,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 확인한 요청이 끝나기 전. 두 버튼을 막고 닫히지 않는다. */
  pending?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
  /** 닫은 뒤 포커스를 돌려줄 곳. 없으면 열기 전 위치로 돌아간다. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { t } = useLanguage();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="workspaceModalBackdrop" />
        <Dialog.Popup
          className="workspaceModalPopup"
          finalFocus={returnFocusRef}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!pending) onConfirm();
            }}
          >
            <Dialog.Title>{t(title)}</Dialog.Title>
            {description && (
              <Dialog.Description>{t(description)}</Dialog.Description>
            )}
            {children && <div className="workDialogFields">{children}</div>}
            <div className="workspaceModalActions">
              <ActionButton disabled={pending} onClick={onCancel}>
                {t(cancelLabel)}
              </ActionButton>
              <ActionButton type="submit" primary pending={pending}>
                {t(confirmLabel)}
              </ActionButton>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
