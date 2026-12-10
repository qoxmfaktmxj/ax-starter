"use client";
import { useState, type FormEvent } from "react";
import type { AssetView } from "@/packages/contracts/assets";
import type { FinanceAccount } from "@/packages/contracts/finance";
import { ActionButton, GridPanel } from "@/packages/ui/workspace/Workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { useRemote } from "../approvals/client";
import {
  PurchaseShell,
  FetchState,
  useMutation,
} from "../purchasing/Workspace";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import "./assets.css";
import { DisposalForm } from "./DisposalForm";

function Money({ value }: { value: string }) {
  const { language } = useLanguage();
  return (
    <>{BigInt(value).toLocaleString(language === "ko" ? "ko-KR" : "en-US")}</>
  );
}
function AccountChoice({
  label,
  name,
  type,
  accounts,
}: {
  label: string;
  name: string;
  type: FinanceAccount["type"];
  accounts: FinanceAccount[];
}) {
  const { t } = useLanguage();
  return (
    <label>
      {t(label)}
      <select aria-label={t(label)} name={name} required defaultValue="">
        <option value="">{t("선택")}</option>
        {accounts
          .filter((a) => a.type === type)
          .map((a) => (
            <option key={a.id} value={a.id}>
              {a.code} / {a.name}
            </option>
          ))}
      </select>
    </label>
  );
}
function Assets() {
  const { t } = useLanguage();
  const [tab, setTab] = useState<"register" | "class" | "acquire">("register"),
    [page, setPage] = useState(1),
    [selected, setSelected] = useState(""),
    [dirty, setDirty] = useState(false),
    [notice, setNotice] = useState("");
  const read = useRemote<AssetView>(
      "/api/assets?page=" + page,
      usePurchaseExpiry(),
    ),
    mut = useMutation(),
    navigate = usePurchaseNavigation();
  usePurchaseDraft({ dirty, busy: mut.busy, uncertain: dirty && mut.busy });
  function change(next: typeof tab) {
    if (next === tab) return;
    navigate(() => {
      setDirty(false);
      setNotice("");
      mut.setError("");
      setTab(next);
    });
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    await mut.run(async () => {
      await mut.send(
        "/api/assets",
        tab === "class"
          ? { ...fields, type: "class", months: Number(fields.months) }
          : { ...fields, type: "acquire" },
      );
      setDirty(false);
      form.reset();
      setNotice(
        t(
          tab === "class"
            ? "자산분류를 등록했습니다."
            : "취득 전표를 전기했습니다.",
        ),
      );
      setTab("register");
      setPage(1);
      read.reload();
    });
  }
  const data = read.data,
    asset = data?.assets.find((a) => a.id === selected);
  return (
    <div className="assetWorkspace">
      <nav className="inboxActions" aria-label={t("고정자산 업무")}>
        {(
          [
            ["register", "자산대장"],
            ["class", "자산분류"],
            ["acquire", "자산 취득"],
          ] as const
        ).map(([key, label]) => (
          <ActionButton
            key={key}
            aria-pressed={tab === key}
            onClick={() => change(key)}
          >
            {t(label)}
          </ActionButton>
        ))}
      </nav>
      {notice && <p role="status">{notice}</p>}
      {mut.error && <p role="alert">{t(mut.error)}</p>}
      {!data ? (
        <FetchState error={read.error} reload={read.reload} />
      ) : tab === "register" ? (
        <>
          <GridPanel title="자산대장">
            {data.assets.length ? (
              <div className="assetTable">
                <table>
                  <thead>
                    <tr>
                      {[
                        "자산 코드",
                        "자산명",
                        "자산분류",
                        "취득가액",
                        "장부가액",
                        "상각 회차",
                        "상태",
                      ].map((h) => (
                        <th key={h}>{t(h)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.assets.map((a) => (
                      <tr key={a.id}>
                        <td>{a.code}</td>
                        <td>
                          <button
                            className="assetLink"
                            onClick={() => {
                              if (selected !== a.id)
                                navigate(() => setSelected(a.id));
                            }}
                          >
                            {a.name}
                          </button>
                        </td>
                        <td>{a.className}</td>
                        <td>
                          <Money value={a.cost} />
                        </td>
                        <td>
                          <Money value={a.bookValue} />
                        </td>
                        <td>
                          {a.posted} / {a.months}
                        </td>
                        <td>
                          {t(
                            a.disposal
                              ? a.disposal.kind === "SALE"
                                ? "매각 완료"
                                : "폐기 완료"
                              : "보유",
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="workEmpty">{t("등록된 고정자산이 없습니다.")}</p>
            )}
            {(page > 1 || data.hasNext) && (
              <div className="inboxActions">
                <ActionButton
                  disabled={page <= 1}
                  onClick={() => navigate(() => setPage(page - 1))}
                >
                  {t("이전")}
                </ActionButton>
                <span>{page}</span>
                <ActionButton
                  disabled={!data.hasNext}
                  onClick={() => navigate(() => setPage(page + 1))}
                >
                  {t("다음")}
                </ActionButton>
              </div>
            )}
          </GridPanel>
          {asset && (
            <GridPanel title="감가상각 이력">
              <div className="assetDetail">
                <h3>{asset.name}</h3>
                <p>
                  {t("사용 시작일")} {asset.available} / {t("잔존가액")}{" "}
                  <Money value={asset.residual} />
                </p>
                {asset.nextDate && (
                  <ActionButton
                    primary
                    disabled={mut.busy || asset.nextDate > data.today}
                    onClick={() =>
                      navigate(
                        () =>
                          void mut.run(async () => {
                            await mut.send("/api/assets", {
                              type: "depreciate",
                              assetId: asset.id,
                              expectedPeriod: asset.posted + 1,
                            });
                            setNotice(t("상각 결과를 반영했습니다."));
                            read.reload();
                          }),
                      )
                    }
                  >
                    {asset.nextDate} {t("상각 전기")}
                  </ActionButton>
                )}
                <ol>
                  {data.charges
                    .filter((c) => c.assetId === asset.id)
                    .map((c) => (
                      <li key={c.id}>
                        {c.date} / <Money value={c.amount} /> {t("원")}
                      </li>
                    ))}
                </ol>
                <DisposalForm
                  key={asset.id}
                  asset={asset}
                  accounts={data.accounts}
                  today={data.today}
                  done={() => {
                    setNotice(t("처분 전표를 전기했습니다."));
                    read.reload();
                  }}
                />
              </div>
            </GridPanel>
          )}
        </>
      ) : (
        <>
          <GridPanel title={tab === "class" ? "자산분류 등록" : "자산 취득"}>
            <form
              key={tab}
              className="assetForm"
              onChange={() => setDirty(true)}
              onSubmit={submit}
            >
              <label>
                {t("코드")}
                <input
                  name="code"
                  maxLength={tab === "class" ? 24 : 32}
                  required
                />
              </label>
              <label>
                {t("이름")}
                <input name="name" maxLength={100} required />
              </label>
              {tab === "class" ? (
                <>
                  <label>
                    {t("내용연수(개월)")}
                    <input
                      type="number"
                      name="months"
                      min="1"
                      max="600"
                      required
                    />
                  </label>
                  <AccountChoice
                    name="assetAccount"
                    label="자산 계정"
                    type="ASSET"
                    accounts={data.accounts}
                  />
                  <AccountChoice
                    name="expenseAccount"
                    label="상각비 계정"
                    type="EXPENSE"
                    accounts={data.accounts}
                  />
                  <AccountChoice
                    name="accumulatedAccount"
                    label="상각누계액 계정"
                    type="ASSET"
                    accounts={data.accounts}
                  />
                </>
              ) : (
                <>
                  <label>
                    {t("자산분류")}
                    <select
                      aria-label={t("자산분류")}
                      name="classId"
                      required
                      defaultValue=""
                    >
                      <option value="">{t("선택")}</option>
                      {data.classes.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.code} / {c.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t("취득일")}
                    <input
                      type="date"
                      name="acquired"
                      max={data.today}
                      defaultValue={data.today}
                      required
                    />
                  </label>
                  <label>
                    {t("사용 시작일")}
                    <input
                      type="date"
                      name="available"
                      defaultValue={data.today}
                      required
                    />
                  </label>
                  <label>
                    {t("취득가액")}
                    <input
                      inputMode="numeric"
                      name="cost"
                      pattern="[0-9]+"
                      maxLength={16}
                      required
                    />
                  </label>
                  <label>
                    {t("잔존가액")}
                    <input
                      inputMode="numeric"
                      name="residual"
                      pattern="[0-9]+"
                      maxLength={16}
                      defaultValue="0"
                      required
                    />
                  </label>
                  <AccountChoice
                    name="cashAccount"
                    label="지급 계정"
                    type="ASSET"
                    accounts={data.accounts}
                  />
                </>
              )}
              <ActionButton primary type="submit" disabled={mut.busy}>
                {t(tab === "class" ? "분류 등록" : "취득 전기")}
              </ActionButton>
            </form>
          </GridPanel>
          {tab === "class" && (
            <GridPanel title="등록된 분류">
              <ul>
                {data.classes.map((c) => (
                  <li key={c.id}>
                    {c.code} / {c.name} / {c.months} {t("개월")}
                  </li>
                ))}
              </ul>
            </GridPanel>
          )}
        </>
      )}
    </div>
  );
}
export default function Page() {
  return (
    <PurchaseShell
      title="고정자산"
      currentHref="/assets"
      permission="assets.manage"
    >
      <Assets />
    </PurchaseShell>
  );
}
