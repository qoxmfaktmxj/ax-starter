"use client";
import type { EmployeeQuery } from "@/packages/contracts/employees";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import {
  ActionButton,
  SearchPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { WorkspaceIcon } from "@/packages/ui/workspace/WorkspaceIcon";
import { organizations } from "./columns";
import type { EmployeeFilter, LeaveAction } from "./useEmployeeSave";

export function EmployeeSearch({
  loading,
  busy,
  query,
  draftFilter,
  setDraftFilter,
  requestAction,
}: {
  loading: boolean;
  busy: boolean;
  query: EmployeeQuery;
  draftFilter: EmployeeFilter;
  setDraftFilter: (filter: EmployeeFilter) => void;
  requestAction: (action: LeaveAction) => Promise<void>;
}) {
  const { t } = useLanguage();
  return (
    <SearchPanel
      pending={loading}
      disabled={busy}
      id="employee-query"
      aria-label={t("사원 검색")}
      onSubmit={(event) => {
        event.preventDefault();
        requestAction("search");
      }}
    >
      <h2>
        <WorkspaceIcon name="search" />
        {t("검색 조건")}
      </h2>
      <TextField
        label={t("사번")}
        placeholder={t("사번 입력")}
        value={draftFilter.employeeNo}
        onChange={(event) =>
          setDraftFilter({
            ...draftFilter,
            employeeNo: event.target.value,
          })
        }
      />
      <TextField
        label={t("이름")}
        type="search"
        placeholder={t("사원 이름 검색")}
        value={draftFilter.name}
        onChange={(event) =>
          setDraftFilter({ ...draftFilter, name: event.target.value })
        }
      />
      <SelectField
        label="조직"
        optional="전체"
        value={draftFilter.orgId}
        onChange={(orgId) => setDraftFilter({ ...draftFilter, orgId })}
        options={organizations.map((org) => ({ id: org.id, label: org.name }))}
      />
      <SelectField
        label="상태"
        optional="전체"
        value={draftFilter.status}
        onChange={(status) => setDraftFilter({ ...draftFilter, status })}
        options={[
          { id: "ACTIVE", label: t("재직") },
          { id: "LEAVE", label: t("휴직") },
          { id: "RETIRED", label: t("퇴직") },
        ]}
      />
      <ActionButton
        className="employeeReset"
        disabled={
          busy ||
          loading ||
          (!Object.values(draftFilter).some(Boolean) &&
            !Object.keys(query.filters).length)
        }
        onClick={() => void requestAction("reset-search")}
      >
        {t("초기화")}
      </ActionButton>
    </SearchPanel>
  );
}
