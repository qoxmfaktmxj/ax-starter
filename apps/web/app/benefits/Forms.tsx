"use client";

import { useState, type FormEvent } from "react";
import {
  benefitCycleLabels,
  benefitPayrollLabels,
} from "@/packages/contracts/benefits";
import type {
  BenefitPolicy,
  BenefitRequest,
  BenefitsWorkspace,
} from "@/packages/contracts/benefits";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { usePurchaseDraft } from "../purchasing/PurchaseNavigation";
import { useMutation } from "../purchasing/Workspace";

export function useWon() {
  const { language } = useLanguage();
  return new Intl.NumberFormat(language === "ko" ? "ko-KR" : "en-US", {
    style: "currency",
    currency: "KRW",
    maximumFractionDigits: 0,
  });
}

export function WithdrawButton({
  row,
  complete,
}: {
  row: BenefitRequest;
  complete: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  usePurchaseDraft({ dirty: false, busy: mutation.busy });
  return (
    <div className="inboxActions">
      <ActionButton
        pending={mutation.busy}
        pendingLabel={t("회수 중")}
        onClick={() => {
          void mutation.run(async () => {
            await mutation.send("/api/benefits/" + row.id + "/withdraw", {
              rowVersion: row.rowVersion,
            });
            complete();
          });
        }}
      >
        {t("신청 회수")}
      </ActionButton>
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
    </div>
  );
}

export function ApplyForm({
  data,
  complete,
}: {
  data: BenefitsWorkspace;
  complete: () => void;
}) {
  const { t } = useLanguage();
  const won = useWon();
  const mutation = useMutation();
  const [id, setId] = useState("");
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const policy = data.policies.find((item) => item.id === id);
  usePurchaseDraft({
    dirty: Boolean(id || amount || description),
    busy: mutation.busy,
    recovery: description,
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!policy) return;
    void mutation.run(async () => {
      await mutation.send("/api/benefits", {
        policyId: policy.id,
        policyVersion: policy.rowVersion,
        amount: Number(amount),
        description,
      });
      complete();
    });
  }
  return (
    <GridPanel title="복리후생 신청">
      {data.policies.length ? (
        <form className="benefitForm" onSubmit={submit}>
          <label className="benefitControl">
            {t("지원항목")}
            <select
              required
              value={id}
              onChange={(event) => setId(event.target.value)}
            >
              <option value="">{t("지원항목 선택")}</option>
              {data.policies.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({item.code})
                </option>
              ))}
            </select>
          </label>
          {policy && (
            <p className="benefitHint">
              {t("지원 한도")} {won.format(policy.limitAmount)} /{" "}
              {t("신청 기간")} {policy.startsOn} ~ {policy.endsOn}
            </p>
          )}
          {policy && policy.cycle !== "ONCE" && (
            <dl aria-label={t("이번 기간 한도 현황")} className="benefitBudget">
              <div>
                <dt>{t(benefitCycleLabels[policy.cycle])}</dt>
                <dd>
                  {data.today.slice(0, policy.cycle === "MONTHLY" ? 7 : 4)}
                </dd>
              </div>
              <div>
                <dt>{t("심사 중 금액")}</dt>
                <dd>{won.format(policy.pendingAmount)}</dd>
              </div>
              <div>
                <dt>{t("승인 누계")}</dt>
                <dd>{won.format(policy.approvedTotal)}</dd>
              </div>
              <div>
                <dt>{t("신청 가능 잔액")}</dt>
                <dd>{won.format(policy.availableAmount)}</dd>
              </div>
            </dl>
          )}
          <TextField
            required
            label="신청 금액"
            type="number"
            min={1}
            step={1}
            max={policy?.availableAmount}
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
          <label className="benefitControl">
            {t("신청 사유")}
            <textarea
              required
              maxLength={500}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          {mutation.error && (
            <p role="alert" className="inboxError">
              {t(mutation.error)}
            </p>
          )}
          <ActionButton
            type="submit"
            primary
            pending={mutation.busy}
            pendingLabel={t("신청 중")}
            disabled={!policy || policy.availableAmount === 0}
          >
            {t("신청")}
          </ActionButton>
        </form>
      ) : (
        <p className="benefitHint">
          {t("신청할 수 있는 지원항목이 없습니다.")}
        </p>
      )}
    </GridPanel>
  );
}

