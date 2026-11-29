"use client";
import { useLanguage } from "../../../../packages/ui/i18n/LanguageProvider";

import {
  usePurchaseNavigation,
  usePurchaseDraft,
  usePurchaseExpiry,
} from "../purchasing/PurchaseNavigation";
import { useRef, useState } from "react";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import type {
  PolicyDirectory,
  PolicyKind,
  PolicyView,
  PolicyStep,
} from "@/packages/contracts/approval-policies";
import { useRemote, postJson } from "../approvals/client";
import {
  PurchaseShell,
  FetchState,
  useMutation,
} from "../purchasing/Workspace";
const names = { education: "교육 신청", purchase: "구매요청" };
function EditPolicy({
  policy,
  data,
  reload,
  onDirty,
}: {
  onDirty: (v: boolean) => void;
  policy: PolicyView;
  data: PolicyDirectory;
  reload: () => void;
}) {
  const { t } = useLanguage();
  const [steps, setSteps] = useState(policy.steps),
    [applicant, setApplicant] = useState(""),
    [preview, setPreview] = useState<{ label: string; name: string }[] | null>(
      null,
    );
  const mutation = useMutation();
  const unauthorized = usePurchaseExpiry();
  const originalLabels = useRef(new WeakMap<PolicyStep, string>());
  usePurchaseDraft({
    dirty: false,
    busy: mutation.busy,
    recovery: steps
      .filter((step) => originalLabels.current.has(step))
      .map((step) => step.label)
      .join("\n"),
  });
  const navigate = usePurchaseNavigation();
  function edit(next: PolicyStep[]) {
    setSteps(next);
    onDirty(JSON.stringify(next) !== JSON.stringify(policy.steps));
    setPreview(null);
    mutation.setError("");
  }
  function replace(i: number, step: PolicyStep) {
    const original = originalLabels.current.get(steps[i]) ?? steps[i].label;
    if (step.label !== original) originalLabels.current.set(step, original);
    edit(steps.map((s, n) => (n === i ? step : s)));
  }
  function move(i: number, to: number) {
    const next = [...steps];
    [next[to], next[i]] = [next[i], next[to]];
    edit(next);
  }
  const body = { kind: policy.kind, revision: policy.revision, steps };
  const desc = (s: PolicyStep) =>
    s.source === "ORG_MANAGER_OF_APPLICANT"
      ? t("신청자 소속 조직의 책임자")
      : (data.employees.find((e) => e.id === s.employeeId)?.name ??
        t("지정 사원 확인 필요"));
  return (
    <>
      <section className="inboxPanel">
        <h2>{t("현재 적용 중")}</h2>
        {policy.revision ? (
          <>
            <p>
              {t("버전")} {policy.revision}
            </p>
            <ol>
              {policy.steps.map((s, i) => (
                <li key={i}>
                  {s.label} / {desc(s)}
                </li>
              ))}
            </ol>
          </>
        ) : (
          <p>{t("설정되지 않았습니다.")}</p>
        )}
      </section>
      <section className="inboxPanel">
        <h2>{t("새 버전 편집")}</h2>
        <fieldset disabled={mutation.busy}>
          {steps.map((s, i) => (
            <div key={i} className="inboxPanel">
              <label>
                {i + 1}
                {t("단계 이름")}
                <input
                  value={s.label}
                  maxLength={60}
                  onChange={(e) => replace(i, { ...s, label: e.target.value })}
                />
              </label>
              <label>
                {i + 1}
                {t("단계 선정 기준")}
                <select
                  value={s.source}
                  onChange={(e) =>
                    replace(
                      i,
                      e.target.value === "NAMED_EMPLOYEE"
                        ? {
                            label: s.label,
                            source: "NAMED_EMPLOYEE",
                            employeeId: "",
                          }
                        : {
                            label: s.label,
                            source: "ORG_MANAGER_OF_APPLICANT",
                            employeeId: null,
                          },
                    )
                  }
                >
                  <option value="ORG_MANAGER_OF_APPLICANT">
                    {t("신청자 소속 조직 책임자")}
                  </option>
                  <option value="NAMED_EMPLOYEE">{t("지정 사원")}</option>
                </select>
              </label>
              {s.source === "NAMED_EMPLOYEE" && (
                <label>
                  {i + 1}
                  {t("단계 지정 사원")}
                  <select
                    value={s.employeeId}
                    onChange={(e) =>
                      replace(i, { ...s, employeeId: e.target.value })
                    }
                  >
                    <option value="">{t("사원 선택")}</option>
                    {data.employees.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.employeeNo} / {e.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="inboxActions">
                <ActionButton disabled={!i} onClick={() => move(i, i - 1)}>
                  {t("위로")}
                </ActionButton>
                <ActionButton
                  disabled={i === steps.length - 1}
                  onClick={() => move(i, i + 1)}
                >
                  {t("아래로")}
                </ActionButton>
                <ActionButton
                  onClick={() => edit(steps.filter((_, n) => i !== n))}
                >
                  {t("단계 삭제")}
                </ActionButton>
              </div>
            </div>
          ))}
          <div>
            <ActionButton
              onClick={() =>
                edit([
                  ...steps,
                  { label: "", source: "NAMED_EMPLOYEE", employeeId: "" },
                ])
              }
            >
              {t("단계 추가")}
            </ActionButton>
          </div>
          <label>
            {t("미리볼 신청 계정")}
            <select
              value={applicant}
              onChange={(e) => {
                setApplicant(e.target.value);
                setPreview(null);
              }}
            >
              <option value="">{t("계정 선택")}</option>
              {data.applicants.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.subject} /{" "}
                  {a.issuer === "local-password" ? t("비밀번호") : a.issuer}
                </option>
              ))}
            </select>
          </label>
          <div>
            <ActionButton
              disabled={!applicant || !steps.length}
              onClick={() =>
                void mutation.run(async () =>
                  setPreview(
                    await postJson(
                      "/api/approval-policies/preview",
                      {
                        ...body,
                        applicantId: applicant,
                      },
                      unauthorized,
                    ),
                  ),
                )
              }
            >
              {t("결재선 미리보기")}
            </ActionButton>
          </div>
          {preview && (
            <>
              <h3>{t("적용할 결재선")}</h3>
              <ol>
                {preview.map((s, i) => (
                  <li key={i}>
                    {s.label} / {s.name}
                  </li>
                ))}
              </ol>
              <p>{t("적용 이후 새로 상신한 문서부터 사용합니다.")}</p>
              <div>
                <ActionButton
                  primary
                  onClick={() =>
                    void mutation.run(async () => {
                      await mutation.send("/api/approval-policies", body);
                      onDirty(false);
                      reload();
                    })
                  }
                >
                  {t("새 버전 적용")}
                </ActionButton>
              </div>
            </>
          )}
        </fieldset>
        {mutation.error && (
          <div role="alert" className="inboxError">
            {t(mutation.error)}{" "}
            <ActionButton
              onClick={() =>
                navigate(() => {
                  onDirty(false);
                  reload();
                })
              }
            >
              {t("최신 버전 다시 조회")}
            </ActionButton>
          </div>
        )}
      </section>
    </>
  );
}
function Policies() {
  const { t } = useLanguage();
  const remote = useRemote<PolicyDirectory>(
    "/api/approval-policies",
    usePurchaseExpiry(),
  );
  const [kind, setKind] = useState<PolicyKind>("education");
  const [dirty, setDirty] = useState(false);
  usePurchaseDraft({ dirty });
  const navigate = usePurchaseNavigation();
  if (!remote.data) return <FetchState {...remote} />;
  const policy = remote.data.policies.find((p) => p.kind === kind)!;
  return (
    <>
      <label>
        {t("업무 유형")}
        <select
          value={kind}
          onChange={(e) => {
            const next = e.target.value as PolicyKind;
            navigate(() => {
              setDirty(false);
              setKind(next);
            });
          }}
        >
          {remote.data.policies.map((p) => (
            <option key={p.kind} value={p.kind}>
              {t(names[p.kind])}
            </option>
          ))}
        </select>
      </label>
      <EditPolicy
        key={kind + policy.revision}
        onDirty={setDirty}
        data={remote.data}
        policy={policy}
        reload={remote.reload}
      />
    </>
  );
}
export default function Page() {
  return (
    <PurchaseShell
      currentHref="/approval-policies"
      title="결재선 관리"
      permission="approval.policy.manage"
    >
      <Policies />
    </PurchaseShell>
  );
}
