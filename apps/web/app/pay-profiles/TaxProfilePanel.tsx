"use client";

import { useState, type FormEvent } from "react";
import type {
  PayrollTaxProfile,
  PayrollTaxProfileOverview,
  WithholdingRate,
} from "@/packages/contracts/payroll-tax-profiles";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { column, Table } from "@/packages/grid/Table";
import { useDraftGuard, useSessionExpiry } from "../NavigationGuard";
import { FetchState, useMutation } from "../PageShell";

const endpoint = "/api/payroll/tax-profiles";
const rates = ["80", "100", "120"];
const digits = /^(?:0|[1-9]\d{0,3})$/;

function ScheduleTaxProfile({
  employeeId,
  saved,
}: {
  employeeId: string;
  saved: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [effectiveFrom, setEffectiveFrom] = useState("");
  const [family, setFamily] = useState("1");
  const [children, setChildren] = useState("0");
  const [rate, setRate] = useState("100");
  const [mealExempt, setMealExempt] = useState(false);
  const [reason, setReason] = useState("");
  const dirty =
    Boolean(effectiveFrom || reason) ||
    family !== "1" ||
    children !== "0" ||
    rate !== "100" ||
    mealExempt;
  useDraftGuard({ dirty, busy: mutation.busy, recovery: reason });
  const childrenInvalid =
    !digits.test(children) ||
    !digits.test(family) ||
    Number(children) >= Number(family);
  function schedule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (childrenInvalid || Number(family) < 1) return;
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        action: "schedule",
        employeeId,
        effectiveFrom,
        familyCount: Number(family),
        eligibleChildren: Number(children),
        rate: Number(rate) as WithholdingRate,
        mealExempt,
        reason,
      });
      setEffectiveFrom("");
      setFamily("1");
      setChildren("0");
      setRate("100");
      setMealExempt(false);
      setReason("");
      saved();
    });
  }
  return (
    <section className="inboxPanel" aria-label={t("과세 프로필 등록")}>
      <h2>{t("과세 프로필 등록")}</h2>
      <form className="payProfileForm" onSubmit={schedule}>
        <fieldset disabled={mutation.busy}>
          <div className="payProfileFields">
            <TextField
              label="과세 프로필 효력일"
              type="date"
              value={effectiveFrom}
              required
              onChange={(event) => setEffectiveFrom(event.target.value)}
            />
            <TextField
              label="공제대상가족 수"
              hint="본인을 포함한 공제대상가족 수를 입력하세요."
              inputMode="numeric"
              pattern="[1-9][0-9]{0,3}"
              maxLength={4}
              value={family}
              required
              onChange={(event) => setFamily(event.target.value)}
            />
            <TextField
              label="적격 자녀 수"
              hint="공제대상가족 중 8세 이상 20세 이하의 자녀를 입력하세요."
              inputMode="numeric"
              pattern="[0-9]{1,4}"
              maxLength={4}
              value={children}
              required
              error={
                children && family && childrenInvalid
                  ? "적격 자녀 수는 본인을 포함한 공제대상가족 수보다 작아야 합니다."
                  : undefined
              }
              onChange={(event) => setChildren(event.target.value)}
            />
            <SelectField
              label="원천징수 비율"
              value={rate}
              options={rates.map((value) => ({
                id: value,
                label: value + "%",
              }))}
              onChange={setRate}
            />
            <TextField
              label="변경 사유"
              maxLength={300}
              value={reason}
              required
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
          <label className="payProfileCheck">
            <input
              type="checkbox"
              checked={mealExempt}
              onChange={(event) => setMealExempt(event.target.checked)}
            />
            {t("식대 비과세 적용(식사를 제공받지 않는 근로자, 월 20만원 한도)")}
          </label>
        </fieldset>
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton type="submit" primary pending={mutation.busy}>
            {t("과세 프로필 저장")}
          </ActionButton>
        </div>
      </form>
    </section>
  );
}

