"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type {
  SalesDocument,
  SalesKind,
  SalesWorkspace,
} from "@/packages/contracts/sales";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { clientUuid } from "../clientUuid";
import {
  LotFields,
  movementFields,
  type LotOptions,
} from "../lot-trace/LotFields";
import {
  FetchState,
  PurchaseShell,
  useMutation,
} from "../purchasing/Workspace";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { SalesReturns } from "./Returns";
import "./sales.css";

const url = "/api/sales";
const label: Record<SalesKind, string> = {
  opportunity: "영업 기회",
  quotation: "견적",
  order: "수주",
  delivery: "납품",
  invoice: "청구",
};
const next = {
  opportunity: "quotation",
  quotation: "order",
  order: "delivery",
  delivery: "invoice",
  invoice: null,
} as const;
const stages = { OPEN: "진행", LOST: "실주", QUOTED: "견적 전환" } as const;
type Action = SalesKind | "customer" | "opportunity.update";
const actionLabel: Record<Action, string> = {
  customer: "거래처 등록",
  opportunity: "영업 기회 등록",
  "opportunity.update": "영업 기회 수정",
  quotation: "견적 등록",
  order: "수주 확정",
  delivery: "납품 확정",
  invoice: "청구 확정",
};
const columns: GridColumn[] = [
  {
    field: "number",
    label: "문서번호",
    kind: "text",
    display: "identifier",
    minWidth: 132,
    editable: false,
  },
  { field: "type", label: "문서 유형", kind: "text", editable: false },
  { field: "customerName", label: "거래처", kind: "text", editable: false },
  { field: "title", label: "제목", kind: "text", editable: false },
  { field: "owner", label: "담당자", kind: "text", editable: false },
  { field: "stage", label: "기회 상태", kind: "text", editable: false },
  { field: "total", label: "공급가액(KRW)", kind: "decimal", editable: false },
];

function newLine() {
  return { key: clientUuid(), itemId: "", quantity: "1", unitPrice: "" };
}

function remainingQuantity(document: SalesDocument, itemId: string) {
  return (
    document.remainingLines.find((line) => line.itemId === itemId)?.quantity ??
    "0"
  );
}

