"use client";

import { useState, type FormEvent } from "react";
import type { MesOrders } from "@/packages/contracts/mes";
import { column } from "@/packages/grid/Table";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { Notice } from "@/packages/ui/workspace/Notice";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { leaveWorkspace } from "../leaveWorkspace";
import { useGuardedNavigation } from "../NavigationGuard";
import { useDraft } from "../PageShell";
import { PickList } from "../PickList";

const columns = [
  { ...column("code", "작업지시"), minWidth: 130 },
  { ...column("item", "품목"), minWidth: 200 },
  { ...column("quantity", "지시 수량"), minWidth: 110 },
  { ...column("ready", "배포"), minWidth: 120 },
];

/** 아직 현장에 보내지 않은 작업지시. 작업표준이 있어야 배포할 수 있다. */
export function Release({
  data,
  at,
  saved,
}: {
  data: MesOrders;
  at: number;
  saved: (message: string) => void;
}) {
  const { t } = useLanguage();
  const navigate = useGuardedNavigation();
  const { mutation, capture, clear } = useDraft();
  const [selectedId, setSelectedId] = useState("");
  const selected = data.candidates.find((row) => row.id === selectedId);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const dueOn = String(new FormData(event.currentTarget).get("dueOn"));
    void mutation.run(async () => {
      await mutation.send("/api/mes/orders", {
        action: "release",
        orgId: data.orgId,
        orderId: selected.id,
        dueOn: dueOn || undefined,
      });
      clear();
      setSelectedId("");
      saved(
        formatMessage(t("{0} 작업지시를 현장에 배포했습니다."), [
          selected.code,
        ]),
      );
    });
  }
  const go = (href: string, label: string) => (
    <div>
      <ActionButton onClick={() => navigate(() => leaveWorkspace(href))}>
        {t(label)}
      </ActionButton>
    </div>
  );
  return (
    <section className="lotWorkspace">
      <GridLayout>
        <GridPanel title="배포할 작업지시">
          {data.candidates.length ? (
            <PickList
              label="배포할 작업지시"
              columns={columns}
              rows={data.candidates.map((row) => ({
                id: row.id,
                code: row.code,
                item: row.item.code + " / " + row.item.name,
                quantity: formatDecimal(row.quantity) + " " + row.item.unit,
                ready: t(row.problem ? "준비 필요" : "배포 가능"),
              }))}
              at={at}
              select={(id) => {
                mutation.setError("");
                clear();
                setSelectedId(id);
              }}
            />
          ) : (
            <div className="manufacturingForm">
              <p role="status">
                {t(
                  "배포할 작업지시가 없습니다. 재고/생산의 생산 탭에서 작업지시를 등록하세요.",
                )}
              </p>
              {go("/manufacturing", "재고/생산으로 이동")}
            </div>
          )}
        </GridPanel>
        <GridPanel title="현장 배포">
          {!selected ? (
            <p>{t("목록에서 작업지시를 고르세요.")}</p>
          ) : selected.problem ? (
            <div className="manufacturingForm">
              <p role="status">{t(selected.problem)}</p>
              {selected.problem === "라우팅에 작업표준을 등록하세요."
                ? go("/mes-master?tab=standard", "작업표준 등록으로 이동")
                : go("/manufacturing", "재고/생산으로 이동")}
            </div>
          ) : (
            <form
              key={selected.id}
              className="manufacturingForm"
              onSubmit={submit}
              onInput={(event) => capture(event.currentTarget)}
            >
              <fieldset disabled={mutation.busy}>
                <legend>{selected.code + " / " + selected.item.name}</legend>
                <p>
                  {t(
                    "작업표준의 시간, 지시문과 자재를 복사하고 로트 번호를 정합니다. 배포한 뒤 표준을 고쳐도 이 작업은 바뀌지 않습니다.",
                  )}
                </p>
                <div className="manufacturingFields">
                  <TextField
                    label="납기"
                    name="dueOn"
                    type="date"
                    hint="비우면 배포한 순서로 보입니다."
                  />
                </div>
                <Notice tone="error">{t(mutation.error)}</Notice>
                <div>
                  <ActionButton type="submit" primary pending={mutation.busy}>
                    {t("배포")}
                  </ActionButton>
                </div>
              </fieldset>
            </form>
          )}
        </GridPanel>
      </GridLayout>
    </section>
  );
}
