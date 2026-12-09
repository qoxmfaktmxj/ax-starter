"use client";

import { useState, type FormEvent } from "react";
import type { RequiredTrainingView } from "@/packages/contracts/required-training";
import type { TrainingWorkspace } from "@/packages/contracts/training";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { FetchState, useMutation } from "../purchasing/Workspace";

export function RequiredTraining({ data }: { data: TrainingWorkspace }) {
  const { t } = useLanguage();
  const [ruleId, setRule] = useState("");
  const [page, setPage] = useState(1);
  const [selected, select] = useState("");
  const [notice, setNotice] = useState("");
  const [dirty, setDirty] = useState(false);
  const mutation = useMutation();
  const navigate = usePurchaseNavigation();
  usePurchaseDraft({ dirty, busy: mutation.busy });
  const remote = useRemote<RequiredTrainingView>(
    "/api/training/requirements?page=" +
      page +
      (ruleId ? "&rule=" + ruleId : ""),
    usePurchaseExpiry(),
  );
  const view = remote.data;
  if (!view) return <FetchState {...remote} />;
  const rule = view.rules.find((r) => r.id === view.selectedId);
  function change(fn: () => void) {
    navigate(() => {
      setDirty(false);
      select("");
      setNotice("");
      mutation.setError("");
      fn();
    });
  }
  function save(event: FormEvent<HTMLFormElement>, completion: boolean) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    void mutation.run(async () => {
      if (completion)
        await mutation.send("/api/training/completions", {
          ...fields,
          targetId: selected,
        });
      else {
        const saved = await mutation.send<{ id: string }>(
          "/api/training/requirements",
          fields,
        );
        setRule(saved.id);
        setPage(1);
      }
      setDirty(false);
      select("");
      setNotice(
        completion ? "이수를 기록했습니다." : "필수교육을 배정했습니다.",
      );
      remote.reload();
    });
  }
  return (
    <>
      {notice && (
        <p className="inboxNotice" role="status">
          {t(notice)}
        </p>
      )}
      {mutation.error && (
        <p className="inboxError" role="alert">
          {t(mutation.error)}
        </p>
      )}
      <div className="benefitColumns">
        {data.canManage && !selected && (
          <GridPanel title="조직별 필수교육 배정">
            <form
              className="benefitForm"
              onSubmit={(e) => save(e, false)}
              onChange={() => setDirty(true)}
            >
              <label className="benefitControl">
                {t("교육 과정")}
                <select required name="courseId" defaultValue="">
                  <option value="">{t("교육 과정 선택")}</option>
                  {data.courses
                    .filter((c) => c.active)
                    .map((c) => (
                      <option value={c.id} key={c.id}>
                        {c.code} / {c.name}
                      </option>
                    ))}
                </select>
              </label>
              <label className="benefitControl">
                {t("대상 조직")}
                <select required name="orgId" defaultValue="">
                  <option value="">{t("조직 선택")}</option>
                  {view.organizations.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </label>
              <TextField
                label="이수 기한"
                type="date"
                min={view.today}
                required
                name="dueOn"
              />
              <p className="benefitHint">
                {t("배정 시점에 해당 조직에 재직 중인 사원을 대상으로 합니다.")}
              </p>
              <ActionButton type="submit" primary disabled={mutation.busy}>
                {t("대상자 배정")}
              </ActionButton>
            </form>
          </GridPanel>
        )}
        <GridPanel
          title={data.canManage ? "필수교육 이수 현황" : "내 필수교육"}
        >
          {rule ? (
            <>
              <div className="benefitForm">
                <label className="benefitControl">
                  {t("배정한 교육")}
                  <select
                    value={rule.id}
                    onChange={(e) => {
                      const id = e.target.value;
                      change(() => {
                        setRule(id);
                        setPage(1);
                      });
                    }}
                  >
                    {view.rules.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.courseName} / {r.orgName} / {r.dueOn}
                      </option>
                    ))}
                  </select>
                </label>
                <p>
                  {t("이수")} {view.completed} / {view.total}
                </p>
              </div>
              <ul className="inboxRows">
                {view.targets.map((row) => (
                  <li key={row.id} className="benefitForm">
                    <strong>
                      {row.employeeNo} / {row.employeeName}
                    </strong>
                    <span>
                      {row.completedOn
                        ? t(
                            row.completedOn > rule.dueOn
                              ? "기한 후 이수"
                              : "이수",
                          ) +
                          " " +
                          row.completedOn
                        : t(view.today > rule.dueOn ? "기한 경과" : "미이수")}
                    </span>
                    {row.evidence && (
                      <span>
                        {t("수료 근거")} / {row.evidence}
                      </span>
                    )}
                    {data.canManage && !row.completedOn && (
                      <ActionButton
                        aria-pressed={row.id === selected}
                        onClick={() =>
                          change(() =>
                            select(row.id === selected ? "" : row.id),
                          )
                        }
                      >
                        {t("이수 기록")} / {row.employeeNo}
                      </ActionButton>
                    )}
                    {row.id === selected && data.canManage && (
                      <form
                        className="benefitForm"
                        onSubmit={(e) => save(e, true)}
                        onChange={() => setDirty(true)}
                      >
                        <TextField
                          label="이수일"
                          type="date"
                          name="completedOn"
                          defaultValue={view.today}
                          max={view.today}
                          required
                        />
                        <TextField
                          label="수료 근거"
                          name="evidence"
                          maxLength={120}
                          required
                        />
                        <ActionButton
                          type="submit"
                          primary
                          disabled={mutation.busy}
                        >
                          {t("이수 확인")}
                        </ActionButton>
                      </form>
                    )}
                  </li>
                ))}
              </ul>
              {view.total > 25 && (
                <div className="benefitPaging">
                  <ActionButton
                    disabled={page === 1}
                    onClick={() => change(() => setPage(page - 1))}
                  >
                    {t("이전 페이지")}
                  </ActionButton>
                  <span>
                    {page} / {Math.ceil(view.total / 25)}
                  </span>
                  <ActionButton
                    disabled={page * 25 >= view.total}
                    onClick={() => change(() => setPage(page + 1))}
                  >
                    {t("다음 페이지")}
                  </ActionButton>
                </div>
              )}
            </>
          ) : (
            <p className="benefitHint">{t("배정된 필수교육이 없습니다.")}</p>
          )}
        </GridPanel>
      </div>
    </>
  );
}
