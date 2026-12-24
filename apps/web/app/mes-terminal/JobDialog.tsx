"use client";

import {
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { MesTerminal } from "@/packages/contracts/mes";
import { ConfirmDialog } from "@/packages/ui/ConfirmDialog";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { Notice } from "@/packages/ui/workspace/Notice";
import { TextField } from "@/packages/ui/workspace/Workspace";
import { remaining, shown } from "../MesStatus";
import type { Job } from "./JobList";

export type Ask =
  | { kind: "report" | "stop" | "complete" }
  | { kind: "feed"; material: Job["materials"][number] };
type Reason = MesTerminal["reasons"][number];
type Props = {
  ask: Ask;
  job: Job;
  reasons: Reason[];
  act: (command: object, message: string) => void;
  frame: Pick<
    ComponentProps<typeof ConfirmDialog>,
    "open" | "pending" | "onCancel" | "returnFocusRef"
  >;
  error: string;
};
const quantityPattern = "[0-9]{1,12}(\\.[0-9]{1,6})?";

export function JobDialog(props: Props) {
  const { ask } = props;
  if (ask.kind === "feed") return <Feed {...props} material={ask.material} />;
  if (ask.kind === "report") return <Report {...props} />;
  if (ask.kind === "stop") return <Stop {...props} />;
  return <Complete {...props} />;
}

function Fields({ error, children }: { error: string; children?: ReactNode }) {
  const { t } = useLanguage();
  return (
    <div className="mesDialog">
      {children}
      <Notice tone="error">{t(error)}</Notice>
    </div>
  );
}

/** 장갑을 끼고 고를 수 있게 사유를 모두 펼친다. */
function Choices({
  label,
  empty,
  options,
  value,
  onChange,
}: {
  label: string;
  empty: string;
  options: Reason[];
  value: string;
  onChange: (id: string) => void;
}) {
  const { t } = useLanguage();
  return (
    <fieldset className="mesChoices">
      <legend>{t(label)}</legend>
      {options.length ? (
        options.map((row) => (
          <label key={row.id} data-ui="">
            <input
              data-ui=""
              type="radio"
              name="reason"
              value={row.name}
              required
              checked={row.id === value}
              onChange={() => onChange(row.id)}
            />
            {row.name}
          </label>
        ))
      ) : (
        <p>{t(empty)}</p>
      )}
    </fieldset>
  );
}

function Report({ job, reasons, act, frame, error }: Props) {
  const { t } = useLanguage();
  const [good, setGood] = useState("");
  const [scrap, setScrap] = useState("0");
  const [reasonId, setReasonId] = useState("");
  const wasted = Number(scrap) > 0;
  const unit = job.order.item.unit;
  return (
    <ConfirmDialog
      {...frame}
      title="실적 보고"
      description={
        t("남은 수량") + " " + formatDecimal(remaining(job)) + " " + unit
      }
      confirmLabel="보고"
      onConfirm={() =>
        act(
          {
            action: "report",
            good,
            scrap,
            reasonId: wasted ? reasonId : undefined,
          },
          formatMessage(t("양품 {0}, 불량 {1} 보고를 기록했습니다."), [
            good,
            scrap,
          ]),
        )
      }
    >
      <Fields error={error}>
        <TextField
          label="양품"
          name="good"
          inputMode="decimal"
          autoComplete="off"
          required
          pattern={quantityPattern}
          value={good}
          onChange={(event) => setGood(event.target.value)}
        />
        <TextField
          label="불량"
          name="scrap"
          inputMode="decimal"
          autoComplete="off"
          required
          pattern={quantityPattern}
          value={scrap}
          onFocus={(event) => event.target.select()}
          onChange={(event) => setScrap(event.target.value)}
        />
        {wasted && (
          <Choices
            label="불량 사유"
            empty="등록된 불량 사유가 없습니다. 생산 담당에게 등록을 요청하세요."
            options={reasons.filter((row) => row.kind === "DEFECT")}
            value={reasonId}
            onChange={setReasonId}
          />
        )}
      </Fields>
    </ConfirmDialog>
  );
}

function Stop({ reasons, act, frame, error }: Props) {
  const { t } = useLanguage();
  const [reasonId, setReasonId] = useState("");
  const [minutes, setMinutes] = useState("0");
  const [note, setNote] = useState("");
  return (
    <ConfirmDialog
      {...frame}
      title="작업 정지"
      description="고장으로 분류한 사유는 설비보전에도 접수합니다."
      confirmLabel="정지"
      onConfirm={() =>
        act(
          { action: "stop", reasonId, note, minutesAgo: Number(minutes) },
          t("작업을 정지했습니다."),
        )
      }
    >
      <Fields error={error}>
        <Choices
          label="정지 사유"
          empty="등록된 정지 사유가 없습니다. 생산 담당에게 등록을 요청하세요."
          options={reasons.filter((row) => row.kind === "STOP")}
          value={reasonId}
          onChange={setReasonId}
        />
        <TextField
          label="몇 분 전에 멈췄습니까"
          name="minutesAgo"
          hint="지금 멈췄으면 0"
          inputMode="numeric"
          autoComplete="off"
          required
          pattern="[0-9]{1,5}"
          value={minutes}
          onFocus={(event) => event.target.select()}
          onChange={(event) => setMinutes(event.target.value)}
        />
        <TextField
          label="메모"
          name="note"
          maxLength={500}
          autoComplete="off"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </Fields>
    </ConfirmDialog>
  );
}

function Feed({
  job,
  act,
  frame,
  error,
  material,
}: Props & { material: Job["materials"][number] }) {
  const { t } = useLanguage();
  const need = shown(
    Number(material.quantity) * Number(job.input ?? job.order.quantity),
  );
  const [lotCode, setLotCode] = useState("");
  const lacking = Number(need) - Number(material.fed);
  const [quantity, setQuantity] = useState(lacking > 0 ? shown(lacking) : "");
  // 스캐너의 Enter가 폼을 제출하지 않고 수량 확인으로 넘어가게 한다.
  function toQuantity(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    const next = event.currentTarget.form?.elements.namedItem("quantity");
    if (next instanceof HTMLInputElement) {
      next.focus();
      next.select();
    }
  }
  return (
    <ConfirmDialog
      {...frame}
      title={material.name + " " + t("로트 투입")}
      description={formatMessage(t("필요 {0} {2}, 지금까지 투입 {1} {2}"), [
        formatDecimal(need),
        formatDecimal(material.fed),
        material.unit,
      ])}
      confirmLabel="투입"
      onConfirm={() =>
        act(
          { action: "feed", itemId: material.itemId, lotCode, quantity },
          formatMessage(t("{0} 로트 {1} {2} 투입을 기록했습니다."), [
            lotCode,
            quantity,
            material.unit,
          ]),
        )
      }
    >
      <Fields error={error}>
        <TextField
          label="자재 로트 번호"
          name="lotCode"
          hint="바코드를 읽거나 입력하세요."
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          required
          maxLength={60}
          value={lotCode}
          onKeyDown={toQuantity}
          onChange={(event) => setLotCode(event.target.value)}
        />
        <TextField
          label="투입 수량"
          name="quantity"
          inputMode="decimal"
          autoComplete="off"
          required
          pattern={quantityPattern}
          value={quantity}
          onChange={(event) => setQuantity(event.target.value)}
        />
      </Fields>
    </ConfirmDialog>
  );
}

function Complete({ job, act, frame, error }: Props) {
  const { t } = useLanguage();
  const left = remaining(job) ?? "0";
  const unit = job.order.item.unit;
  const description =
    Number(job.good) === 0
      ? t("양품이 없습니다. 완료하면 이 작업지시는 더 진행하지 않습니다.")
      : left !== "0"
        ? formatMessage(
            t("남은 수량({0} {1})은 만들지 않고 이 공정을 끝냅니다."),
            [formatDecimal(left), unit],
          )
        : job.ordinal < job.count
          ? formatMessage(t("양품 {0} {1} 전부를 다음 공정에 넘깁니다."), [
              formatDecimal(job.good),
              unit,
            ])
          : formatMessage(
              t(
                "마지막 공정입니다. 양품 {0} {1} 전부가 입고 대기로 넘어갑니다.",
              ),
              [formatDecimal(job.good), unit],
            );
  return (
    <ConfirmDialog
      {...frame}
      title="공정 완료"
      description={description}
      confirmLabel="완료"
      onConfirm={() => act({ action: "complete" }, t("공정을 완료했습니다."))}
    >
      <Fields error={error} />
    </ConfirmDialog>
  );
}
