"use client";

import { useCallback, useState, type FormEvent } from "react";
import type {
  InventoryLotWorkspace as Workspace,
  LotTrace,
} from "@/packages/contracts/inventory-lot";
import { DataGrid } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import { clientUuid } from "../clientUuid";
import { column, Table } from "@/packages/grid/Table";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import {
  useDraftGuard,
  useSessionExpiry,
  useGuardedNavigation,
} from "../NavigationGuard";
import { FetchState, PageShell, useMutation } from "../PageShell";
import { lotQuantity } from "../LotFields";
import "@/packages/ui/workspace/forms.css";
import "./lot-trace.css";

const api = "/api/manufacturing/lots";
type Master = { id: string; code: string; name: string };
const kinds: Record<string, string> = {
  OPENING: "개시 잔량",
  RECEIPT: "입고",
  ISSUE: "출고",
  TRANSFER: "이동",
  PURCHASE_RECEIPT: "구매 입고",
  PRODUCTION: "생산 실적",
  SALES_ISSUE: "판매 출고",
  SALES_RETURN: "판매 반품",
  PURCHASE_RETURN: "구매 반품",
  SUBCONTRACT_SEND: "외주 자재 지급",
  SUBCONTRACT_RECEIPT: "외주 완성품 입고",
  QUARANTINE: "부적합 격리",
  QUARANTINE_RELEASE: "격리 해제",
  REWORK: "재작업",
  SCRAP: "폐기",
};
const masterLabel = (row?: Master) => (row ? row.code + " / " + row.name : "");

function query(orgId: string, lotId?: string) {
  const params = new URLSearchParams();
  if (orgId) params.set("orgId", orgId);
  if (lotId) params.set("lotId", lotId);
  return api + "?" + params;
}

