"use client";
import { ConfirmDialog } from "@/packages/ui/ConfirmDialog";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  SaveButton,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import type { WorkspaceUser } from "../useWorkspaceUser";
import type { EmployeeBatchEdit } from "./useEmployeeBatchEdit";
import type { EmployeeDraft } from "./useEmployeeDraft";
import type { EmployeeSave } from "./useEmployeeSave";

/** 일괄편집 도구 줄과 추가, 삭제 예정 확인 대화상자. */
export function EmployeeToolbar({
  me,
  draft,
  saving,
  edit,
  selectedCount,
  loading,
  editing,
}: {
  me: WorkspaceUser;
  draft: EmployeeDraft;
  saving: EmployeeSave;
  edit: EmployeeBatchEdit;
  selectedCount: number;
  loading: boolean;
  editing: boolean;
}) {
  const { t } = useLanguage();
  const { changes, draftRows, draftState } = draft;
  const { busy, commitEditingRef, saveAndContinue } = saving;
  const { adding, setAdding } = edit;
  const dirty = changes.length > 0;
  return (
    <>
      <div className="workspaceToolbar">
        <ActionButton
          onClick={edit.addRow}
          disabled={
            !me.permissions.includes("emp.create") ||
            busy ||
            loading ||
            !draft.baseRows.length ||
            draftRows.length >= 100
          }
        >
          {t("추가")}
        </ActionButton>
        <ActionButton
          onClick={edit.deleteSelected}
          disabled={
            busy || !selectedCount || !me.permissions.includes("emp.delete")
          }
        >
          {t("삭제")}
        </ActionButton>
        <SaveButton
          count={changes.length}
          pending={busy}
          onPointerDown={() => commitEditingRef.current?.()}
          onClick={() => void saveAndContinue()}
          disabled={loading || (!dirty && !editing)}
        />
        <ActionButton
          onClick={() => edit.restoreDraft("undo")}
          disabled={busy || draftState.undo.length === 0}
        >
          {t("실행 취소")}
        </ActionButton>
        <ActionButton
          onClick={() => edit.restoreDraft("redo")}
          disabled={busy || draftState.redo.length === 0}
        >
          {t("다시 실행")}
        </ActionButton>
        <span className={dirty ? "dirtyCount" : undefined}>
          {t("변경")} {changes.length}
          {t("건")}
        </span>
      </div>
      <ConfirmDialog
        open={adding !== null}
        title="사원 추가"
        description="새 사번을 입력하세요. 영문 대문자, 숫자, 하이픈을 사용할 수 있습니다."
        onConfirm={edit.confirmAdd}
        onCancel={() => setAdding(null)}
      >
        <TextField
          label="사번"
          required
          value={adding?.employeeNo ?? ""}
          onChange={(event) =>
            adding && setAdding({ ...adding, employeeNo: event.target.value })
          }
        />
        <TextField
          label="이름"
          required
          value={adding?.name ?? ""}
          onChange={(event) =>
            adding && setAdding({ ...adding, name: event.target.value })
          }
        />
      </ConfirmDialog>
      <ConfirmDialog
        open={edit.deleteQuestion !== null}
        title={edit.deleteQuestion ?? ""}
        onConfirm={edit.confirmDelete}
        onCancel={() => edit.setDeleteQuestion(null)}
      />
    </>
  );
}
