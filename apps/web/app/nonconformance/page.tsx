"use client";

import { useCallback, useState, type FormEvent } from "react";
import type { LotOptions } from "@/packages/contracts/inventory-lot";
import type {
  DispositionKind,
  DispositionStatus,
  NonconformanceRecord,
  NonconformanceStatus,
  NonconformanceWorkspace as Workspace,
} from "@/packages/contracts/nonconformance";
import { DataGrid } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { column, SelectField, Table } from "../manufacturing/Fields";
import { LotFields, lotQuantity, movementFields } from "../lot-trace/LotFields";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import {
  FetchState,
  PurchaseShell,
  useMutation,
} from "../purchasing/Workspace";
import "../manufacturing/manufacturing.css";
import "./nonconformance.css";

const endpoint = "/api/manufacturing/nonconformances";
const quantityPattern = "[0-9]{1,12}(\\.[0-9]{1,6})?";
const statusNames = {
  OPEN: "처리 대기",
  IN_REWORK: "재검사 대기",
  CLOSED: "종결",
} satisfies Record<NonconformanceStatus, string>;
const kindNames = {
  REWORK: "재작업",
  SCRAP: "폐기",
  RELEASE: "특채 사용",
} satisfies Record<DispositionKind, string>;
const resultNames = {
  REWORKED: "재검사 대기",
  PASSED: "재검사 합격",
  FAILED: "재검사 부적합",
  DONE: "완료",
} satisfies Record<DispositionStatus, string>;
// 1440px 반쪽 패널에서 부적합 코드를 끝자리까지 읽도록 수량 두 열을 한 열로 합친다.
const listColumns = [
  { ...column("code", "부적합 코드"), minWidth: 136 },
  { ...column("item", "품목"), minWidth: 200 },
  column("lot", "로트 번호"),
  { ...column("quantity", "격리/미처리"), minWidth: 104 },
  column("state", "상태"),
];
const dispositionColumns = [
  column("kindLabel", "처리"),
  column("code", "재작업 코드"),
  column("quantity", "수량"),
  column("result", "결과"),
  column("amount", "손실 금액"),
  column("reason", "사유"),
  column("date", "처리 시각"),
];
type Option = { id: string; label: string };

