"use client";

import { useState } from "react";
import {
  benefitCycleLabels,
  benefitPayrollLabels,
} from "@/packages/contracts/benefits";
import type {
  BenefitRequest,
  BenefitsWorkspace,
} from "@/packages/contracts/benefits";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  WorkspaceShell,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { availableShortcuts, groupwareMenu } from "../home/navigation";
import { leaveWorkspace, signOutWorkspace } from "../leaveWorkspace";
import {
  PurchaseNavigation,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { FetchState } from "../purchasing/Workspace";
import { scopeLabel, useWorkspaceUser } from "../useWorkspaceUser";
import {
  ApplyForm,
  DecisionForm,
  PolicyForm,
  useWon,
  WithdrawButton,
} from "./Forms";
import "../my-requests/inbox.css";
import "./benefits.css";

type Tab = "self" | "inbox" | "policies";
const titles = {
  self: "내 복리후생",
  inbox: "복리후생 신청 처리",
  policies: "지원 기준",
};
const statuses = {
  PENDING: "접수",
  APPROVED: "승인",
  REJECTED: "반려",
  WITHDRAWN: "회수",
};

function RequestDetail({
  row,
  review,
  today,
  complete,
}: {
  row: BenefitRequest;
  review: boolean;
  today: string;
  complete: () => void;
}) {
  const { t, dateFormat } = useLanguage();
  const won = useWon();
  return (
    <GridPanel title="신청 상세">
      <div className="inboxDetail">
        <dl>
          <dt>{t("지원항목")}</dt>
          <dd>{row.benefitName}</dd>
          {review && (
            <>
              <dt>{t("신청자")}</dt>
              <dd>
                {row.employeeName} / {row.orgName}
              </dd>
            </>
          )}
          <dt>{t("신청 일시")}</dt>
          <dd>{dateFormat.format(new Date(row.submittedAt))}</dd>
          <dt>{t("신청 상태")}</dt>
          <dd>{t(statuses[row.status])}</dd>
          <dt>{t("지원 한도")}</dt>
          <dd>{won.format(row.limitAmount)}</dd>
          {row.budgetPeriod && (
            <>
              <dt>{t("한도 귀속기간")}</dt>
              <dd>{row.budgetPeriod}</dd>
            </>
          )}
          <dt>{t("신청 금액")}</dt>
          <dd>{won.format(row.amount)}</dd>
          <dt>{t("신청 사유")}</dt>
          <dd>{row.description}</dd>
          {row.approvedAmount !== null && (
            <>
              <dt>{t("승인 금액")}</dt>
              <dd>{won.format(row.approvedAmount)}</dd>
            </>
          )}
          {row.payrollKind && (
            <>
              <dt>{t("급여 반영 방식")}</dt>
              <dd>{t(benefitPayrollLabels[row.payrollKind])}</dd>
            </>
          )}
          {row.payrollMonth && (
            <>
              <dt>{t("급여 반영 월")}</dt>
              <dd>{row.payrollMonth}</dd>
            </>
          )}
          {row.reason && (
            <>
              <dt>{t("반려 사유")}</dt>
              <dd>{row.reason}</dd>
            </>
          )}
          {row.withdrawnAt && (
            <>
              <dt>{t("회수 일시")}</dt>
              <dd>{dateFormat.format(new Date(row.withdrawnAt))}</dd>
            </>
          )}
        </dl>
        {review ? (
          <DecisionForm row={row} today={today} complete={complete} />
        ) : (
          row.status === "PENDING" && (
            <WithdrawButton row={row} complete={complete} />
          )
        )}
      </div>
    </GridPanel>
  );
}

function Paging({
  page,
  count,
  change,
}: {
  page: number;
  count: number;
  change: (page: number) => void;
}) {
  const { t } = useLanguage();
  const current = Math.min(page, count);
  if (count <= 1) return null;
  return (
    <div className="inboxActions benefitPaging" aria-label={t("페이지 이동")}>
      <ActionButton
        disabled={current === 1}
        onClick={() => change(current - 1)}
      >
        {t("이전")}
      </ActionButton>
      <span>
        {current} / {count}
      </span>
      <ActionButton
        disabled={current >= count}
        onClick={() => change(current + 1)}
      >
        {t("다음")}
      </ActionButton>
    </div>
  );
}

function Benefits({ self }: { self: boolean }) {
  const { t, dateFormat } = useLanguage();
  const won = useWon();
  const navigate = usePurchaseNavigation();
  const unauthorized = usePurchaseExpiry();
  const [tab, setTab] = useState<Tab>(self ? "self" : "inbox");
  const [selected, select] = useState("");
  const [historyPage, setHistoryPage] = useState(1);
  const [inboxPage, setInboxPage] = useState(1);
  const [notice, setNotice] = useState("");
  const remote = useRemote<BenefitsWorkspace>(
    "/api/benefits?historyPage=" + historyPage + "&inboxPage=" + inboxPage,
    unauthorized,
  );
  const { data } = remote;
  if (!data) return <FetchState {...remote} />;
  const review = tab === "inbox";
  const items = review ? data.inbox : data.history;
  const chosen = items.find((item) => item.id === selected);
  const policy = data.manageablePolicies.find((item) => item.id === selected);
  const tabs: Tab[] = [
    ...(self ? ["self" as const] : []),
    ...(data.canManage ? ["inbox" as const, "policies" as const] : []),
  ];
  function complete(message: string) {
    select("");
    setNotice(message);
    remote.reload();
  }
  function choose(id: string) {
    if (selected !== id)
      navigate(() => {
        select(id);
        setNotice("");
      });
  }
  return (
    <>
      <div
        className="inboxActions benefitViews"
        aria-label={t("복리후생 업무")}
      >
        {tabs.map((key) => (
          <ActionButton
            key={key}
            aria-pressed={tab === key}
            primary={tab === key}
            onClick={() => {
              if (tab !== key)
                navigate(() => {
                  setTab(key);
                  select("");
                  setNotice("");
                });
            }}
          >
            {t(titles[key])}
          </ActionButton>
        ))}
        <ActionButton
          onClick={() =>
            navigate(() => {
              select("");
              setNotice("");
              remote.reload();
            })
          }
        >
          {t("새로고침")}
        </ActionButton>
      </div>
      {notice && (
        <p role="status" className="inboxNotice">
          {t(notice)}
        </p>
      )}
      {tab === "policies" ? (
        <div className="benefitColumns">
          <GridPanel title="지원 기준">
            <div className="benefitPaging">
              <ActionButton aria-pressed={!selected} onClick={() => choose("")}>
                {t("새 기준")}
              </ActionButton>
            </div>
            {data.manageablePolicies.length ? (
              <ul className="inboxRows benefitRows">
                {data.manageablePolicies.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      aria-pressed={selected === item.id}
                      onClick={() => choose(item.id)}
                    >
                      <strong>
                        {item.name} ({item.code})
                      </strong>
                      <span>
                        {item.orgId
                          ? data.organizations.find(
                              (org) => org.id === item.orgId,
                            )?.name
                          : t("전사")}
                      </span>
                      <span>
                        {won.format(item.limitAmount)} /{" "}
                        {t(benefitCycleLabels[item.cycle])}
                      </span>
                      <span>
                        {item.startsOn} ~ {item.endsOn} /{" "}
                        {t(item.active ? "접수 허용" : "접수 중지")}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="benefitHint">{t("등록된 지원 기준이 없습니다.")}</p>
            )}
          </GridPanel>
          <PolicyForm
            key={policy?.id ?? "new"}
            policy={policy}
            data={data}
            complete={() => complete("지원 기준을 저장했습니다.")}
          />
        </div>
      ) : (
        <div className="benefitColumns">
          <GridPanel title={review ? "처리 대기" : "내 신청 이력"}>
            {items.length ? (
              <ul className="inboxRows benefitRows">
                {items.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      aria-pressed={selected === item.id}
                      onClick={() => choose(item.id)}
                    >
                      <strong>
                        {item.benefitName}
                        {review ? " / " + item.employeeName : ""}
                      </strong>
                      <span>
                        {won.format(item.approvedAmount ?? item.amount)}
                      </span>
                      <span>
                        {review
                          ? item.orgName
                          : t(
                              item.status === "APPROVED" &&
                                item.approvedAmount !== item.amount
                                ? "부분 승인"
                                : statuses[item.status],
                            )}
                      </span>
                      <time dateTime={item.submittedAt}>
                        {dateFormat.format(new Date(item.submittedAt))}
                      </time>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="benefitHint">
                {t(
                  review ? "처리할 신청이 없습니다." : "신청 이력이 없습니다.",
                )}
              </p>
            )}
            <Paging
              page={review ? inboxPage : historyPage}
              count={review ? data.inboxPageCount : data.historyPageCount}
              change={(page) =>
                navigate(() => {
                  (review ? setInboxPage : setHistoryPage)(page);
                  select("");
                })
              }
            />
          </GridPanel>
          {chosen ? (
            <div className="benefitDetail">
              <ActionButton onClick={() => choose("")}>
                {t("상세 닫기")}
              </ActionButton>
              <RequestDetail
                key={chosen.id}
                row={chosen}
                review={review}
                today={data.today}
                complete={() => {
                  if (review) complete("신청을 처리했습니다.");
                  else {
                    setNotice("신청을 회수했습니다.");
                    remote.reload();
                  }
                }}
              />
            </div>
          ) : !review && data.canApply ? (
            <ApplyForm
              data={data}
              complete={() => {
                setHistoryPage(1);
                complete("신청을 접수했습니다.");
              }}
            />
          ) : null}
        </div>
      )}
    </>
  );
}

export default function Page() {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const self = me?.permissions.includes("benefits.self") ?? false;
  const manage = me?.permissions.includes("benefits.manage") ?? false;
  if (!me || authError || (!self && !manage))
    return (
      <main className="workspaceAuth">
        <p role={me || authError ? "alert" : "status"}>
          {t(authError) ||
            t(
              me
                ? "이 업무에 접근할 권한이 없습니다."
                : "권한을 확인하고 있습니다.",
            )}
        </p>
        <a href="/">{t("홈으로")}</a>
      </main>
    );
  return (
    <PurchaseNavigation>
      {(request, lastField, notice, onUncertainExpired) => (
        <WorkspaceShell
          scopeLabel={scopeLabel(me.dataScope)}
          onHome={() => request(() => leaveWorkspace("/"))}
          onNavigate={(href) => request(() => leaveWorkspace(href))}
          onSignOut={() => request(() => signOutWorkspace(onUncertainExpired))}
          menu={groupwareMenu(
            availableShortcuts(me.permissions, me),
            "/benefits",
          )}
        >
          <section
            className="workspaceMain inboxWorkspace"
            onInputCapture={(event) => {
              if (event.target instanceof HTMLElement)
                lastField.current = event.target;
            }}
          >
            <header className="workspaceHeader">
              <h1>{t("복리후생")}</h1>
            </header>
            {notice}
            <Benefits self={self} />
          </section>
        </WorkspaceShell>
      )}
    </PurchaseNavigation>
  );
}
