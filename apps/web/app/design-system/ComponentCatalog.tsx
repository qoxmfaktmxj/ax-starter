import { ConfirmDialogExample } from "@/packages/ui/ConfirmDialogExample";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { useState } from "react";
import { EmployeeStatusBadge } from "@/packages/ui/workspace/EmployeeStatusBadge";
import { AccessProgress } from "@/packages/ui/workspace/WorkspaceAccess";
import { SaveButtonExample } from "./SaveButtonExample";
import { TextFieldExample } from "./TextFieldExample";
import "./catalog.css";

function StatusExample() {
  const { t } = useLanguage();
  return (
    <section
      className="workReading badgeExample"
      aria-labelledby="badge-example-title"
    >
      <header className="specimenHeading">
        <h2 id="badge-example-title">{t("상태 배지")}</h2>
        <code>EmployeeStatusBadge</code>
      </header>
      <table aria-label={t("사원 상태별 그리드 표시")}>
        <thead>
          <tr>
            <th scope="col">{t("상태 코드")}</th>
            <th scope="col">{t("그리드 표시")}</th>
          </tr>
        </thead>
        <tbody>
          {["ACTIVE", "LEAVE"].map((status) => (
            <tr key={status}>
              <th scope="row">{status}</th>
              <td>
                <EmployeeStatusBadge status={status} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function ConfirmExample() {
  const { t } = useLanguage();
  return (
    <section className="workReading" aria-labelledby="confirm-example-title">
      <header className="specimenHeading">
        <h2 id="confirm-example-title">{t("확인 대화상자")}</h2>
        <code>ConfirmDialog</code>
      </header>
      <ConfirmDialogExample />
    </section>
  );
}

function AccessExample() {
  const { t } = useLanguage();
  return (
    <section className="workReading" aria-labelledby="access-example-title">
      <header className="specimenHeading">
        <h2 id="access-example-title">{t("권한 확인")}</h2>
        <code>AccessProgress</code>
      </header>
      <AccessProgress />
    </section>
  );
}

const examples = [
  { id: "save", label: "저장 버튼", preview: <SaveButtonExample /> },
  { id: "field", label: "입력 필드", preview: <TextFieldExample /> },
  { id: "confirm", label: "확인 대화상자", preview: <ConfirmExample /> },
  { id: "access", label: "권한 확인", preview: <AccessExample /> },
  {
    id: "badge",
    label: "상태 배지",
    preview: <StatusExample />,
  },
];

export function ComponentCatalog() {
  const { t } = useLanguage();
  const [selected, setSelected] = useState("save");
  return (
    <div className="componentCatalog">
      <nav
        className="catalogIndex workspaceChoices"
        aria-label={t("컴포넌트 목록")}
      >
        {examples.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={selected === id}
            aria-controls={`catalog-${id}`}
            onClick={() => setSelected(id)}
          >
            {t(label)}
          </button>
        ))}
      </nav>
      <div className="catalogPreviews">
        {examples.map(({ id, preview }) => (
          <div key={id} id={`catalog-${id}`} hidden={selected !== id}>
            {preview}
          </div>
        ))}
      </div>
    </div>
  );
}