function useDraft() {
  const mutation = useMutation();
  const [draft, setDraft] = useState("");
  usePurchaseDraft({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  const capture = (form: HTMLFormElement) =>
    setDraft(JSON.stringify(Object.fromEntries(new FormData(form))));
  return { mutation, capture, clear: () => setDraft("") };
}

function SubmitRow({
  mutation,
  label,
  disabled,
}: {
  mutation: ReturnType<typeof useMutation>;
  label: string;
  disabled?: boolean;
}) {
  const { t } = useLanguage();
  return (
    <>
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      <div>
        <ActionButton
          type="submit"
          primary
          pending={mutation.busy}
          pendingLabel={t("저장 중")}
          disabled={disabled}
        >
          {t(label)}
        </ActionButton>
      </div>
    </>
  );
}

function CreateForm({
  data,
  labels,
  saved,
}: {
  data: Workspace;
  labels: Labels;
  saved: (id: string) => void;
}) {
  const { t } = useLanguage();
  const { mutation, capture, clear } = useDraft();
  const [inspectionId, setInspectionId] = useState("");
  const inspection = data.failedInspections.find(
    (row) => row.id === inspectionId,
  );
  const candidates = data.failedInspections.filter(
    (row) => Number(row.remaining) > 0,
  );
  const stock = data.warehouses.filter((row) => !row.quarantine);
  const hold = data.warehouses.filter((row) => row.quarantine);
  if (!candidates.length || !hold.length)
    return (
      <p role="status">
        {t(
          hold.length
            ? "격리할 부적합 판정 생산 실적이 없습니다."
            : "기준정보에서 부적합 격리 창고를 먼저 등록하세요.",
        )}
      </p>
    );
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void mutation.run(async () => {
      const result = await mutation.send<{ id: string }>(endpoint, {
        ...values,
        action: "create",
        orgId: data.orgId,
        lotId: values.lotId || undefined,
      });
      clear();
      saved(result.id);
    });
  }
  return (
    <form
      className="manufacturingForm"
      onSubmit={submit}
      onInput={(event) => capture(event.currentTarget)}
    >
      <fieldset disabled={mutation.busy}>
        <legend>{t("부적합 등록")}</legend>
        <div className="manufacturingFields">
          <SelectField
            label="부적합 판정 검사"
            name="inspectionId"
            value={inspectionId}
            onChange={setInspectionId}
            options={candidates.map((row) => ({
              id: row.id,
              label:
                labels.item(row.itemId) +
                " / " +
                t("미격리") +
                " " +
                lotQuantity(row.remaining),
            }))}
          />
          {inspection && inspection.lots.length > 0 && (
            <SelectField
              label="로트 번호"
              name="lotId"
              options={inspection.lots
                .filter((row) => Number(row.remaining) > 0)
                .map((row) => ({
                  id: row.lotId,
                  label:
                    labels.lot(row.lotId) + " / " + lotQuantity(row.remaining),
                }))}
            />
          )}
          <SelectField
            label="현재 보관 창고"
            name="warehouseId"
            options={stock.map(labels.warehouseOption)}
          />
          <SelectField
            label="격리 창고"
            name="quarantineWarehouseId"
            options={hold.map(labels.warehouseOption)}
          />
          <TextField
            label="격리 수량"
            name="quantity"
            inputMode="decimal"
            required
            pattern={quantityPattern}
          />
          <TextField label="부적합 코드" name="code" maxLength={40} required />
          <TextField
            label="부적합 내용"
            name="reason"
            maxLength={500}
            required
          />
        </div>
        <SubmitRow mutation={mutation} label="격리 등록" />
      </fieldset>
    </form>
  );
}

type Component = {
  key: number;
  itemId: string;
  warehouseId: string;
  quantity: string;
};

function DispositionForm({
  data,
  record,
  labels,
  saved,
}: {
  data: Workspace;
  record: NonconformanceRecord;
  labels: Labels;
  saved: () => void;
}) {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const { mutation, capture, clear } = useDraft();
  const pendingRework = record.dispositions.find(
    (row) => row.status === "REWORKED",
  );
  const choices = [
    ...(pendingRework ? [{ id: "reinspect", label: t("재검사") }] : []),
    ...(Number(record.open) > 0
      ? [
          { id: "rework", label: t("재작업") },
          { id: "scrap", label: t("폐기") },
          { id: "release", label: t("특채 사용") },
        ]
      : []),
  ];
  const [action, setAction] = useState(choices[0]?.id ?? "");
  const [standardId, setStandardId] = useState("");
  const [components, setComponents] = useState<Component[]>([]);
  const lotOptions = useRemote<LotOptions>(
    action === "rework" && data.orgId
      ? "/api/manufacturing/lots/options?" +
          new URLSearchParams({ orgId: data.orgId, purpose: "manufacturing" })
      : null,
    unauthorized,
  );
  if (!choices.length)
    return <p role="status">{t("모든 격리 수량을 처리했습니다.")}</p>;
  const standard = data.standards.find((row) => row.id === standardId);
  const stock = data.warehouses
    .filter((row) => !row.quarantine)
    .map(labels.warehouseOption);
  const materials = data.items
    .filter((row) => row.id !== record.itemId)
    .map((row) => ({ id: row.id, label: labels.item(row.id) }));
  const update = (key: number, change: Partial<Component>) =>
    setComponents(
      components.map((row) => (row.key === key ? { ...row, ...change } : row)),
    );

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { values, lotAllocations } = movementFields(event.currentTarget);
    const payload =
      action === "reinspect"
        ? {
            dispositionId: pendingRework?.id,
            rowVersion: pendingRework?.rowVersion,
            standardId,
            readings: standard?.checks.map(({ code }) => ({
              code,
              value: values["value" + code],
              note: values["note" + code],
            })),
          }
        : {
            nonconformanceId: record.id,
            rowVersion: record.rowVersion,
            quantity: values.quantity,
            reason: values.reason,
            ...(action === "rework" && {
              code: values.code,
              components: components.map(({ key: _key, ...row }) => row),
              lotAllocations,
            }),
            ...(action === "scrap" && {
              lossAccountId: values.lossAccountId || undefined,
            }),
          };
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        ...payload,
        action,
        orgId: data.orgId,
      });
      clear();
      saved();
    });
  }

  return (
    <form
      className="manufacturingForm"
      onSubmit={submit}
      onInput={(event) => capture(event.currentTarget)}
    >
      <fieldset disabled={mutation.busy}>
        <legend>{t("처리 등록")}</legend>
        <div className="manufacturingFields">
          <SelectField
            label="처리 구분"
            value={action}
            onChange={(next) => {
              setAction(next);
              setComponents([]);
              mutation.setError("");
            }}
            options={choices}
          />
          {action === "reinspect" && pendingRework && (
            <>
              <p>
                {pendingRework.code +
                  " / " +
                  lotQuantity(pendingRework.quantity) +
                  (pendingRework.outputLotId
                    ? " / " + labels.lot(pendingRework.outputLotId)
                    : "")}
              </p>
              <SelectField
                label="품질 기준"
                value={standardId}
                onChange={setStandardId}
                options={data.standards
                  .filter((row) => row.itemId === record.itemId)
                  .map((row) => ({ id: row.id, label: row.code }))}
              />
            </>
          )}
          {action !== "reinspect" && (
            <>
              <TextField
                label="처리 수량"
                name="quantity"
                inputMode="decimal"
                required
                pattern={quantityPattern}
                hint={t("미처리 수량") + " " + lotQuantity(record.open)}
              />
              {action === "rework" && (
                <TextField
                  label="재작업 코드"
                  name="code"
                  maxLength={40}
                  required
                />
              )}
              {action === "scrap" && data.valuationActive && (
                <SelectField
                  label="폐기 손실 계정"
                  name="lossAccountId"
                  options={data.lossAccounts.map((row) => ({
                    id: row.id,
                    label: row.code + " / " + row.name,
                  }))}
                />
              )}
              <TextField
                label={action === "release" ? "특채 사유" : "처리 사유"}
                name="reason"
                maxLength={500}
                required
              />
            </>
          )}
        </div>
        {action === "reinspect" &&
          standard?.checks.map((check) => (
            <div className="manufacturingFields" key={standard.id + check.code}>
              {check.kind === "MEASURED" ? (
                <TextField
                  label={check.name}
                  hint={t("허용 범위") + " " + check.min + " ~ " + check.max}
                  name={"value" + check.code}
                  inputMode="decimal"
                  required
                  pattern="-?[0-9]{1,12}(\.[0-9]{1,6})?"
                />
              ) : (
                <SelectField
                  label={check.name}
                  name={"value" + check.code}
                  options={[
                    { id: "PASS", label: t("합격") },
                    { id: "FAIL", label: t("부적합") },
                  ]}
                />
              )}
              <TextField
                label={check.name + " / " + t("부적합 내용")}
                name={"note" + check.code}
                maxLength={500}
              />
            </div>
          ))}
        {action === "rework" && (
          <div className="manufacturingForm">
            <h3>{t("추가 투입 자재")}</h3>
            {components.map((row) => (
              <div className="nonconformanceComponent" key={row.key}>
                <SelectField
                  label="자재"
                  options={materials}
                  value={row.itemId}
                  onChange={(itemId) => update(row.key, { itemId })}
                />
                <SelectField
                  label="출고 창고"
                  options={stock}
                  value={row.warehouseId}
                  onChange={(warehouseId) => update(row.key, { warehouseId })}
                />
                <TextField
                  label="투입 수량"
                  inputMode="decimal"
                  required
                  pattern={quantityPattern}
                  value={row.quantity}
                  onChange={(event) =>
                    update(row.key, { quantity: event.target.value })
                  }
                />
                <ActionButton
                  onClick={() =>
                    setComponents(
                      components.filter((entry) => entry.key !== row.key),
                    )
                  }
                >
                  {t("제거")}
                </ActionButton>
              </div>
            ))}
            <div>
              <ActionButton
                disabled={components.length >= 20}
                onClick={() =>
                  setComponents([
                    ...components,
                    {
                      key: Math.max(0, ...components.map((row) => row.key)) + 1,
                      itemId: "",
                      warehouseId: "",
                      quantity: "",
                    },
                  ])
                }
              >
                {t("자재 추가")}
              </ActionButton>
            </div>
            {lotOptions.data ? (
              <LotFields
                options={lotOptions.data}
                requirements={components
                  .filter((row) => row.itemId && row.warehouseId)
                  .map((row) => ({
                    itemId: row.itemId,
                    warehouseId: row.warehouseId,
                    direction: "OUT" as const,
                    label: labels.item(row.itemId),
                    quantity: row.quantity,
                  }))}
              />
            ) : (
              <FetchState {...lotOptions} />
            )}
          </div>
        )}
        <SubmitRow
          mutation={mutation}
          label={action === "reinspect" ? "재검사 확정" : "처리 등록"}
          disabled={
            (action === "reinspect" && !standard) ||
            (action === "rework" && !lotOptions.data)
          }
        />
      </fieldset>
    </form>
  );
}

