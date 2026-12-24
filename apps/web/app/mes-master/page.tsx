"use client";

import { useState } from "react";
import type { MesMasters } from "@/packages/contracts/mes";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { Notice } from "@/packages/ui/workspace/Notice";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import {
  ActionButton,
  GridLayout,
  GridPanel,
} from "@/packages/ui/workspace/Workspace";
import { leaveWorkspace } from "../leaveWorkspace";
import { useGuardedNavigation } from "../NavigationGuard";
import { FetchState, PageShell } from "../PageShell";
import { PickList } from "../PickList";
import { useLive } from "../useLive";
import { columns, rowsFor, tabs, type Tab } from "./columns";
import {
  EquipmentForm,
  LotRuleForm,
  ProcessForm,
  ReasonForm,
  ShiftForm,
} from "./forms";
import { StandardForm } from "./StandardForm";
import "@/packages/ui/workspace/forms.css";
import "./mes-master.css";

// 다른 화면의 안내가 필요한 기준으로 바로 열도록 주소에 남긴다.
function readTab(): Tab {
  const tab = new URLSearchParams(window.location.search).get("tab");
  return tab && Object.hasOwn(tabs, tab) ? (tab as Tab) : "process";
}
/** 목록이 비었을 때의 안내와, 먼저 등록할 화면. */
const empty: Record<Tab, { text: string; href?: string; label?: string }> = {
  process: { text: "등록된 공정이 없습니다. 옆에서 첫 공정을 등록하세요." },
  reason: { text: "등록된 사유가 없습니다. 옆에서 첫 사유를 등록하세요." },
  shift: { text: "등록된 근무조가 없습니다. 옆에서 첫 근무조를 등록하세요." },
  standard: {
    text: "등록된 공정 라우팅이 없습니다. 재고/생산의 생산 탭에서 BOM과 공정 라우팅을 먼저 등록하세요.",
    href: "/manufacturing",
    label: "재고/생산으로 이동",
  },
  equipment: {
    text: "등록된 설비가 없습니다. 설비보전에서 설비를 먼저 등록하세요.",
    href: "/maintenance",
    label: "설비보전으로 이동",
  },
  lotRule: {
    text: "등록된 품목이 없습니다. 재고/생산의 기준정보에서 품목을 먼저 등록하세요.",
    href: "/manufacturing",
    label: "재고/생산으로 이동",
  },
};

function Editor({
  tab,
  data,
  selectedId,
  saved,
}: {
  tab: Tab;
  data: MesMasters;
  selectedId: string;
  saved: () => void;
}) {
  const { t } = useLanguage();
  const props = { orgId: data.orgId ?? "", saved };
  const pick = <T extends { id: string }>(rows: T[]) =>
    rows.find((row) => row.id === selectedId);
  if (tab === "process")
    return <ProcessForm {...props} row={pick(data.processes)} />;
  if (tab === "reason")
    return <ReasonForm {...props} row={pick(data.reasons)} />;
  if (tab === "shift") return <ShiftForm {...props} row={pick(data.shifts)} />;
  const equipment = pick(data.equipment);
  if (tab === "equipment" && equipment)
    return data.workCenters.length ? (
      <EquipmentForm
        {...props}
        row={equipment}
        workCenters={data.workCenters}
      />
    ) : (
      <p>
        {t(
          "등록된 작업장이 없습니다. 재고/생산의 기준정보에서 작업장을 먼저 등록하세요.",
        )}
      </p>
    );
  const item = pick(data.items);
  if (tab === "lotRule" && item) return <LotRuleForm {...props} row={item} />;
  const routing = pick(data.routings);
  if (tab === "standard" && routing)
    return data.processes.length ? (
      <StandardForm {...props} routing={routing} data={data} />
    ) : (
      <p>
        {t("공정을 먼저 등록하세요. 작업표준은 공정에서 시간을 가져옵니다.")}
      </p>
    );
  return <p>{t("목록에서 고르면 내용을 고칠 수 있습니다.")}</p>;
}

