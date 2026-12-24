"use client";

import type {
  MesLoss,
  MesOperation,
  MesOrderState,
} from "@/packages/contracts/mes";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";

export const orderStates = {
  WAITING: "시작 전",
  RUNNING: "진행 중",
  READY: "입고 대기",
  CLOSED: "마감",
} satisfies Record<MesOrderState, string>;

export const lossNames = {
  PLANNED: "계획 정지",
  BREAKDOWN: "고장",
  SETUP: "준비/교체",
  WAIT: "대기 손실",
} satisfies Record<MesLoss, string>;

// 작업과 설비의 상태. 모양이 다른 기호와 글자를 함께 보여 색 없이도 구분한다.
const workStates = {
  WAITING: ["시작 가능", "M8 4v8M4 8h8"],
  BLOCKED: ["앞 공정 대기", "M3 8h10"],
  RUNNING: ["가동 중", "M5 3.5v9l7-4.5z"],
  STOPPED: ["정지", "M6 4v8m4-8v8"],
  DONE: ["완료", "m3 8 3 3 7-7"],
  IDLE: ["작업 없음", "M3 8h10"],
} as const;

export const workState = ({ state, ready }: MesOperation) =>
  state === "WAITING" && !ready ? "BLOCKED" : state;

export function WorkState({ state }: { state: keyof typeof workStates }) {
  const { t } = useLanguage();
  const [label, path] = workStates[state];
  return (
    <span className="gridStatus mesState" data-state={state}>
      <svg
        aria-hidden="true"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={path} />
      </svg>
      {t(label)}
    </span>
  );
}

/** 초를 시간과 분으로 읽는다. 1분이 안 되면 0분이다. */
export function useDuration() {
  const { t } = useLanguage();
  return (seconds: number) => {
    const minutes = Math.max(0, Math.floor(seconds / 60));
    return minutes < 60
      ? formatMessage(t("{0}분"), [minutes])
      : formatMessage(t("{0}시간 {1}분"), [
          Math.floor(minutes / 60),
          minutes % 60,
        ]);
  };
}

/** 화면에 보여 줄 십진 수량. 저장하는 계산은 서버가 한다. */
export const shown = (value: number) => String(Number(value.toFixed(6)));

/** 이 공정에서 아직 보고하지 않은 수량. 앞 공정이 끝나기 전에는 알 수 없다. */
export const remaining = ({ input, good, scrap }: MesOperation) =>
  input === null ? null : shown(Number(input) - Number(good) - Number(scrap));
