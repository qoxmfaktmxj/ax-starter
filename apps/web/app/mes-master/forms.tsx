"use client";

import { useState } from "react";
import type { MesMasters } from "@/packages/contracts/mes";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { CheckboxField } from "@/packages/ui/workspace/CheckboxField";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { TextField } from "@/packages/ui/workspace/Workspace";
import { lossNames } from "../MesStatus";
import { lotExample, reasonKinds, weekdays } from "./columns";
import {
  MasterForm,
  quantityPattern,
  text,
  type FormProps,
} from "./MasterForm";

type Editable = {
  id: string;
  code: string;
  name: string;
  active: boolean;
  rowVersion: number;
};

function useTitle(label: string, row?: { code: string }) {
  const { t } = useLanguage();
  return row ? row.code + " " + t("수정") : t(label);
}
/** 코드, 명칭, 사용 여부. 고칠 때는 읽은 버전을 함께 보낸다. */
const head = (form: FormData, row?: Editable) => ({
  edit: row && { id: row.id, rowVersion: row.rowVersion },
  code: text(form, "code"),
  name: text(form, "name"),
  active: form.has("active"),
});
function Named({ row }: { row?: Editable }) {
  return (
    <>
      <TextField
        label="코드"
        name="code"
        required
        maxLength={40}
        defaultValue={row?.code}
      />
      <TextField
        label="명칭"
        name="name"
        required
        maxLength={120}
        defaultValue={row?.name}
      />
    </>
  );
}
const Active = ({ row }: { row?: Editable }) => (
  <CheckboxField
    label="사용"
    name="active"
    defaultChecked={row?.active ?? true}
  />
);

export function ProcessForm({
  row,
  ...props
}: FormProps & { row?: MesMasters["processes"][number] }) {
  const { t } = useLanguage();
  return (
    <MasterForm
      {...props}
      title={useTitle("공정 등록", row)}
      command={(form) => ({
        action: "process",
        ...head(form, row),
        setupMinutes: Number(text(form, "setupMinutes")),
        cycleSeconds: text(form, "cycleSeconds"),
        instruction: text(form, "instruction"),
      })}
    >
      <div className="manufacturingFields">
        <Named row={row} />
        <TextField
          label="준비 시간(분)"
          name="setupMinutes"
          type="number"
          min={0}
          max={1440}
          required
          defaultValue={row?.setupMinutes ?? 0}
        />
        <TextField
          label="개당 표준 시간(초)"
          name="cycleSeconds"
          inputMode="decimal"
          required
          pattern={quantityPattern}
          defaultValue={row?.cycleSeconds}
        />
      </div>
      <label className="benefitControl">
        {t("작업 지시문")}
        <textarea
          name="instruction"
          maxLength={1000}
          defaultValue={row?.instruction}
        />
      </label>
      <Active row={row} />
    </MasterForm>
  );
}

export function ShiftForm({
  row,
  ...props
}: FormProps & { row?: MesMasters["shifts"][number] }) {
  const { t } = useLanguage();
  return (
    <MasterForm
      {...props}
      title={useTitle("근무조 등록", row)}
      command={(form) => {
        const days = form.getAll("weekday").map(Number);
        if (!days.length) throw new Error("근무 요일을 하나 이상 고르세요.");
        return {
          action: "shift",
          ...head(form, row),
          startsAt: text(form, "startsAt"),
          endsAt: text(form, "endsAt"),
          breakStartsAt: text(form, "breakStartsAt") || undefined,
          breakEndsAt: text(form, "breakEndsAt") || undefined,
          weekdays: days,
        };
      }}
    >
      <div className="manufacturingFields">
        <Named row={row} />
        <TextField
          label="시작 시각"
          name="startsAt"
          type="time"
          required
          defaultValue={row?.startsAt}
        />
        <TextField
          label="종료 시각"
          name="endsAt"
          type="time"
          required
          defaultValue={row?.endsAt}
        />
        <TextField
          label="휴식 시작"
          name="breakStartsAt"
          type="time"
          defaultValue={row?.breakStartsAt ?? undefined}
        />
        <TextField
          label="휴식 종료"
          name="breakEndsAt"
          type="time"
          defaultValue={row?.breakEndsAt ?? undefined}
        />
      </div>
      <p>
        {t(
          "종료가 시작보다 빠르거나 같으면 다음 날 끝나는 근무로 계산합니다. 휴식이 없으면 비웁니다.",
        )}
      </p>
      <fieldset>
        <legend>{t("근무 요일")}</legend>
        <div className="inboxActions">
          {weekdays.map((label, index) => (
            <CheckboxField
              key={label}
              label={label}
              name="weekday"
              value={index + 1}
              defaultChecked={
                row ? row.weekdays.includes(index + 1) : index < 5
              }
            />
          ))}
        </div>
      </fieldset>
      <Active row={row} />
    </MasterForm>
  );
}

