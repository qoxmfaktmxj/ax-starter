"use client";

import { useState, type FormEvent } from "react";
import type { InventoryValuationSnapshot } from "@/packages/contracts/inventory-valuation";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { column, SelectField, Table } from "../manufacturing/Fields";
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
import "./valuation.css";

const endpoint = "/api/manufacturing/valuation";
const accountFields = [
  { name: "inventoryAccountId", label: "재고 자산 계정", type: "ASSET" },
  {
    name: "receivedNotBilledAccountId",
    label: "미청구 입고 계정",
    type: "LIABILITY",
  },
  { name: "cogsAccountId", label: "매출원가 계정", type: "EXPENSE" },
  { name: "adjustmentAccountId", label: "재고 조정 계정", type: "EXPENSE" },
  {
    name: "priceVarianceAccountId",
    label: "구매 가격차이 계정",
    type: "EXPENSE",
  },
] as const;
const kinds: Record<string, string> = {
  OPENING: "개시 평가",
  RECEIPT: "입고",
  PURCHASE_RECEIPT: "구매 입고",
  ISSUE: "출고",
  SALES_ISSUE: "판매 출고",
  SALES_RETURN: "판매 반품",
  PURCHASE_RETURN: "구매 반품",
  TRANSFER: "이동",
  PRODUCTION: "생산 실적",
  SUBCONTRACT_SEND: "외주 자재 지급",
  SUBCONTRACT_RECEIPT: "외주 완성품 입고",
  QUARANTINE: "부적합 격리",
  QUARANTINE_RELEASE: "격리 해제",
  REWORK: "재작업",
  SCRAP: "폐기",
};
const itemLabel = (item: { code: string; name: string }) =>
  item.code + " / " + item.name;
const money = (value: string | null) =>
  value === null ? "-" : formatDecimal(value);
const rowKey = (row: { itemId: string; warehouseId: string }) =>
  row.itemId + "/" + row.warehouseId;
const integer = /^(0|[1-9]\d{0,15})$/;

function readable(data: InventoryValuationSnapshot) {
  const items = new Map(data.items.map((item) => [item.id, item]));
  const warehouses = new Map(
    data.warehouses.map((warehouse) => [warehouse.id, warehouse]),
  );
  return (row: { itemId: string; warehouseId: string }) => {
    const item = items.get(row.itemId);
    const warehouse = warehouses.get(row.warehouseId);
    return {
      item: item ? itemLabel(item) : row.itemId,
      unit: item?.unit ?? "",
      warehouse: warehouse ? itemLabel(warehouse) : row.warehouseId,
    };
  };
}