function CancelTaxProfile({
  rows,
  cancelled,
}: {
  rows: PayrollTaxProfile[];
  cancelled: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [profileId, setProfileId] = useState("");
  const [reason, setReason] = useState("");
  useDraftGuard({
    dirty: Boolean(reason) || Boolean(profileId),
    busy: mutation.busy,
    recovery: reason,
  });
  function cancel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const row = rows.find((item) => item.id === profileId);
    if (!row) return;
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        action: "cancel",
        profileId: row.id,
        rowVersion: row.rowVersion,
        reason,
      });
      setProfileId("");
      setReason("");
      cancelled();
    });
  }
  return (
    <section className="inboxPanel" aria-label={t("과세 프로필 취소")}>
      <h2>{t("과세 프로필 취소")}</h2>
      <form className="payProfileForm" onSubmit={cancel}>
        <fieldset disabled={mutation.busy} className="payProfileFields">
          <SelectField
            label="취소할 과세 프로필"
            value={profileId}
            onChange={setProfileId}
            options={rows.map((row) => ({
              id: row.id,
              label:
                row.effectiveFrom +
                " / " +
                row.familyCount +
                " / " +
                row.eligibleChildren +
                " / " +
                row.rate +
                "%",
            }))}
          />
          <TextField
            label="과세 프로필 취소 사유"
            maxLength={300}
            value={reason}
            required
            onChange={(event) => setReason(event.target.value)}
          />
        </fieldset>
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton type="submit" pending={mutation.busy}>
            {t("과세 프로필 취소")}
          </ActionButton>
        </div>
      </form>
    </section>
  );
}

export function TaxProfilePanel({
  employeeId,
  asOf,
  canWrite,
}: {
  employeeId: string;
  asOf: string;
  canWrite: boolean;
}) {
  const { t, dateFormat } = useLanguage();
  const unauthorized = useSessionExpiry();
  const [notice, setNotice] = useState("");
  const query = new URLSearchParams({ employeeId });
  if (asOf) query.set("asOf", asOf);
  const request = useRemote<PayrollTaxProfileOverview>(
    endpoint + "?" + query,
    unauthorized,
  );
  const data = request.data;
  if (!data) return <FetchState {...request} />;
  const active = data.active;
  const writable = canWrite && data.canWrite;
  const cancellable = writable
    ? data.history.filter((row) => row.canCancel)
    : [];
  function saved(message: string) {
    setNotice(message);
    request.reload();
  }
  return (
    <>
      <section className="inboxPanel" aria-label={t("기준일 적용 과세 프로필")}>
        <h2>{t("기준일 적용 과세 프로필")}</h2>
        {notice && <p role="status">{t(notice)}</p>}
        {active ? (
          <dl className="payProfileFields">
            <div>
              <dt>{t("공제대상가족 수")}</dt>
              <dd>{active.familyCount}</dd>
            </div>
            <div>
              <dt>{t("적격 자녀 수")}</dt>
              <dd>{active.eligibleChildren}</dd>
            </div>
            <div>
              <dt>{t("원천징수 비율")}</dt>
              <dd>{active.rate}%</dd>
            </div>
            <div>
              <dt>{t("식대 비과세")}</dt>
              <dd>{t(active.mealExempt ? "적용" : "미적용")}</dd>
            </div>
            <div>
              <dt>{t("과세 프로필 효력일")}</dt>
              <dd>{active.effectiveFrom}</dd>
            </div>
            <div>
              <dt>{t("변경 사유")}</dt>
              <dd>{active.reason}</dd>
            </div>
          </dl>
        ) : (
          <p role="status">
            {t(
              "기준일에 적용되는 과세 프로필이 없습니다. 급여 계산 시 간이세액을 직접 조회하세요.",
            )}
          </p>
        )}
      </section>
      <Table
        title="과세 프로필 이력"
        columns={[
          { ...column("date", "과세 프로필 효력일"), kind: "date" },
          column("familyCount", "공제대상가족 수"),
          column("eligibleChildren", "적격 자녀 수"),
          column("rateLabel", "원천징수 비율"),
          column("meal", "식대 비과세"),
          column("displayStatus", "상태"),
          column("reason", "변경 사유"),
          column("created", "등록 시각"),
          column("cancellationReason", "과세 프로필 취소 사유"),
        ]}
        rows={data.history.map((row) => ({
          ...row,
          date: row.effectiveFrom,
          rateLabel: row.rate + "%",
          meal: t(row.mealExempt ? "적용" : "미적용"),
          displayStatus: t(
            row.status === "CANCELLED"
              ? "취소"
              : row.effectiveFrom > data.today
                ? "예약"
                : "효력 발생",
          ),
          created: dateFormat.format(new Date(row.createdAt)),
          cancellationReason: row.cancellationReason ?? "-",
        }))}
      />
      {writable && (
        <ScheduleTaxProfile
          key={"tax/" + employeeId}
          employeeId={employeeId}
          saved={() => saved("과세 프로필을 저장했습니다.")}
        />
      )}
      {cancellable.length > 0 && (
        <CancelTaxProfile
          key={"tax-cancel/" + employeeId}
          rows={cancellable}
          cancelled={() => saved("과세 프로필을 취소했습니다.")}
        />
      )}
    </>
  );
}