type Labels = ReturnType<typeof labelsFor>;
function labelsFor(data: Workspace) {
  const master = (row?: { code: string; name: string }) =>
    row ? row.code + " / " + row.name : "";
  return {
    item: (id: string) => master(data.items.find((row) => row.id === id)),
    lot: (id: string | null) =>
      (id && data.lots.find((row) => row.id === id)?.code) || "-",
    warehouse: (id: string) =>
      master(data.warehouses.find((row) => row.id === id)),
    warehouseOption: (row: { id: string; code: string; name: string }) =>
      ({ id: row.id, label: master(row) }) satisfies Option,
  };
}

function Detail({
  data,
  record,
  labels,
  saved,
}: {
  data: Workspace;
  record: NonconformanceRecord | undefined;
  labels: Labels;
  saved: () => void;
}) {
  const { t, dateFormat } = useLanguage();
  if (!record)
    return (
      <GridPanel title="부적합 상세">
        <p className="nonconformanceBody">
          {t("처리할 부적합을 목록에서 선택하세요.")}
        </p>
      </GridPanel>
    );
  const parent = data.nonconformances.find((row) =>
    row.dispositions.some((entry) => entry.id === record.parentDispositionId),
  );
  const facts: [string, string][] = [
    ["품목", labels.item(record.itemId)],
    ["로트 번호", labels.lot(record.lotId)],
    ["현재 보관 창고", labels.warehouse(record.warehouseId)],
    ["격리 창고", labels.warehouse(record.quarantineWarehouseId)],
    [
      "격리 수량",
      lotQuantity(record.quantity) +
        " / " +
        t("미처리") +
        " " +
        lotQuantity(record.open),
    ],
    ["상태", t(statusNames[record.status])],
    ["부적합 내용", record.reason],
    ["등록 시각", dateFormat.format(new Date(record.createdAt))],
  ];
  if (parent) facts.push(["재검사 원부적합", parent.code]);
  return (
    <>
      <GridPanel title={t("부적합 상세") + " / " + record.code}>
        <div className="nonconformanceBody">
          <dl className="manufacturingFields nonconformanceFacts">
            {facts.map(([label, value]) => (
              <div key={label}>
                <dt>{t(label)}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <DispositionForm
            key={[
              record.id,
              record.rowVersion,
              ...record.dispositions.map((row) => row.rowVersion),
            ].join(":")}
            data={data}
            record={record}
            labels={labels}
            saved={saved}
          />
        </div>
      </GridPanel>
      <Table
        title="처리 이력"
        columns={dispositionColumns}
        rows={record.dispositions.map((row) => ({
          id: row.id,
          kindLabel: t(kindNames[row.kind]),
          code: row.code ?? "",
          quantity: lotQuantity(row.quantity),
          result:
            t(resultNames[row.status]) +
            (row.outputLotId ? " / " + labels.lot(row.outputLotId) : ""),
          amount: row.amount ?? "",
          reason: row.reason,
          date: dateFormat.format(new Date(row.createdAt)),
        }))}
      />
    </>
  );
}

function Content() {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const unauthorized = usePurchaseExpiry();
  const [orgId, setOrgId] = useState("");
  const [filter, setFilter] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [notice, setNotice] = useState("");
  const remote = useRemote<Workspace>(
    endpoint + (orgId ? "?" + new URLSearchParams({ orgId }) : ""),
    unauthorized,
  );
  const data = remote.data;
  const loadRows = useCallback(
    async (start: number, end: number) => {
      if (!data) return { rows: [], total: 0 };
      const labels = labelsFor(data);
      const rows = data.nonconformances
        .filter((row) => !filter || row.status === filter)
        .map((row) => ({
          id: row.id,
          code: row.code,
          item: labels.item(row.itemId),
          lot: labels.lot(row.lotId),
          quantity: lotQuantity(row.quantity) + " / " + lotQuantity(row.open),
          state: t(statusNames[row.status]),
        }));
      return { rows: rows.slice(start, end), total: rows.length };
    },
    [data, filter, t],
  );
  if (!data) return <FetchState {...remote} />;
  const labels = labelsFor(data);
  const reload = (message: string, id?: string) => {
    setNotice(message);
    if (id) setSelectedId(id);
    remote.reload();
  };
  return (
    <section className="lotWorkspace nonconformanceWorkspace">
      <section className="inboxPanel manufacturingToolbar">
        <div className="manufacturingFields">
          <SelectField
            label="조직"
            options={data.organizations.map((org) => ({
              id: org.id,
              label: org.name,
            }))}
            value={data.orgId ?? ""}
            disabled={data.organizations.length < 2}
            onChange={(id) =>
              navigate(() => {
                setOrgId(id);
                setFilter("");
                setSelectedId("");
                setNotice("");
              })
            }
          />
          <SelectField
            label="상태"
            optional="전체"
            value={filter}
            onChange={(next) =>
              navigate(() => {
                setFilter(next);
                setSelectedId("");
              })
            }
            options={Object.entries(statusNames).map(([id, label]) => ({
              id,
              label: t(label),
            }))}
          />
        </div>
        <ActionButton onClick={() => navigate(() => remote.reload())}>
          {t("새로고침")}
        </ActionButton>
      </section>
      <p>
        {t(
          data.valuationActive
            ? "재고 평가 적용 중 / 폐기 금액은 선택한 비용 계정에 전기합니다."
            : "재고 평가 개시 전 / 수량만 기록",
        )}
      </p>
      {notice && <p role="status">{t(notice)}</p>}
      <GridLayout>
        <GridPanel title="부적합 목록">
          {data.nonconformances.length ? (
            <div className="workspaceGridArea manufacturingGrid">
              <DataGrid
                key={(data.orgId ?? "") + filter}
                mode="browse"
                label={t("부적합 목록")}
                columns={listColumns}
                loadRows={loadRows}
                pageSize={10}
                singleSelection
                selectOnRowClick
                onSelectedIdsChange={(ids) =>
                  navigate(() => setSelectedId(ids[0] ?? ""))
                }
              />
            </div>
          ) : (
            <p className="manufacturingEmpty">
              {t("등록된 부적합이 없습니다.")}
            </p>
          )}
        </GridPanel>
        <GridPanel title="부적합 격리">
          <div className="nonconformanceBody">
            <CreateForm
              key={data.orgId}
              data={data}
              labels={labels}
              saved={(id) => reload("부적합 수량을 격리했습니다.", id)}
            />
          </div>
        </GridPanel>
      </GridLayout>
      <Detail
        data={data}
        record={data.nonconformances.find((row) => row.id === selectedId)}
        labels={labels}
        saved={() => reload("처리 결과를 저장했습니다.")}
      />
    </section>
  );
}

export default function Page() {
  return (
    <PurchaseShell
      title="부적합 관리"
      currentHref="/nonconformance"
      permission="manufacturing.manage"
    >
      <Content />
    </PurchaseShell>
  );
}
