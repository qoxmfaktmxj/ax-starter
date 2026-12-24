"use client";

import { useEffect, useId, useState } from "react";
import type { MesTerminal } from "@/packages/contracts/mes";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";

export type Station = {
  orgId: string;
  workCenterId: string;
  equipmentId: string;
};
const label = (row: { id: string; code: string; name: string }) => ({
  id: row.id,
  label: row.code + " / " + row.name,
});

/** 단말의 작업장과 설비, 작업자 사번, 바코드. */
export function StationBar({
  last,
  station,
  machine,
  equipment,
  move,
  worker,
  setWorker,
  scan,
}: {
  last: MesTerminal;
  station: Station;
  machine?: MesTerminal["equipment"][number];
  equipment: MesTerminal["equipment"];
  move: (next: Station) => void;
  worker: string;
  setWorker: (worker: string) => void;
  scan: (code: string) => boolean;
}) {
  const { t } = useLanguage();
  const barcode = useId();
  const [missed, setMissed] = useState("");
  // 스캐너는 초점이 어디에 있든 글자와 Enter를 보낸다. 입력칸 밖이면 바코드 칸이 받아야 Enter가 버튼을 누르지 않는다.
  // 대화상자가 떠 있으면 그 안의 입력이 받을 글자이므로 가져오지 않는다.
  useEffect(() => {
    function receive(event: KeyboardEvent) {
      if (
        event.key.length !== 1 ||
        event.key === " " ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        !(event.target instanceof Element) ||
        event.target.closest("input, select, textarea") ||
        document.querySelector("[role=dialog]")
      )
        return;
      const field = document.getElementById(barcode);
      if (field instanceof HTMLInputElement) {
        field.focus();
        field.select();
      }
    }
    document.addEventListener("keydown", receive);
    return () => document.removeEventListener("keydown", receive);
  }, [barcode]);
  return (
    <section className="inboxPanel mesStation">
      {last.organizations.length > 1 && (
        <SelectField
          label="조직"
          options={last.organizations.map((org) => ({
            id: org.id,
            label: org.name,
          }))}
          value={station.orgId || (last.orgId ?? "")}
          onChange={(orgId) =>
            move({ orgId, workCenterId: "", equipmentId: "" })
          }
        />
      )}
      <SelectField
        label="작업장"
        options={last.workCenters.map(label)}
        value={station.workCenterId || (last.workCenterId ?? "")}
        disabled={!last.workCenters.length}
        onChange={(workCenterId) =>
          move({ ...station, workCenterId, equipmentId: "" })
        }
      />
      <SelectField
        label="설비"
        options={equipment.map(label)}
        value={machine?.id ?? ""}
        disabled={!equipment.length}
        onChange={(equipmentId) => move({ ...station, equipmentId })}
      />
      <TextField
        label="작업자 사번"
        value={worker}
        onChange={(event) => setWorker(event.target.value)}
        autoComplete="off"
        maxLength={20}
        placeholder={t("비우면 로그인한 계정")}
      />
      <form
        className="mesScan"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const code = String(new FormData(form).get("barcode")).trim();
          if (!code) return;
          const found = scan(code);
          setMissed(found ? "" : code);
          if (found) form.reset();
          else form.querySelector("input")?.select();
        }}
      >
        <TextField
          id={barcode}
          label="바코드"
          name="barcode"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          autoFocus
          placeholder={t("로트 번호 또는 작업지시 코드")}
          error={
            missed
              ? formatMessage(t("{0} 작업을 이 작업장에서 찾지 못했습니다."), [
                  missed,
                ])
              : undefined
          }
        />
        <ActionButton type="submit">{t("찾기")}</ActionButton>
      </form>
    </section>
  );
}