function Masters() {
  const { t } = useLanguage();
  const navigate = useGuardedNavigation();
  const [orgId, setOrgId] = useState("");
  const [tab, setTab] = useState(readTab);
  const [selectedId, setSelectedId] = useState("");
  // 새로 등록하거나 저장한 뒤 목록의 선택과 폼을 비운다.
  const [round, setRound] = useState(0);
  const [notice, setNotice] = useState("");
  const live = useLive<MesMasters>(
    "/api/mes/masters" + (orgId ? "?" + new URLSearchParams({ orgId }) : ""),
  );
  const { data, last } = live;
  if (!last) return <FetchState {...live} />;
  const reset = () => {
    setSelectedId("");
    setRound((value) => value + 1);
  };
  const open = (next: Tab) => {
    setTab(next);
    setNotice("");
    reset();
    const url = new URL(window.location.href);
    url.searchParams.set("tab", next);
    window.history.replaceState(window.history.state, "", url);
  };
  const count = (key: Tab, masters: MesMasters) => {
    if (key === "standard")
      return (
        masters.routings.filter((row) => row.standard).length +
        "/" +
        masters.routings.length
      );
    if (key === "equipment")
      return (
        masters.equipment.filter((row) => row.workCenterId).length +
        "/" +
        masters.equipment.length
      );
    if (key === "lotRule")
      return masters.items.filter((row) => row.lotRule).length;
    return rowsFor(key, masters, t).length;
  };
  const rows = data ? rowsFor(tab, data, t) : [];
  const appendable = tab === "process" || tab === "reason" || tab === "shift";
  // 저장해서 버전이 오르면 폼을 새 값으로 다시 연다.
  const version =
    data &&
    {
      process: data.processes.find((row) => row.id === selectedId)?.rowVersion,
      reason: data.reasons.find((row) => row.id === selectedId)?.rowVersion,
      shift: data.shifts.find((row) => row.id === selectedId)?.rowVersion,
      equipment: data.equipment.find((row) => row.id === selectedId)
        ?.workCenterId,
      lotRule: data.items.find((row) => row.id === selectedId)?.lotRule
        ?.rowVersion,
      standard: data.routings.find((row) => row.id === selectedId)?.standard
        ?.rowVersion,
    }[tab];
  const { text, href, label } = empty[tab];
  return (
    <>
      <section className="inboxPanel manufacturingToolbar">
        <div className="manufacturingFields manufacturingOrganization">
          <SelectField
            label="조직"
            options={last.organizations.map((org) => ({
              id: org.id,
              label: org.name,
            }))}
            value={orgId || (last.orgId ?? "")}
            disabled={last.organizations.length < 2}
            onChange={(id) =>
              navigate(() => {
                setOrgId(id);
                setNotice("");
                reset();
              })
            }
          />
          <ActionButton
            onClick={() =>
              navigate(() => {
                reset();
                live.reload();
              })
            }
          >
            {t("새로고침")}
          </ActionButton>
        </div>
        <nav className="inboxActions" aria-label={t("기준정보 종류")}>
          {(Object.keys(tabs) as Tab[]).map((key) => (
            <ActionButton
              key={key}
              aria-pressed={tab === key}
              primary={tab === key}
              onClick={() => {
                if (key !== tab) navigate(() => open(key));
              }}
            >
              {t(tabs[key]) + (data ? " " + count(key, data) : "")}
            </ActionButton>
          ))}
        </nav>
      </section>
      {live.error && <FetchState {...live} />}
      <Notice tone="success">{notice}</Notice>
      {!data ? (
        !live.error && <FetchState reload={live.reload} />
      ) : (
        <section
          className="lotWorkspace mesMaster"
          onInput={() => setNotice("")}
        >
          <GridLayout>
            <GridPanel title={tabs[tab]}>
              {rows.length ? (
                <PickList
                  key={tab + round}
                  label={tabs[tab]}
                  columns={columns[tab]}
                  rows={rows}
                  at={live.at}
                  select={(id) =>
                    navigate(() => {
                      setSelectedId(id);
                      setNotice("");
                    })
                  }
                />
              ) : (
                <div className="manufacturingForm">
                  <p role="status">{t(text)}</p>
                  {href && label && (
                    <div>
                      <ActionButton
                        onClick={() => navigate(() => leaveWorkspace(href))}
                      >
                        {t(label)}
                      </ActionButton>
                    </div>
                  )}
                </div>
              )}
            </GridPanel>
            <GridPanel title="등록/수정">
              <div className="manufacturingForm">
                {appendable && selectedId && (
                  <div>
                    <ActionButton onClick={() => navigate(reset)}>
                      {t("새로 등록")}
                    </ActionButton>
                  </div>
                )}
                {(rows.length > 0 || appendable) && (
                  <Editor
                    key={[tab, round, selectedId, version].join(":")}
                    tab={tab}
                    data={data}
                    selectedId={selectedId}
                    saved={() => {
                      setNotice(t("저장했습니다."));
                      if (!selectedId) reset();
                      live.reload();
                    }}
                  />
                )}
              </div>
            </GridPanel>
          </GridLayout>
        </section>
      )}
    </>
  );
}

export default function Page() {
  return (
    <PageShell
      title="MES 기준정보"
      currentHref="/mes-master"
      permission="manufacturing.manage"
    >
      <Masters />
    </PageShell>
  );
}
