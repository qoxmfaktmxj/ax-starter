"use client";
import { Dialog } from "@base-ui/react/dialog";
import { useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { useLanguage } from "./i18n/LanguageProvider";
import { ActionButton, TextField } from "./workspace/Workspace";

export function ConfirmDialogExample() {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [name, setName] = useState("");
  function close() {
    if (name) setConfirm(true);
    else setOpen(false);
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : close())}
    >
      <p>
        {t("이름을 입력한 뒤 닫기를 눌러 변경을 버리거나 계속 편집하세요.")}
      </p>
      <Dialog.Trigger render={<ActionButton />}>{t("수정")}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="workspaceModalBackdrop" />
        <Dialog.Popup className="workspaceModalPopup">
          <Dialog.Title>{t("사원 정보 수정")}</Dialog.Title>
          <div className="workDialogFields">
            <TextField
              label="이름"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="workspaceModalActions">
            <ActionButton onClick={close}>{t("닫기")}</ActionButton>
          </div>
          <ConfirmDialog
            open={confirm}
            title="수정한 내용을 버릴까요?"
            onCancel={() => setConfirm(false)}
            onConfirm={() => {
              setName("");
              setConfirm(false);
              setOpen(false);
            }}
          />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