export function PolicyForm({
  policy,
  data,
  complete,
}: {
  policy?: BenefitPolicy;
  data: BenefitsWorkspace;
  complete: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [dirty, setDirty] = useState(false);
  usePurchaseDraft({ dirty, busy: mutation.busy });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void mutation.run(async () => {
      await mutation.send("/api/benefits/policies", {
        id: policy?.id ?? null,
        rowVersion: policy?.rowVersion ?? null,
        orgId: policy ? policy.orgId : fields.get("orgId") || null,
        code: policy?.code ?? fields.get("code"),
        name: fields.get("name"),
        limitAmount: Number(fields.get("limitAmount")),
        cycle: policy?.cycle ?? fields.get("cycle"),
        startsOn: fields.get("startsOn"),
        endsOn: fields.get("endsOn"),
        active: fields.get("active") === "on",
        payrollKind: fields.get("payrollKind") || null,
      });
      complete();
    });
  }
  return (
    <GridPanel title={policy ? "지원 기준 수정" : "지원 기준 등록"}>
      <form
        className="benefitForm"
        onSubmit={submit}
        onChange={() => setDirty(true)}
      >
        <label className="benefitControl">
          {t("대상 조직")}
          <select
            name="orgId"
            disabled={Boolean(policy)}
            defaultValue={
              policy?.orgId ??
              (data.canManageGlobal ? "" : data.organizations[0]?.id)
            }
          >
            {data.canManageGlobal && <option value="">{t("전사")}</option>}
            {data.organizations.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))}
          </select>
        </label>
        <TextField
          required
          label="지원 코드"
          name="code"
          pattern="[A-Z0-9_\-]{1,24}"
          maxLength={24}
          defaultValue={policy?.code}
          readOnly={Boolean(policy)}
          hint="영문 대문자, 숫자, 밑줄, 하이픈을 사용할 수 있습니다."
        />
        <TextField
          required
          label="지원항목 이름"
          name="name"
          maxLength={120}
          defaultValue={policy?.name}
        />
        <TextField
          required
          label="지원 한도"
          name="limitAmount"
          type="number"
          min={1}
          max={1000000000}
          step={1}
          defaultValue={policy?.limitAmount}
        />
        <label className="benefitControl">
          {t("한도 주기")}
          <select
            name="cycle"
            defaultValue={policy?.cycle ?? "ONCE"}
            disabled={Boolean(policy)}
          >
            {Object.entries(benefitCycleLabels).map(([key, label]) => (
              <option key={key} value={key}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
        <TextField
          required
          label="시작일"
          name="startsOn"
          type="date"
          defaultValue={policy?.startsOn ?? data.today}
        />
        <TextField
          required
          label="종료일"
          name="endsOn"
          type="date"
          defaultValue={policy?.endsOn}
        />
        <label className="benefitCheck">
          <input
            name="active"
            type="checkbox"
            defaultChecked={policy?.active ?? true}
          />
          {t("신청 접수")}
        </label>
        <label className="benefitControl">
          {t("급여 반영 방식")}
          <select name="payrollKind" defaultValue={policy?.payrollKind ?? ""}>
            <option value="">{t("급여 미반영")}</option>
            {Object.entries(benefitPayrollLabels).map(([kind, label]) => (
              <option key={kind} value={kind}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <ActionButton
          type="submit"
          primary
          pending={mutation.busy}
          pendingLabel={t("저장 중")}
        >
          {t("저장")}
        </ActionButton>
      </form>
    </GridPanel>
  );
}

export function DecisionForm({
  row,
  today,
  complete,
}: {
  row: BenefitRequest;
  today: string;
  complete: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [decision, setDecision] = useState<"APPROVED" | "REJECTED">("APPROVED");
  const [dirty, setDirty] = useState(false);
  const [reason, setReason] = useState("");
  usePurchaseDraft({ dirty, busy: mutation.busy, recovery: reason });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void mutation.run(async () => {
      await mutation.send(
        "/api/benefits/" + row.id + "/decision",
        decision === "APPROVED"
          ? {
              rowVersion: row.rowVersion,
              decision,
              approvedAmount: Number(fields.get("approvedAmount")),
              payrollMonth: fields.get("payrollMonth") || null,
            }
          : { rowVersion: row.rowVersion, decision, reason },
      );
      complete();
    });
  }
  return (
    <form
      className="benefitForm benefitDecision"
      onSubmit={submit}
      onChange={() => setDirty(true)}
    >
      <label className="benefitControl">
        {t("처리 결과")}
        <select
          value={decision}
          onChange={(event) =>
            setDecision(
              event.target.value === "REJECTED" ? "REJECTED" : "APPROVED",
            )
          }
        >
          <option value="APPROVED">{t("승인")}</option>
          <option value="REJECTED">{t("반려")}</option>
        </select>
      </label>
      {decision === "APPROVED" ? (
        <TextField
          required
          label="승인 금액"
          name="approvedAmount"
          type="number"
          min={1}
          max={row.amount}
          step={1}
          defaultValue={row.amount}
        />
      ) : (
        <label className="benefitControl">
          {t("반려 사유")}
          <textarea
            required
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      )}
      {decision === "APPROVED" && row.payrollKind && (
        <TextField
          required
          label="급여 반영 월"
          name="payrollMonth"
          type="month"
          defaultValue={today.slice(0, 7)}
        />
      )}
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      <ActionButton
        type="submit"
        primary
        pending={mutation.busy}
        pendingLabel={t("처리 중")}
      >
        {t(decision === "APPROVED" ? "승인" : "반려")}
      </ActionButton>
    </form>
  );
}
