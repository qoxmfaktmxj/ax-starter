"use client";

import { useState } from "react";
import type {
  MesMasters,
  MesProcess,
  MesRouting,
} from "@/packages/contracts/mes";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { TextField } from "@/packages/ui/workspace/Workspace";
import { MasterForm, quantityPattern, type FormProps } from "./MasterForm";

const times = (row?: {
  setupMinutes: number;
  cycleSeconds: string;
  instruction: string;
}) => ({
  setupMinutes: String(row?.setupMinutes ?? ""),
  cycleSeconds: row?.cycleSeconds ?? "",
  instruction: row?.instruction ?? "",
});

/** 라우팅의 공정마다 시간과 지시문을, BOM 자재마다 투입할 공정 하나를 정한다. */
export function StandardForm({
  routing,
  data,
  ...props
}: FormProps & { routing: MesRouting; data: MesMasters }) {
  const { t } = useLanguage();
  const [steps, setSteps] = useState(() =>
    routing.operations.map((operation, index) => {
      const step = routing.standard?.steps[index];
      // 처음 등록할 때는 라우팅의 공정명과 같은 이름의 공정을 골라 둔다.
      const process = data.processes.find(
        (row) => row.active && row.name === operation.name,
      );
      return {
        processId: step?.processId ?? process?.id ?? "",
        ...times(step ?? process),
      };
    }),
  );
  const [materials, setMaterials] = useState(() =>
    routing.materials.map(({ itemId }) => {
      const index = routing.standard?.steps.findIndex((step) =>
        step.materialIds.includes(itemId),
      );
      return {
        itemId,
        step: String(index ?? (routing.operations.length === 1 ? 0 : "")),
      };
    }),
  );
  const update = (index: number, change: Partial<(typeof steps)[number]>) =>
    setSteps((rows) =>
      rows.map((row, at) => (at === index ? { ...row, ...change } : row)),
    );
  const choose = (index: number, processId: string) =>
    update(index, {
      processId,
      ...times(data.processes.find((row) => row.id === processId)),
    });
  // 사용을 끈 공정은 새로 고를 수 없지만 이미 쓰던 표준에는 남긴다.
  const choices = (current: string) =>
    data.processes
      .filter((row: MesProcess) => row.active || row.id === current)
      .map((row) => ({ id: row.id, label: row.code + " / " + row.name }));
  const operationName = (index: number) =>
    index + 1 + ". " + routing.operations[index].name;
  return (
    <MasterForm
      {...props}
      title={routing.code + " " + t("작업표준")}
      command={() => ({
        action: "standard",
        routingId: routing.id,
        rowVersion: routing.standard?.rowVersion,
        steps: steps.map((step, index) => ({
          processId: step.processId,
          setupMinutes: Number(step.setupMinutes),
          cycleSeconds: step.cycleSeconds,
          instruction: step.instruction,
          materialIds: materials
            .filter((row) => row.step === String(index))
            .map((row) => row.itemId),
        })),
      })}
    >
      {steps.map((step, index) => (
        <fieldset key={index} className="mesStep">
          <legend>
            {operationName(index) +
              " / " +
              (data.workCenters.find(
                (row) => row.id === routing.operations[index].workCenterId,
              )?.name ?? "")}
          </legend>
          <div className="manufacturingFields">
            <SelectField
              label="공정"
              name={"process" + index}
              options={choices(step.processId)}
              value={step.processId}
              onChange={(processId) => choose(index, processId)}
            />
            <TextField
              label="준비 시간(분)"
              name={"setup" + index}
              type="number"
              min={0}
              max={1440}
              required
              value={step.setupMinutes}
              onChange={(event) =>
                update(index, { setupMinutes: event.target.value })
              }
            />
            <TextField
              label="개당 표준 시간(초)"
              name={"cycle" + index}
              inputMode="decimal"
              required
              pattern={quantityPattern}
              value={step.cycleSeconds}
              onChange={(event) =>
                update(index, { cycleSeconds: event.target.value })
              }
            />
          </div>
          <label className="benefitControl">
            {t("작업 지시문")}
            <textarea
              name={"instruction" + index}
              maxLength={1000}
              value={step.instruction}
              onChange={(event) =>
                update(index, { instruction: event.target.value })
              }
            />
          </label>
        </fieldset>
      ))}
      <fieldset className="mesStep">
        <legend>{t("자재를 투입할 공정")}</legend>
        <div className="manufacturingFields">
          {materials.map(({ itemId, step }) => {
            const item = data.items.find((row) => row.id === itemId);
            return (
              <SelectField
                key={itemId}
                label={item ? item.code + " / " + item.name : itemId}
                name={"material" + itemId}
                options={steps.map((_, index) => ({
                  id: String(index),
                  label: operationName(index),
                }))}
                value={step}
                onChange={(next) =>
                  setMaterials((rows) =>
                    rows.map((row) =>
                      row.itemId === itemId ? { ...row, step: next } : row,
                    ),
                  )
                }
              />
            );
          })}
        </div>
      </fieldset>
    </MasterForm>
  );
}
