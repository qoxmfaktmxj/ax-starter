"use client";

import { useState } from "react";
import type { MesOrders } from "@/packages/contracts/mes";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { Notice } from "@/packages/ui/workspace/Notice";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { useGuardedNavigation } from "../NavigationGuard";
import { FetchState, PageShell } from "../PageShell";
import { useLive } from "../useLive";
import { Performance } from "./Performance";
import { Progress } from "./Progress";
import { Release } from "./Release";
import "@/packages/ui/workspace/forms.css";
import "./mes.css";

const tabs = ["진행 현황", "배포 대기", "설비 효율"] as const;

function Board() {
  const { t } = useLanguage();
  const navigate = useGuardedNavigation();
  const [orgId, setOrgId] = useState("");
  const [tab, setTab] = useState<(typeof tabs)[number]>("진행 현황");
  const [notice, setNotice] = useState("");
  const live = useLive<MesOrders>(
    "/api/mes/orders" + (orgId ? "?" + new URLSearchParams({ orgId }) : ""),
    30,
  );
  const { data, last } = live;
  if (!last) return <FetchState {...live} />;
  const saved = (message: string) => {
    setNotice(message);
    live.reload();
  };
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
              })
            }
          />
          <ActionButton onClick={live.reload}>{t("새로고침")}</ActionButton>
        </div>
        <nav className="inboxActions" aria-label={t("생산 현황 보기")}>
          {tabs.map((label) => (
            <ActionButton
              key={label}
              aria-pressed={tab === label}
              primary={tab === label}
              onClick={() => {
                if (label !== tab)
                  navigate(() => {
                    setTab(label);
                    setNotice("");
                  });
              }}
            >
              {t(label)}
              {label === "배포 대기" && " " + (data?.candidates.length ?? "")}
            </ActionButton>
          ))}
        </nav>
      </section>
      {live.error && <FetchState {...live} />}
      <Notice tone="success">{notice}</Notice>
      {!data ? (
        !live.error && <FetchState reload={live.reload} />
      ) : tab === "진행 현황" ? (
        <Progress key={data.orgId} data={data} at={live.at} saved={saved} />
      ) : tab === "배포 대기" ? (
        <Release key={data.orgId} data={data} at={live.at} saved={saved} />
      ) : (
        data.orgId && (
          <Performance
            key={data.orgId}
            orgId={data.orgId}
            workCenters={data.workCenters}
          />
        )
      )}
    </>
  );
}

export default function Page() {
  return (
    <PageShell
      title="생산 현황"
      currentHref="/mes"
      permission="manufacturing.manage"
    >
      <Board />
    </PageShell>
  );
}
