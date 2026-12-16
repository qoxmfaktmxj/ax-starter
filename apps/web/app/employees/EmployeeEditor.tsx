"use client";

import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useRef, useState, type FormEvent } from "react";
import ko from "zod/v4/locales/ko.js";
import {
  employeeUpdate,
  type BatchSaveResult,
  type EmployeeRow,
} from "@/packages/contracts/employees";
import { ConfirmDialog } from "@/packages/ui/ConfirmDialog";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { WorkspaceIcon } from "@/packages/ui/workspace/WorkspaceIcon";
import { clientUuid } from "../clientUuid";
import type { WorkspaceUser } from "../useWorkspaceUser";
import { jsonPost } from "./employee-http";

const labels = {
  name: "이름",
  position: "직책",
  status: "상태",
  hireDate: "입사일",
  email: "이메일",
} as const;
type Field = keyof typeof labels;
type Edits = Partial<Pick<EmployeeRow, Field>>;

export function EmployeeEditor({
  employee,
  me,
  onSaved,
  onReload,
}: {
  employee: EmployeeRow;
  me: WorkspaceUser;
  onSaved: (updated: EmployeeRow) => void;
  onReload: () => void;
}) {
  const { t } = useLanguage();
  const [original, setOriginal] = useState<EmployeeRow | null>(null);
  const [values, setValues] = useState<Edits>({});
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  // 수정한 내용을 버릴지 묻는 중. reload는 버린 뒤 최신 정보를 다시 불러온다.
  const [discarding, setDiscarding] = useState<"close" | "reload" | null>(null);
  const lock = useRef(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  const dirty = Object.keys(values).length > 0;

  useEffect(() => {
    if (!original || !dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [original, dirty]);

  function change(field: Field, value: string) {
    if (!original) return;
    const next = value;
    setValues((old) => {
      const result = { ...old, [field]: next };
      if ((original[field] ?? "") === (next ?? "")) delete result[field];
      return result;
    });
    setError("");
  }
  function close() {
    if (lock.current) return;
    if (dirty) {
      setDiscarding("close");
      return;
    }
    setOriginal(null);
    setValues({});
  }
  function discard() {
    const reload = discarding === "reload";
    setDiscarding(null);
    setOriginal(null);
    setValues({});
    if (reload) onReload();
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!original || lock.current || conflict || !dirty) return;
    const check = employeeUpdate.safeParse(values, { error: ko().localeError });
    if (!check.success) {
      const issue = check.error.issues[0];
      setError(t(labels[issue.path[0] as Field]) + " - " + issue.message);
      return;
    }
    const changes = [
      {
        kind: "update",
        rowId: original.id,
        rowVersion: original.rowVersion,
        values: check.data,
      },
    ];
    const key = JSON.stringify(changes);
    if (request.current?.key !== key)
      request.current = { key, id: clientUuid() };
    lock.current = true;
    setSaving(true);
    setError("");
    try {
      const { status, data } = await jsonPost<
        BatchSaveResult & { message?: string }
      >("/api/employees/batch", { requestId: request.current.id, changes });
      if (status === 200 && data.ok) {
        const version = data.versions?.find((v) => v.rowId === original.id);
        if (!version) throw new Error("missing_saved_version");
        setOriginal(null);
        setValues({});
        onSaved({
          ...original,
          ...check.data,
          rowVersion: version.rowVersion,
        });
        return;
      }
      if (!data.ok && data.conflicts?.length) {
        setConflict(true);
        return;
      }
      setError(
        status === 401
          ? t("세션이 만료되었습니다. 입력을 복사한 뒤 다시 로그인하세요.")
          : t(
              (!data.ok && data.rowErrors?.[0]?.message) ||
                data.message ||
                "저장을 완료하지 못했습니다",
            ),
      );
    } catch {
      setError(
        t("응답을 받지 못했습니다. 같은 요청으로 다시 저장할 수 있습니다."),
      );
    } finally {
      lock.current = false;
      setSaving(false);
    }
  }
  function input(field: Exclude<Field, "status">, type = "text") {
    if (!original) return null;
    const value = Object.hasOwn(values, field)
      ? values[field]
      : original[field];
    return (
      <TextField
        label={t(labels[field])}
        type={type}
        value={value ?? ""}
        required={field === "name" || field === "hireDate"}
        maxLength={
          field === "name"
            ? 80
            : field === "position"
              ? 50
              : field === "email"
                ? 254
                : undefined
        }
        onChange={(e) => change(field, e.target.value)}
      />
    );
  }
  return (
    <Dialog.Root
      open={original !== null}
      onOpenChange={(open) => {
        if (!open) {
          close();
          return;
        }
        request.current = null;
        setValues({});
        setError("");
        setConflict(false);
        setOriginal(employee);
      }}
    >
      <Dialog.Trigger className="employeeEditTrigger">
        <WorkspaceIcon name="edit" />
        {t("수정")}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="workspaceModalBackdrop" />
        <Dialog.Popup className="workspaceModalPopup employeeEditPopup">
          {original && (
            <form onSubmit={save}>
              <header>
                <Dialog.Title>{t("사원 정보 수정")}</Dialog.Title>
                <Dialog.Description>
                  {original.name} / {original.employeeNo} / {original.orgName}
                </Dialog.Description>
              </header>
              <fieldset disabled={saving} className="employeeEditFields">
                {input("name")}
                {input("position")}
                {input("hireDate", "date")}
                <label>
                  {t("상태")}
                  <select
                    value={values.status ?? original.status}
                    onChange={(e) => change("status", e.target.value)}
                  >
                    <option value="ACTIVE">{t("재직")}</option>
                    <option value="LEAVE">{t("휴직")}</option>
                  </select>
                </label>
                {me.fields.contact?.read &&
                  me.fields.contact.write &&
                  input("email", "email")}
                {me.fields.salary?.read && (
                  <TextField
                    label="월급"
                    readOnly
                    value={original.monthlySalary ?? ""}
                    hint="기본급 변경은 효력일별 급여 기준에서 처리합니다."
                  />
                )}
              </fieldset>
              {error && <p role="alert">{error}</p>}
              {conflict && (
                <p role="alert">
                  {t(
                    "다른 저장으로 내용이 변경됐습니다. 입력을 유지했습니다. 최신 값을 확인하고 수정하세요.",
                  )}{" "}
                  <ActionButton onClick={() => setDiscarding("reload")}>
                    {t("최신 정보 보기")}
                  </ActionButton>
                </p>
              )}
              <footer className="workspaceModalActions">
                <ActionButton disabled={saving} onClick={close}>
                  {t("취소")}
                </ActionButton>
                <ActionButton
                  className="primary"
                  type="submit"
                  pending={saving}
                  pendingLabel={t("저장 중")}
                  disabled={!dirty || saving || conflict}
                >
                  {t("저장")}
                </ActionButton>
              </footer>
            </form>
          )}
          {/* form 밖에 둔다. 안에 두면 확인의 submit이 저장 form까지 올라간다. */}
          <ConfirmDialog
            open={discarding !== null}
            title="수정한 내용을 버릴까요?"
            onConfirm={discard}
            onCancel={() => setDiscarding(null)}
          />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