function Opening({
  data,
  reload,
}: {
  data: InventoryValuationSnapshot;
  reload: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [values, setValues] = useState<Record<string, string>>({});
  const [inventory, setInventory] = useState("");
  const [dirty, setDirty] = useState(false);
  const [recovery, setRecovery] = useState("");
  usePurchaseDraft({ dirty, busy: mutation.busy, recovery });
  const labelFor = readable(data);
  const balances = data.balances;
  const total = balances
    .reduce((sum, row) => {
      const value = values[rowKey(row)];
      return sum + (integer.test(value ?? "") ? BigInt(value) : 0n);
    }, 0n)
    .toString();
  const complete = balances.every((row) =>
    integer.test(values[rowKey(row)] ?? ""),
  );
  const account = data.accounts.find((row) => row.id === inventory);
  const ledger = account?.balance ?? null;
  const proofRequired = total !== "0";
  const proofs = data.openingJournals.filter(
    (row) => row.accountId === inventory && row.amount === total,
  );
  const attachments = accountFields.every((field) =>
    data.accounts.some((row) => row.type === field.type),
  );
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const accounts = Object.fromEntries(
      accountFields.map((field) => [field.name, form.get(field.name)]),
    );
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        action: "open",
        orgId: data.orgId,
        reference: form.get("reference"),
        ...accounts,
        ...(proofRequired && {
          openingJournalId: form.get("openingJournalId"),
        }),
        balances: balances.map((row) => ({
          itemId: row.itemId,
          warehouseId: row.warehouseId,
          quantity: row.quantity,
          amount: values[rowKey(row)],
        })),
      });
      setDirty(false);
      reload();
    });
  }

  return (
    <GridPanel title="재고 평가 개시">
      <form
        className="valuationOpening"
        onSubmit={submit}
        onChange={(event) => {
          setDirty(true);
          setRecovery(
            Array.from(new FormData(event.currentTarget).values())
              .filter(Boolean)
              .join(" / "),
          );
        }}
      >
        <p>
          {t(
            "현재 재고 수량을 기준으로 품목과 창고별 장부가를 입력하세요. 입력 합계는 선택한 조직 전용 재고 자산 계정의 전기 잔액과 같아야 합니다.",
          )}
        </p>
        <fieldset disabled={mutation.busy}>
          <legend>{t("평가 계정과 근거")}</legend>
          <div className="manufacturingFields">
            {accountFields.map((field) => (
              <SelectField
                key={field.name}
                name={field.name}
                label={field.label}
                options={data.accounts
                  .filter((row) => row.type === field.type)
                  .map((row) => ({ id: row.id, label: itemLabel(row) }))}
                {...(field.name === "inventoryAccountId"
                  ? { value: inventory, onChange: setInventory }
                  : {})}
              />
            ))}
            <TextField
              label="개시 평가 근거"
              name="reference"
              required
              maxLength={200}
              hint="기초 장부나 재고 확인 자료의 식별자를 입력하세요."
            />
            {proofRequired && complete && ledger === total && (
              <SelectField
                label="개시 증빙 전표"
                name="openingJournalId"
                disabled={!proofs.length}
                options={proofs.map((row) => ({
                  id: row.id,
                  label: row.number + " / " + row.postingDate,
                }))}
              />
            )}
          </div>
        </fieldset>
        <fieldset disabled={mutation.busy}>
          <legend>{t("개시 평가 잔액")}</legend>
          {balances.length > 0 ? (
            <div
              className="valuationScroll"
              tabIndex={0}
              role="region"
              aria-label={t("개시 평가 잔액")}
            >
              <table className="valuationInputs">
                <thead>
                  <tr>
                    <th scope="col">{t("품목")}</th>
                    <th scope="col">{t("창고")}</th>
                    <th scope="col">{t("현재 수량")}</th>
                    <th scope="col">{t("개시 장부가(원)")}</th>
                  </tr>
                </thead>
                <tbody>
                  {balances.map((row) => {
                    const key = rowKey(row);
                    const item = labelFor(row);
                    return (
                      <tr key={key}>
                        <th scope="row">{item.item}</th>
                        <td>{item.warehouse}</td>
                        <td>
                          {formatDecimal(row.quantity)} {item.unit}
                        </td>
                        <td>
                          <input
                            type="text"
                            inputMode="numeric"
                            name={key}
                            aria-label={
                              t("개시 장부가(원)") +
                              " / " +
                              item.item +
                              " / " +
                              item.warehouse
                            }
                            pattern="0|[1-9][0-9]{0,15}"
                            maxLength={16}
                            value={values[key] ?? ""}
                            required
                            onChange={(event) =>
                              setValues((previous) => ({
                                ...previous,
                                [key]: event.target.value,
                              }))
                            }
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p>{t("개시할 현재 재고가 없습니다. 개시 잔액은 0원입니다.")}</p>
          )}
        </fieldset>
        <dl className="valuationTotals">
          <div>
            <dt>{t("입력 합계(원)")}</dt>
            <dd>{formatDecimal(total)}</dd>
          </div>
          <div>
            <dt>{t("재고 자산 계정 전기 잔액(원)")}</dt>
            <dd>{money(ledger)}</dd>
          </div>
        </dl>
        {complete && ledger !== null && ledger !== total && (
          <p>{t("입력 합계와 재고 자산 계정의 전기 잔액을 맞추세요.")}</p>
        )}
        {complete && ledger === total && proofRequired && !proofs.length && (
          <p>
            {t(
              "재고 자산 계정의 순차변이 개시 장부가와 같은 전기 전표가 필요합니다.",
            )}
          </p>
        )}
        {!attachments && (
          <p>{t("재고 평가에 필요한 계정을 재무회계에서 등록하세요.")}</p>
        )}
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
            disabled={
              !attachments ||
              !complete ||
              ledger === null ||
              total !== ledger ||
              (proofRequired && !proofs.length)
            }
          >
            {t("재고 평가 개시 확정")}
          </ActionButton>
        </div>
      </form>
    </GridPanel>
  );
}

function Reports({ data }: { data: InventoryValuationSnapshot }) {
  const { dateFormat, t } = useLanguage();
  const name = readable(data);
  return (
    <>
      <section className="inboxPanel" aria-label={t("재고 평가 상태")}>
        <p>
          {t(
            data.active
              ? "재고 평가 적용 중"
              : "재고 평가 개시 전 / 수량만 기록",
          )}
        </p>
        {data.openedAt && (
          <p>
            {t("개시 시각")}{" "}
            <time dateTime={data.openedAt}>
              {dateFormat.format(new Date(data.openedAt))}
            </time>
          </p>
        )}
        {data.active && (
          <p>
            {t("재고 장부가 합계(원)")}{" "}
            <strong>{money(data.totalAmount)}</strong>
          </p>
        )}
        {data.reference && (
          <p>
            {t("개시 평가 근거")} {data.reference}
          </p>
        )}
        {data.openingJournalId && (
          <p>
            {t("개시 증빙 전표")} {data.openingJournalId.slice(0, 8)}
          </p>
        )}
      </section>
      <Table
        title="재고 평가 잔액"
        columns={[
          column("item", "품목"),
          column("warehouse", "창고"),
          column("quantity", "현재 수량"),
          ...(data.active
            ? [
                column("amount", "장부가(원)"),
                column("unitCost", "평균단가(원)"),
              ]
            : []),
        ]}
        rows={data.balances.map((row) => {
          const location = name(row);
          return {
            id: rowKey(row),
            ...location,
            quantity: formatDecimal(row.quantity) + " " + location.unit,
            amount: money(row.amount),
            unitCost: money(row.unitCost),
          };
        })}
      />
      {data.active && (
        <Table
          title="재고 평가 이력"
          columns={[
            column("date", "처리 시각"),
            column("kind", "원천"),
            column("item", "품목"),
            column("warehouse", "창고"),
            column("quantity", "수량"),
            column("amount", "평가 변동액(원)"),
            column("unitCost", "입력 단가(원)"),
            column("reference", "평가 근거"),
            column("entry", "재고 원장"),
            column("journal", "회계 전표"),
          ]}
          rows={data.entries.map((row) => {
            const location = name(row);
            return {
              id: row.movementId,
              ...location,
              date: dateFormat.format(new Date(row.createdAt)),
              kind: t(kinds[row.kind] ?? row.kind),
              quantity: formatDecimal(row.quantity) + " " + location.unit,
              amount: money(row.amount),
              unitCost: money(row.inputUnitCost),
              reference: row.reference ?? "-",
              entry: row.entryId?.slice(0, 8) ?? "-",
              journal: row.journalId?.slice(0, 8) ?? "-",
            };
          })}
        />
      )}
    </>
  );
}

function Valuation() {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const navigate = usePurchaseNavigation();
  const [orgId, setOrgId] = useState("");
  const [page, setPage] = useState(1);
  const [notice, setNotice] = useState(false);
  const remote = useRemote<InventoryValuationSnapshot>(
    endpoint + "?page=" + page + (orgId ? "&orgId=" + orgId : ""),
    unauthorized,
  );
  const data = remote.data;
  if (!data) return <FetchState {...remote} />;
  return (
    <>
      <div className="inboxActions valuationActions">
        <SelectField
          label="조직"
          options={data.organizations.map((row) => ({
            id: row.id,
            label: row.name,
          }))}
          value={data.orgId ?? ""}
          disabled={!data.organizations.length}
          onChange={(id) =>
            navigate(() => {
              setNotice(false);
              setPage(1);
              setOrgId(id);
            })
          }
        />
        <ActionButton onClick={() => navigate(remote.reload)}>
          {t("새로고침")}
        </ActionButton>
      </div>
      {notice && <p role="status">{t("재고 평가를 개시했습니다.")}</p>}
      {data.orgId && (
        <>
          <Reports data={data} />
          {data.active && (page > 1 || data.hasNext) && (
            <nav className="inboxActions" aria-label={t("평가 이력 페이지")}>
              <ActionButton
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                {t("이전")}
              </ActionButton>
              <span>{page}</span>
              <ActionButton
                disabled={!data.hasNext}
                onClick={() => setPage(page + 1)}
              >
                {t("다음")}
              </ActionButton>
            </nav>
          )}
          {!data.active && data.canOpen && (
            <Opening
              data={data}
              reload={() => {
                setNotice(true);
                remote.reload();
              }}
            />
          )}
        </>
      )}
    </>
  );
}

export default function InventoryValuationPage() {
  return (
    <PurchaseShell
      title="재고 평가"
      permission="finance.manage"
      currentHref="/inventory-valuation"
    >
      <Valuation />
    </PurchaseShell>
  );
}