export function ReasonForm({
  row,
  ...props
}: FormProps & { row?: MesMasters["reasons"][number] }) {
  const { t } = useLanguage();
  const [kind, setKind] = useState<string>(row?.kind ?? "STOP");
  const options = (names: Record<string, string>) =>
    Object.entries(names).map(([id, label]) => ({ id, label: t(label) }));
  return (
    <MasterForm
      {...props}
      title={useTitle("사유 등록", row)}
      command={(form) => ({
        action: "reason",
        ...head(form, row),
        kind,
        loss: text(form, "loss") || undefined,
      })}
    >
      <div className="manufacturingFields">
        <SelectField
          label="구분"
          options={options(reasonKinds)}
          value={kind}
          onChange={setKind}
          disabled={Boolean(row)}
        />
        <Named row={row} />
        {kind === "STOP" && (
          <LossField options={options(lossNames)} initial={row?.loss ?? ""} />
        )}
      </div>
      {kind === "STOP" && (
        <p>
          {t(
            "계획 정지는 계획 시간에서 빼고, 고장은 설비보전에도 접수합니다. 준비/교체와 대기 손실은 가동률을 낮춥니다.",
          )}
        </p>
      )}
      <Active row={row} />
    </MasterForm>
  );
}
function LossField({
  options,
  initial,
}: {
  options: { id: string; label: string }[];
  initial: string;
}) {
  const [loss, setLoss] = useState(initial);
  return (
    <SelectField
      label="손실 구분"
      name="loss"
      options={options}
      value={loss}
      onChange={setLoss}
    />
  );
}

export function EquipmentForm({
  row,
  workCenters,
  ...props
}: FormProps & {
  row: MesMasters["equipment"][number];
  workCenters: MesMasters["workCenters"];
}) {
  const [center, setCenter] = useState(row.workCenterId ?? "");
  return (
    <MasterForm
      {...props}
      title={row.code + " / " + row.name}
      command={() => ({
        action: "equipment",
        equipmentId: row.id,
        workCenterId: center || undefined,
      })}
    >
      <div className="manufacturingFields">
        <SelectField
          label="작업장"
          name="workCenterId"
          optional="작업장 없음"
          options={workCenters.map((item) => ({
            id: item.id,
            label: item.code + " / " + item.name,
          }))}
          value={center}
          onChange={setCenter}
        />
      </div>
    </MasterForm>
  );
}

export function LotRuleForm({
  row,
  ...props
}: FormProps & { row: MesMasters["items"][number] }) {
  const { t } = useLanguage();
  const [prefix, setPrefix] = useState(row.lotRule?.prefix ?? "");
  const [period, setPeriod] = useState<string>(row.lotRule?.period ?? "DAY");
  const [digits, setDigits] = useState(String(row.lotRule?.digits ?? 3));
  const rule = {
    prefix: prefix.trim(),
    period: period as "DAY" | "MONTH" | "YEAR",
    digits: Number(digits),
  };
  return (
    <MasterForm
      {...props}
      title={row.code + " / " + row.name}
      command={(form) => ({
        action: "lotRule",
        itemId: row.id,
        rowVersion: row.lotRule?.rowVersion,
        ...rule,
        shelfLifeDays: Number(text(form, "shelfLifeDays")) || undefined,
      })}
    >
      <div className="manufacturingFields">
        <TextField
          label="접두어"
          name="prefix"
          required
          maxLength={20}
          value={prefix}
          onChange={(event) => setPrefix(event.target.value)}
        />
        <SelectField
          label="번호를 새로 시작하는 기간"
          name="period"
          options={[
            { id: "DAY", label: t("매일") },
            { id: "MONTH", label: t("매월") },
            { id: "YEAR", label: t("매년") },
          ]}
          value={period}
          onChange={setPeriod}
        />
        <TextField
          label="순번 자릿수"
          name="digits"
          type="number"
          min={2}
          max={6}
          required
          value={digits}
          onChange={(event) => setDigits(event.target.value)}
        />
        <TextField
          label="유효일수"
          name="shelfLifeDays"
          type="number"
          min={1}
          max={36500}
          defaultValue={row.lotRule?.shelfLifeDays ?? undefined}
          hint="비우면 유효기한을 두지 않습니다."
        />
      </div>
      <p>{t("번호 예") + ": " + (rule.prefix ? lotExample(rule) : "-")}</p>
    </MasterForm>
  );
}
