import { useState } from "react";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { useRemote } from "../../web/app/approvals/client";
import { chatUrl, type Person } from "./live";

export function PeoplePicker({
  selected,
  onChange,
  exclude,
}: {
  selected: Person[];
  onChange: (items: Person[]) => void;
  exclude: string[];
}) {
  const { t } = useLanguage();
  const [q, setQ] = useState("");
  const found = useRemote<{ people: Person[]; hasMore: boolean }>(
    q.trim() ? chatUrl("people", { q: q.trim() }) : null,
  );
  const candidates = found.data?.people.filter(
    (p) => !exclude.includes(p.id) && !selected.some((s) => s.id === p.id),
  );
  return (
    <>
      <TextField
        label="직원 검색"
        value={q}
        placeholder={t("이름, 사번 또는 이메일")}
        onChange={(e) => setQ(e.target.value)}
      />
      {found.data?.hasMore && (
        <p>{t("검색 결과가 많습니다. 이름이나 사번을 더 입력하세요.")}</p>
      )}
      {found.error && <p role="alert">{t(found.error)}</p>}
      {candidates?.length === 0 && <p>{t("검색 결과가 없습니다.")}</p>}
      <ul className="chatPeople">
        {candidates?.map((p) => (
          <li key={p.id}>
            <ActionButton
              disabled={selected.length >= 100}
              onClick={() => {
                onChange([...selected, p]);
                setQ("");
              }}
            >
              {p.name} ({p.employeeNo}) {p.organization}
            </ActionButton>
          </li>
        ))}
      </ul>
      <ul className="chatPeople">
        {selected.map((p) => (
          <li key={p.id}>
            <ActionButton
              aria-label={p.name + " " + t("선택 해제")}
              onClick={() => onChange(selected.filter((s) => s.id !== p.id))}
            >
              {p.name} ({p.employeeNo}) ×
            </ActionButton>
          </li>
        ))}
      </ul>
    </>
  );
}