function OpeningForm({
  data,
  itemId,
  saved,
}: {
  data: Workspace;
  itemId: string;
  saved: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const opening = data.openingBalances.filter((row) => row.itemId === itemId);
  const [rows, setRows] = useState(() =>
    opening.map((row) => ({ ...row, key: clientUuid() })),
  );
  const [recovery, setRecovery] = useState("");
  const item = data.items.find((row) => row.id === itemId);
  useDraftGuard({ dirty: !!recovery, busy: mutation.busy, recovery });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void mutation.run(async () => {
      await mutation.send(api, {
        action: "open",
        orgId: data.orgId,
        itemId,
        reference: values.get("reference"),
        balances: rows.map(({ key }) => ({
          warehouseId: values.get("warehouse-" + key),
          quantity: values.get("quantity-" + key),
          lot: {
            code: values.get("code-" + key),
            manufacturedOn: values.get("manufactured-" + key),
            expiresOn: values.get("expires-" + key) || undefined,
          },
        })),
      });
      setRecovery("");
      saved();
    });
  }
  return (
    <form
      onSubmit={submit}
      onChange={(event) =>
        setRecovery(JSON.stringify([...new FormData(event.currentTarget)]))
      }
    >
      <fieldset className="lotOpeningForm" disabled={mutation.busy}>
        <legend>
          {t("로트 추적 개시")} / {masterLabel(item)}
        </legend>
        <TextField
          label="개시 근거"
          name="reference"
          required
          maxLength={200}
        />
        {opening.length ? (
          <>
            <ul>
              {opening.map((row) => (
                <li key={row.warehouseId}>
                  {masterLabel(
                    data.warehouses.find(
                      (warehouse) => warehouse.id === row.warehouseId,
                    ),
                  )}{" "}
                  / {lotQuantity(row.quantity)} {item?.unit}
                </li>
              ))}
            </ul>
            {rows.map((row, index) => (
              <div className="lotOpeningRow" key={row.key}>
                <SelectField
                  label="창고"
                  name={"warehouse-" + row.key}
                  value={row.warehouseId}
                  options={opening.map(({ warehouseId }) => ({
                    id: warehouseId,
                    label: masterLabel(
                      data.warehouses.find(({ id }) => id === warehouseId),
                    ),
                  }))}
                  onChange={(warehouseId) =>
                    setRows(
                      rows.map((other) =>
                        other.key === row.key
                          ? { ...other, warehouseId }
                          : other,
                      ),
                    )
                  }
                />
                <TextField
                  label="개시 수량"
                  name={"quantity-" + row.key}
                  required
                  inputMode="decimal"
                  pattern="[0-9]{1,18}(\.[0-9]{1,6})?"
                  defaultValue={lotQuantity(row.quantity)}
                />
                <TextField
                  label="로트 번호"
                  name={"code-" + row.key}
                  required
                  maxLength={60}
                />
                <TextField
                  label="제조일"
                  name={"manufactured-" + row.key}
                  required
                  type="date"
                />
                <TextField
                  label="유효기한"
                  name={"expires-" + row.key}
                  type="date"
                />
                {rows.length > 1 && (
                  <ActionButton
                    aria-label={t("로트 행 삭제") + " " + (index + 1)}
                    onClick={() =>
                      setRows(rows.filter((other) => other.key !== row.key))
                    }
                  >
                    {t("로트 행 삭제")}
                  </ActionButton>
                )}
              </div>
            ))}
            <div>
              <ActionButton
                disabled={rows.length >= 100}
                onClick={() =>
                  setRows([
                    ...rows,
                    { ...opening[0], quantity: "", key: clientUuid() },
                  ])
                }
              >
                {t("로트 행 추가")}
              </ActionButton>
            </div>
          </>
        ) : (
          <p>{t("현재 재고 잔량이 0입니다.")}</p>
        )}
        {mutation.error && (
          <p className="inboxError" role="alert">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton
            type="submit"
            primary
            pending={mutation.busy}
            pendingLabel={t("처리 중")}
          >
            {t("로트 추적 개시")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}

// 로트 번호는 끝자리까지 읽도록 열 너비를 확보하고, 품목은 별도 열에 둔다.
const lotColumn = (field: string) => ({
  ...column(field, "로트 번호"),
  minWidth: 160,
});
// 품목은 코드와 이름을, 날짜는 390px에서도 끝자리까지 보이도록 최소 폭을 둔다.
const masterColumns = [
  lotColumn("code"),
  { ...column("item", "품목"), minWidth: 200 },
  { ...column("manufacturedOn", "제조일"), minWidth: 104 },
  { ...column("expiresOn", "유효기한"), minWidth: 104 },
];
const balanceColumns = [
  column("quantity", "현재 로트 잔량"),
  column("warehouse", "창고"),
];
const movementColumns = [
  lotColumn("lot"),
  column("item", "품목"),
  column("kind", "구분"),
  column("warehouse", "창고"),
  column("quantity", "수량"),
  column("date", "처리 시각"),
  column("source", "원천 문서"),
];
const qualityEvents = {
  QUARANTINE: "부적합 격리",
  REWORK: "재작업",
  REINSPECTION_PASS: "재검사 합격",
  REINSPECTION_FAIL: "재검사 부적합",
  SCRAP: "폐기",
  RELEASE: "격리 해제",
} satisfies Record<LotTrace["quality"][number]["event"], string>;
const qualityColumns = [
  lotColumn("lot"),
  column("item", "품목"),
  column("event", "품질 처리"),
  column("code", "부적합/재작업 코드"),
  column("quantity", "수량"),
  column("date", "처리 시각"),
];
const edgeColumns = [
  column("source", "원천 로트"),
  column("target", "산출 로트"),
  column("entry", "수불 ID"),
];
const openingColumns = [
  lotColumn("lot"),
  column("item", "품목"),
  column("warehouse", "창고"),
  column("quantity", "개시 수량"),
  column("date", "처리 시각"),
  column("reference", "개시 근거"),
];

function Trace({
  data,
  selectedId,
  orgId,
  select,
}: {
  data: Workspace;
  selectedId: string;
  orgId: string;
  select: (id: string) => void;
}) {
  const { t, dateFormat } = useLanguage();
  const unauthorized = useSessionExpiry();
  const remote = useRemote<Workspace>(
    selectedId ? query(orgId, selectedId) : null,
    unauthorized,
  );
  const selected = data.lots.find((lot) => lot.id === selectedId);
  const label = (id: string) => {
    const lot = data.lots.find((row) => row.id === id);
    return lot
      ? lot.code +
          " / " +
          masterLabel(data.items.find((item) => item.id === lot.itemId))
      : id;
  };
  const lotCode = (id: string) =>
    data.lots.find((row) => row.id === id)?.code ?? id;
  const lotItem = (id: string) => {
    const lot = data.lots.find((row) => row.id === id);
    return masterLabel(data.items.find((item) => item.id === lot?.itemId));
  };
  const warehouse = (id: string) =>
    masterLabel(data.warehouses.find((row) => row.id === id)) || id;
  if (!selected)
    return (
      <GridPanel title="로트 상세">
        <p>{t("잔량과 이력을 확인할 로트를 선택하세요.")}</p>
      </GridPanel>
    );
  const trace = remote.data?.trace;
  const tracking = data.tracking.find((row) => row.itemId === selected.itemId);
  return (
    <>
      <GridPanel title="로트 상세">
        <p>{label(selected.id)}</p>
        {tracking && (
          <p>
            {t("개시 근거")} {tracking.reference} /{" "}
            {dateFormat.format(new Date(tracking.openedAt))}
          </p>
        )}
      </GridPanel>
      <Table
        title="현재 로트 잔량"
        columns={balanceColumns}
        rows={data.balances
          .filter((row) => row.lotId === selectedId)
          .map((row) => ({
            id: row.warehouseId,
            warehouse: warehouse(row.warehouseId),
            quantity: lotQuantity(row.quantity),
          }))}
      />
      {trace ? (
        <>
          <h2 className="workPanelTitle">{t("가능한 연관 로트")}</h2>
          <GridLayout>
            {[
              { title: "전방 추적", ids: trace.downstreamLotIds },
              { title: "후방 추적", ids: trace.upstreamLotIds },
            ].map(({ title, ids }) => (
              <GridPanel key={title} title={title}>
                {ids.length ? (
                  <ul className="lotLinks">
                    {ids.map((id) => (
                      <li key={id}>
                        <ActionButton onClick={() => select(id)}>
                          {label(id)}
                        </ActionButton>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>{t("연결된 로트가 없습니다.")}</p>
                )}
              </GridPanel>
            ))}
          </GridLayout>
          {trace.openings.length > 0 && (
            <Table
              title="개시 실사 배부"
              columns={openingColumns}
              rows={trace.openings.map((row) => ({
                id: row.lotId + ":" + row.warehouseId,
                lot: lotCode(row.lotId),
                item: lotItem(row.lotId),
                warehouse: warehouse(row.warehouseId),
                quantity: lotQuantity(row.quantity),
                date: dateFormat.format(new Date(row.openedAt)),
                reference: row.reference,
              }))}
            />
          )}
          <Table
            title="원천/산출 연결"
            columns={edgeColumns}
            rows={trace.links.map((row) => ({
              id: [row.entryId, row.sourceLotId, row.targetLotId].join(":"),
              entry: row.entryId,
              source: label(row.sourceLotId),
              target: label(row.targetLotId),
            }))}
          />
          <Table
            title="로트 수불 이력"
            columns={movementColumns}
            rows={trace.movements.map((row) => ({
              id: [row.entryId, row.lotId, row.warehouseId, row.quantity].join(
                ":",
              ),
              lot: lotCode(row.lotId),
              item: masterLabel(
                data.items.find((item) => item.id === row.itemId),
              ),
              kind: t(kinds[row.kind] ?? row.kind),
              warehouse: warehouse(row.warehouseId),
              quantity: lotQuantity(row.quantity),
              date: dateFormat.format(new Date(row.createdAt)),
              // 원천 문서가 없는 직접 수불은 내부 ID 대신 '-'로 표시한다.
              source: row.sourceReference ?? "-",
            }))}
          />
          {trace.quality.length > 0 && (
            <Table
              title="품질 이력"
              columns={qualityColumns}
              rows={trace.quality.map((row, index) => ({
                id: row.nonconformanceId + ":" + index,
                lot: lotCode(row.lotId),
                item: lotItem(row.lotId),
                event: t(qualityEvents[row.event]),
                code: row.code,
                quantity: lotQuantity(row.quantity),
                date: dateFormat.format(new Date(row.createdAt)),
              }))}
            />
          )}
        </>
      ) : (
        <FetchState {...remote} />
      )}
    </>
  );
}

function WorkspaceContent() {
  const { t } = useLanguage();
  const navigate = useGuardedNavigation();
  const unauthorized = useSessionExpiry();
  const [orgId, setOrgId] = useState("");
  const [filter, setFilter] = useState("");
  const [code, setCode] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [openingItem, setOpeningItem] = useState("");
  const [notice, setNotice] = useState(false);
  const remote = useRemote<Workspace>(query(orgId), unauthorized);
  const data = remote.data;
  const loadRows = useCallback(
    async (start: number, end: number) => {
      if (!data) return { rows: [], total: 0 };
      const needle = code.trim().toLocaleLowerCase();
      const rows = data.lots
        .filter(
          (row) =>
            (!filter || row.itemId === filter) &&
            row.code.toLocaleLowerCase().includes(needle),
        )
        .map((row) => ({
          ...row,
          item: masterLabel(data.items.find((item) => item.id === row.itemId)),
          expiresOn: row.expiresOn ?? "",
        }));
      return { rows: rows.slice(start, end), total: rows.length };
    },
    [data, code, filter],
  );
  if (!data) return <FetchState {...remote} />;
  return (
    <section className="lotWorkspace lotTraceWorkspace">
      {data.organizations.length > 1 && (
        <SelectField
          label="조직"
          value={orgId || data.orgId || ""}
          onChange={(id) =>
            navigate(() => {
              setOrgId(id);
              setFilter("");
              setCode("");
              setSelectedId("");
              setOpeningItem("");
              setNotice(false);
            })
          }
          options={data.organizations.map(({ id, name }) => ({
            id,
            label: name,
          }))}
        />
      )}
      {notice && <p role="status">{t("품목의 로트 추적을 개시했습니다.")}</p>}
      <GridLayout>
        <GridPanel title="로트 마스터">
          <div className="lotFilters">
            <SelectField
              label="조회 품목"
              optional="전체"
              value={filter}
              onChange={(id) => {
                setFilter(id);
                setSelectedId("");
              }}
              options={data.items
                .filter((row) => data.trackedItemIds.includes(row.id))
                .map((row) => ({ id: row.id, label: masterLabel(row) }))}
            />
            <TextField
              label="로트 번호 검색"
              value={code}
              onChange={(event) => {
                setCode(event.target.value);
                setSelectedId("");
              }}
            />
          </div>
          <div className="workspaceGridArea manufacturingGrid">
            <DataGrid
              key={data.orgId}
              mode="browse"
              label={t("로트 마스터")}
              loadRows={loadRows}
              columns={masterColumns}
              pageSize={10}
              singleSelection
              selectOnRowClick
              onSelectedIdsChange={(ids) => setSelectedId(ids[0] ?? "")}
            />
          </div>
        </GridPanel>
        <GridPanel title="품목 로트 추적 개시">
          <SelectField
            label="개시 품목"
            optional="선택"
            value={openingItem}
            onChange={(id) => navigate(() => setOpeningItem(id))}
            options={data.items
              .filter((row) => !data.trackedItemIds.includes(row.id))
              .map((row) => ({ id: row.id, label: masterLabel(row) }))}
          />
          {openingItem ? (
            <OpeningForm
              key={openingItem}
              data={data}
              itemId={openingItem}
              saved={() => {
                setOpeningItem("");
                setNotice(true);
                remote.reload();
              }}
            />
          ) : (
            <p>{t("개시할 품목을 선택하세요.")}</p>
          )}
        </GridPanel>
      </GridLayout>
      <Trace
        data={data}
        selectedId={selectedId}
        orgId={data.orgId ?? ""}
        select={setSelectedId}
      />
    </section>
  );
}

export default function Page() {
  return (
    <PageShell
      title="로트 추적"
      currentHref="/lot-trace"
      permission="manufacturing.manage"
    >
      <WorkspaceContent />
    </PageShell>
  );
}
