"use client";

import { useState } from "react";
import type { ManufacturingSnapshot } from "@/packages/contracts/manufacturing";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import { useSessionExpiry, useGuardedNavigation } from "../NavigationGuard";
import { FetchState, PageShell } from "../PageShell";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { Planning } from "./Planning";
import { Register } from "./Register";
import { RegisterArea } from "./RegisterArea";
import {
  actionsByTab,
  endpoint,
  labels,
  tabs,
  type Action,
  type Tab,
} from "./actions";
import "@/packages/ui/workspace/forms.css";

function Workbench() {
  const { t } = useLanguage();
  const unauthorized = useSessionExpiry();
  const navigate = useGuardedNavigation();
  const [orgId, setOrgId] = useState("");
  const [page, setPage] = useState(1);
  const [tab, setTab] = useState<Tab>("재고");
  const [action, setAction] = useState<Action | null>(null);
  const [notice, setNotice] = useState("");
  const query = new URLSearchParams({ page: String(page) });
  if (orgId) query.set("orgId", orgId);
  const remote = useRemote<ManufacturingSnapshot>(
    endpoint + "?" + query,
    unauthorized,
  );
  const data = remote.data;

  if (!data) return <FetchState {...remote} />;
  return (
    <>
      <section className="inboxPanel manufacturingToolbar">
        <div className="manufacturingFields manufacturingOrganization">
          <SelectField
            label="조직"
            options={data.organizations.map((org) => ({
              id: org.id,
              label: org.name,
            }))}
            value={data.orgId ?? ""}
            disabled={data.organizations.length === 0}
            onChange={(id) =>
              navigate(() => {
                setOrgId(id);
                setPage(1);
                setAction(null);
                setNotice("");
              })
            }
          />
          <ActionButton
            onClick={() =>
              navigate(() => {
                setAction(null);
                remote.reload();
              })
            }
          >
            {t("새로고침")}
          </ActionButton>
        </div>
        <nav className="inboxActions" aria-label={t("제조 업무")}>
          {tabs.map((label) => (
            <ActionButton
              key={label}
              aria-pressed={tab === label}
              primary={tab === label}
              onClick={() => {
                if (label !== tab)
                  navigate(() => {
                    if (tab === "생산계획") remote.reload();
                    setTab(label);
                    setAction(null);
                    setNotice("");
                  });
              }}
            >
              {t(label)}
            </ActionButton>
          ))}
        </nav>
      </section>
      {data.orgId &&
        (tab === "생산계획" ? (
          <Planning key={data.orgId} data={data} />
        ) : (
          <>
            <section className="inboxPanel">
              {tab === "재고" && (
                <p>
                  {t(
                    data.valuationActive
                      ? "재고 평가 적용 중"
                      : "재고 평가 개시 전 / 수량만 기록",
                  )}
                </p>
              )}
              <div className="inboxActions">
                {actionsByTab[tab].map((key) => (
                  <ActionButton
                    key={key}
                    aria-pressed={action === key}
                    onClick={() =>
                      navigate(() => {
                        setAction(action === key ? null : key);
                        setNotice("");
                      })
                    }
                  >
                    {t(labels[key])}
                  </ActionButton>
                ))}
              </div>
              {notice && <p role="status">{t(notice)}</p>}
              {action && (
                <Register
                  key={action}
                  action={action}
                  data={data}
                  onSaved={() => {
                    setNotice("저장했습니다.");
                    setAction(null);
                    remote.reload();
                  }}
                />
              )}
            </section>
            <RegisterArea
              data={data}
              tab={tab}
              page={page}
              setPage={(next) =>
                navigate(() => {
                  setAction(null);
                  setPage(next);
                })
              }
            />
          </>
        ))}
    </>
  );
}

export default function Page() {
  return (
    <PageShell
      currentHref="/manufacturing"
      title="재고/생산 관리"
      permission="manufacturing.manage"
    >
      <Workbench />
    </PageShell>
  );
}