function Editor({
  action,
  source,
  data,
  onClose,
  onSaved,
}: {
  action: Action;
  source?: SalesDocument;
  data: SalesWorkspace;
  onClose: () => void;
  onSaved: (number: string) => void;
}) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const mutation = useMutation();
  const [dirty, setDirty] = useState(false);
  const [lines, setLines] = useState(() => [newLine()]);
  const [recovery, setRecovery] = useState("");
  const [stage, setStage] = useState("OPEN");
  const [warehouseId, setWarehouseId] = useState("");
  const partial = action === "delivery" || action === "invoice";
  const [quantities, setQuantities] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      (partial ? (source?.remainingLines ?? []) : []).map((line) => [
        line.itemId,
        line.quantity,
      ]),
    ),
  );
  const remaining = partial ? (source?.remainingLines ?? []) : [];
  const valid = remaining.every((line) => {
    const value = quantities[line.itemId] ?? "";
    return (
      !value ||
      (/^(0|[1-9]\d{0,5})$/.test(value) &&
        BigInt(value) <= BigInt(line.quantity))
    );
  });
  const selected = valid
    ? remaining
        .filter((line) => BigInt(quantities[line.itemId] || "0") > 0n)
        .map((line) => ({ ...line, quantity: quantities[line.itemId] }))
    : [];
  const partialTotal = selected.reduce(
    (sum, line) => sum + BigInt(line.quantity) * BigInt(line.unitPrice),
    0n,
  );
  const unauthorized = usePurchaseExpiry();
  const lotOptions = useRemote<LotOptions>(
    action === "delivery" &&
      source &&
      warehouseId &&
      data.orgId &&
      selected.length
      ? "/api/manufacturing/lots/options?" +
          new URLSearchParams({
            purpose: "sales",
            orgId: data.orgId,
            sourceId: source.id,
            warehouseId,
            itemIds: selected.map((line) => line.itemId).join(","),
          })
      : null,
    unauthorized,
  );
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  usePurchaseDraft({ dirty, busy: mutation.busy, recovery });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      (action === "delivery" && !lotOptions.data) ||
      (partial && !selected.length)
    )
      return;
    const { values: fields, lotAllocations } = movementFields(
      event.currentTarget,
    );
    const payload = {
      ...fields,
      action,
      orgId: data.orgId,
      sourceId: source?.id,
      rowVersion: source?.pipeline?.rowVersion,
      lotAllocations,
      ...(action === "quotation"
        ? {
            lines: lines.map((line) => ({
              itemId: line.itemId,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
            })),
          }
        : partial
          ? {
              lines: selected.map(({ itemId, quantity }) => ({
                itemId,
                quantity,
              })),
            }
          : {}),
    };
    void mutation.run(async () => {
      const result = await mutation.send<{ number: string }>(url, payload);
      onSaved(result.number);
    });
  }
  function changeLine(
    key: string,
    field: "itemId" | "quantity" | "unitPrice",
    value: string,
  ) {
    setLines((current) =>
      current.map((line) =>
        line.key === key ? { ...line, [field]: value } : line,
      ),
    );
  }
  return (
    <section className="inboxPanel" aria-label={t(actionLabel[action])}>
      <h2 ref={heading} tabIndex={-1}>
        {t(actionLabel[action])}
      </h2>
      {source && (
        <p>
          {source.number} / {source.title}
        </p>
      )}
      {source && action !== "quotation" && !partial && (
        <p>
          {t("공급가액(KRW)")} {source.total}
        </p>
      )}
      {action === "invoice" && (
        <p>{t("확정 시 매출채권과 매출을 분개합니다.")}</p>
      )}
      {mutation.error && (
        <p className="inboxError" role="alert">
          {t(mutation.error)}
        </p>
      )}
      <form
        onSubmit={submit}
        onChange={(event) => {
          setDirty(true);
          setRecovery(
            Array.from(new FormData(event.currentTarget).values()).join(" / "),
          );
        }}
      >
        <fieldset disabled={mutation.busy}>
          {action === "customer" && (
            <>
              <TextField
                label="거래처 코드"
                name="code"
                maxLength={24}
                pattern="[A-Za-z0-9][A-Za-z0-9_\-]*"
                required
              />
              <TextField
                label="거래처 이름"
                name="name"
                maxLength={120}
                required
              />
            </>
          )}
          {action === "opportunity" && (
            <>
              <label>
                {t("거래처")}
                <select name="customerId" required defaultValue="">
                  <option value="" disabled>
                    {t("선택")}
                  </option>
                  {data.customers.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.code} / {item.name}
                    </option>
                  ))}
                </select>
              </label>
              <TextField label="제목" name="title" maxLength={120} required />
            </>
          )}
          {(action === "opportunity" || action === "opportunity.update") && (
            <label>
              {t("담당자")}
              <select
                name="ownerId"
                required
                defaultValue={source?.pipeline?.ownerId ?? ""}
              >
                <option value="" disabled>
                  {t("선택")}
                </option>
                {data.employees.map((employee) => (
                  <option key={employee.id} value={employee.id}>
                    {employee.employeeNo} / {employee.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {action === "opportunity.update" && (
            <>
              <label>
                {t("기회 상태")}
                <select
                  name="stage"
                  value={stage}
                  onChange={(event) => setStage(event.target.value)}
                >
                  <option value="OPEN">{t("진행")}</option>
                  <option value="LOST">{t("실주")}</option>
                </select>
              </label>
              {stage === "LOST" && (
                <TextField
                  label="실주 사유"
                  name="lossReason"
                  maxLength={250}
                  required
                />
              )}
            </>
          )}
          {action === "quotation" && (
            <>
              {lines.map((line, index) => (
                <div className="salesLine" key={line.key}>
                  <label>
                    {t("품목")} {index + 1}
                    <select
                      name={`item-${index}`}
                      required
                      value={line.itemId}
                      onChange={(e) =>
                        changeLine(line.key, "itemId", e.target.value)
                      }
                    >
                      <option value="" disabled>
                        {t("선택")}
                      </option>
                      {data.items.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.code} / {item.name} ({item.unit})
                        </option>
                      ))}
                    </select>
                  </label>
                  <TextField
                    label="수량"
                    name={`quantity-${index}`}
                    type="number"
                    min={1}
                    max={999999}
                    step={1}
                    required
                    value={line.quantity}
                    onChange={(e) =>
                      changeLine(line.key, "quantity", e.target.value)
                    }
                  />
                  <TextField
                    label="단가(KRW)"
                    name={`unitPrice-${index}`}
                    type="number"
                    min={1}
                    max={999999999}
                    step={1}
                    required
                    value={line.unitPrice}
                    onChange={(e) =>
                      changeLine(line.key, "unitPrice", e.target.value)
                    }
                  />
                  {lines.length > 1 && (
                    <ActionButton
                      onClick={() =>
                        setLines(
                          lines.filter((value) => value.key !== line.key),
                        )
                      }
                    >
                      {t("삭제")} {index + 1}
                    </ActionButton>
                  )}
                </div>
              ))}
              <div>
                <ActionButton
                  disabled={lines.length >= 20}
                  onClick={() => setLines([...lines, newLine()])}
                >
                  {t("품목 행 추가")}
                </ActionButton>
              </div>
            </>
          )}
          {partial && source && (
            <>
              {remaining.map((line) => (
                <div className="salesPartialLine" key={line.itemId}>
                  <p>
                    <strong>
                      {line.code} / {line.name}
                    </strong>
                  </p>
                  <p>
                    {t("기처리량")}{" "}
                    {(
                      BigInt(
                        source.lines.find(
                          (original) => original.itemId === line.itemId,
                        )?.quantity ?? line.quantity,
                      ) - BigInt(line.quantity)
                    ).toString()}{" "}
                    {line.unit}
                    {" / "}
                    {t("잔량")} {line.quantity} {line.unit}
                  </p>
                  <TextField
                    label={t("이번 수량") + " " + line.code}
                    inputMode="numeric"
                    value={quantities[line.itemId] ?? ""}
                    onChange={(event) => {
                      const quantity = event.target.value;
                      setQuantities((previous) => ({
                        ...previous,
                        [line.itemId]: quantity,
                      }));
                      setDirty(true);
                    }}
                  />
                </div>
              ))}
              {!valid && (
                <p role="alert">
                  {t("이번 수량은 잔량 이하의 정수로 입력하세요.")}
                </p>
              )}
              <p role="status">
                {t("이번 공급가액(KRW)")} {partialTotal.toString()}
              </p>
            </>
          )}
          {action === "delivery" && (
            <label>
              {t("출고 창고")}
              <select
                name="warehouseId"
                required
                value={warehouseId}
                onChange={(event) => setWarehouseId(event.target.value)}
              >
                <option value="" disabled>
                  {t("선택")}
                </option>
                {data.warehouses.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.code} / {item.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {action === "delivery" &&
            source &&
            warehouseId &&
            selected.length > 0 &&
            (lotOptions.data ? (
              <LotFields
                options={lotOptions.data}
                key={selected
                  .map((line) => line.itemId + ":" + line.quantity)
                  .join(",")}
                requirements={selected.map((line) => ({
                  itemId: line.itemId,
                  warehouseId,
                  direction: "OUT",
                  label: line.code + " / " + line.name,
                  quantity: line.quantity,
                }))}
              />
            ) : (
              <FetchState {...lotOptions} />
            ))}
          <div className="inboxActions">
            <ActionButton onClick={() => navigate(onClose)}>
              {t("닫기")}
            </ActionButton>
            <ActionButton
              type="submit"
              primary
              pending={mutation.busy}
              pendingLabel={t("처리 중")}
              disabled={
                (action === "delivery" && !lotOptions.data) ||
                (partial && !selected.length)
              }
            >
              {t(actionLabel[action])}
            </ActionButton>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

function Documents({
  data,
  selected,
  onSelect,
}: {
  data: SalesWorkspace;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useLanguage();
  const loadRows = useCallback(
    async (start: number, end: number) => ({
      rows: data.documents.slice(start, end).map((doc) => ({
        ...doc,
        type: t(label[doc.kind]),
        owner: doc.pipeline?.owner ?? "",
        stage: doc.pipeline ? t(stages[doc.pipeline.stage]) : "",
      })),
      total: data.documents.length,
    }),
    [data.documents, t],
  );
  const document = data.documents.find((doc) => doc.id === selected);
  return (
    <GridPanel title="판매 문서">
      <div className="workspaceGridArea salesGrid">
        <DataGrid
          mode="browse"
          label={t("판매 문서")}
          columns={columns}
          loadRows={loadRows}
          pageSize={30}
          singleSelection
          selectOnRowClick
          onSelectedIdsChange={(ids) => onSelect(ids[0] ?? "")}
        />
      </div>
      {document && (
        <div className="salesDetail">
          <h3>
            {document.number} / {t(label[document.kind])}
          </h3>
          <p>
            {document.customerName} / {document.title}
          </p>
          {document.pipeline && (
            <>
              <p>
                {t("담당자")} {document.pipeline.owner}
              </p>
              <p>
                {t("기회 상태")} {t(stages[document.pipeline.stage])}
              </p>
              {document.pipeline.lossReason && (
                <p>
                  {t("실주 사유")} {document.pipeline.lossReason}
                </p>
              )}
            </>
          )}
          {document.sourceNumber && (
            <p>
              {t("원본 문서")} {document.sourceNumber}
            </p>
          )}
          {document.nextNumbers.length > 0 && (
            <p>
              {t("다음 문서")} {document.nextNumbers.join(", ")}
            </p>
          )}
          {document.lines.length > 0 && (
            <ul>
              {document.lines.map((line) => (
                <li key={line.itemId}>
                  {line.code} / {line.name}, {line.quantity} {line.unit},{" "}
                  {t("단가(KRW)")} {line.unitPrice}
                  {(document.kind === "order" ||
                    document.kind === "delivery") && (
                    <p>
                      {t("기처리량")}{" "}
                      {(
                        BigInt(line.quantity) -
                        BigInt(remainingQuantity(document, line.itemId))
                      ).toString()}{" "}
                      {line.unit} / {t("잔량")}{" "}
                      {remainingQuantity(document, line.itemId)} {line.unit}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
          {document.warehouseId && (
            <p>
              {t("출고 창고")}{" "}
              {data.warehouses.find(
                (value) => value.id === document.warehouseId,
              )?.name ?? document.warehouseId}
            </p>
          )}
        </div>
      )}
    </GridPanel>
  );
}

function SalesDesk() {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const [orgId, setOrgId] = useState("");
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState("");
  const [editor, setEditor] = useState<Action | null>(null);
  const [showReturns, setShowReturns] = useState(false);
  const [message, setMessage] = useState("");
  const remote = useRemote<SalesWorkspace>(
    `${url}?page=${page}${orgId ? "&orgId=" + orgId : ""}${filter ? "&opportunity=" + filter : ""}`,
    unauthorized,
  );
  const data = remote.data;
  if (!data) return <FetchState {...remote} />;
  if (!data.orgId)
    return <p role="status">{t("판매 업무를 처리할 조직이 없습니다.")}</p>;
  const doc = data.documents.find((value) => value.id === selected);
  const followUp =
    doc &&
    (doc.kind === "order" || doc.kind === "delivery"
      ? doc.remainingLines.length > 0
      : !doc.nextNumber) &&
    doc.pipeline?.stage !== "LOST"
      ? next[doc.kind]
      : null;
  const canAdvance =
    followUp &&
    (followUp !== "quotation" || data.items.length > 0) &&
    (followUp !== "delivery" || data.warehouses.length > 0);
  function changePage(value: number) {
    setSelected("");
    setPage(value);
  }
  function saved(number: string) {
    setEditor(null);
    setMessage(number);
    changePage(1);
    remote.reload();
  }
  return (
    <>
      {message && (
        <p role="status">
          {message} / {t("저장했습니다.")}
        </p>
      )}
      {showReturns && doc?.kind === "delivery" ? (
        <SalesReturns
          document={doc}
          data={data}
          back={() => {
            setShowReturns(false);
            remote.reload();
          }}
        />
      ) : editor ? (
        <Editor
          action={editor}
          source={
            ["customer", "opportunity"].includes(editor) ? undefined : doc
          }
          data={data}
          onClose={() => {
            setEditor(null);
            setSelected("");
          }}
          onSaved={saved}
        />
      ) : (
        <>
          <div className="inboxActions">
            <label>
              {t("조직")}
              <select
                value={data.orgId}
                onChange={(event) => {
                  setOrgId(event.target.value);
                  changePage(1);
                  setMessage("");
                }}
              >
                {data.organizations.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("판매 문서 필터")}
              <select
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value);
                  changePage(1);
                }}
              >
                <option value="">{t("모든 판매 문서")}</option>
                <option value="ALL">{t("모든 영업 기회")}</option>
                {Object.entries(stages).map(([value, text]) => (
                  <option key={value} value={value}>
                    {t(text)}
                  </option>
                ))}
              </select>
            </label>
            <ActionButton onClick={() => setEditor("customer")}>
              {t(actionLabel.customer)}
            </ActionButton>
            <ActionButton
              primary
              disabled={!data.customers.length || !data.employees.length}
              onClick={() => setEditor("opportunity")}
            >
              {t(actionLabel.opportunity)}
            </ActionButton>
          </div>
          {!data.customers.length && (
            <p>{t("영업 기회를 만들려면 거래처를 먼저 등록하세요.")}</p>
          )}
          {!data.employees.length && (
            <p>{t("영업 기회를 맡을 재직 사원이 없습니다.")}</p>
          )}
          {data.customers.length > 0 && (
            <details className="salesCustomers">
              <summary>{t("등록된 거래처")}</summary>
              <ul>
                {data.customers.map((customer) => (
                  <li key={customer.id}>
                    {customer.code} / {customer.name}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {!data.documents.length ? (
            <p role="status">{t("등록된 판매 문서가 없습니다.")}</p>
          ) : (
            <Documents data={data} selected={selected} onSelect={setSelected} />
          )}
          {followUp && (
            <>
              {!canAdvance && (
                <p>
                  {t(
                    followUp === "quotation"
                      ? "견적에 사용할 품목을 먼저 등록하세요."
                      : "납품에 사용할 창고를 먼저 등록하세요.",
                  )}
                </p>
              )}
              <div>
                <ActionButton
                  primary
                  disabled={!canAdvance}
                  onClick={() => setEditor(followUp)}
                >
                  {t(actionLabel[followUp])}
                </ActionButton>
              </div>
            </>
          )}
          {doc?.pipeline?.stage === "OPEN" && (
            <div>
              <ActionButton onClick={() => setEditor("opportunity.update")}>
                {t(actionLabel["opportunity.update"])}
              </ActionButton>
            </div>
          )}
          {doc?.kind === "delivery" && (
            <div className="inboxActions">
              <ActionButton
                onClick={() => {
                  setShowReturns(true);
                  setMessage("");
                }}
              >
                {t("실물 반품")}
              </ActionButton>
            </div>
          )}
          {(page > 1 || data.hasNext) && (
            <nav className="inboxActions" aria-label={t("문서 페이지")}>
              <ActionButton
                disabled={page <= 1}
                onClick={() => changePage(page - 1)}
              >
                {t("이전")}
              </ActionButton>
              <span>{page}</span>
              <ActionButton
                disabled={!data.hasNext}
                onClick={() => changePage(page + 1)}
              >
                {t("다음")}
              </ActionButton>
            </nav>
          )}
        </>
      )}
    </>
  );
}

export default function SalesPage() {
  return (
    <PurchaseShell
      title="판매 관리"
      currentHref="/sales"
      permission="sales.manage"
    >
      <SalesDesk />
    </PurchaseShell>
  );
}
