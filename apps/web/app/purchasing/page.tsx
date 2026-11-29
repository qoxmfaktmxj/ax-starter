"use client";
import { useLanguage } from "../../../../packages/ui/i18n/LanguageProvider";

import { useState, useEffect, useRef } from "react";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import type {
  DraftLine,
  Item,
  PurchaseDraft,
  PurchaseReview,
} from "@/packages/contracts/purchasing";
import type { ApprovalResult } from "@/packages/contracts/approvals";
import {
  usePurchaseExpiry,
  usePurchaseDraft,
  usePurchaseNavigation,
} from "./PurchaseNavigation";
import { leaveWorkspace } from "../leaveWorkspace";
import { clientUuid } from "../clientUuid";
import { useRemote, requestJson, RequestFailure } from "../approvals/client";
import { FetchState, PurchaseShell, useMutation } from "./Workspace";
type Workspace = { items: Item[]; drafts: PurchaseDraft[] };
const blank = (): DraftLine => ({
  id: clientUuid(),
  itemId: null,
  quantity: null,
});
function Editor() {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const workspace = useRemote<Workspace>(
      "/api/purchase-requests",
      unauthorized,
    ),
    mutation = useMutation();
  const [lines, setLines] = useState<DraftLine[]>([]),
    [saved, setSaved] = useState<PurchaseDraft | null>(null),
    [editing, setEditing] = useState(false),
    [review, setReview] = useState<PurchaseReview | null>(null),
    [notice, setNotice] = useState(""),
    [search, setSearch] = useState("");
  const [invalidField, setInvalidField] = useState("");
  const linked = useRef(false);
  useEffect(() => {
    if (invalidField) document.getElementById(invalidField)?.focus();
  }, [invalidField, mutation.error]);
  useEffect(() => {
    if (!workspace.data || linked.current) return;
    linked.current = true;
    const id = new URLSearchParams(location.search).get("draft");
    if (!id) return;
    const d = workspace.data.drafts.find((x) => x.id === id);
    if (d) {
      setSaved(d);
      setInvalidField("");
      setLines(d.lines);
      setEditing(true);
    } else setNotice("작성 중인 본인 초안을 찾을 수 없습니다.");
  }, [workspace.data]);
  const dirty =
    editing && JSON.stringify(lines) !== JSON.stringify(saved?.lines ?? []);
  const request = usePurchaseNavigation();
  usePurchaseDraft({
    dirty,
    busy: mutation.busy,
    recovery: lines
      .flatMap((line) => {
        const old = saved?.lines.find((row) => row.id === line.id);
        return (
          [
            line.itemId !== old?.itemId ? line.itemId : null,
            line.quantity !== old?.quantity ? line.quantity : null,
          ]
            .filter((value) => value != null)
            .join(" / ") || []
        );
      })
      .join("\n"),
    save: async () => (await save(false)) === true,
  });
  function open(d: PurchaseDraft | null) {
    setSaved(d);
    setInvalidField("");
    setLines(d?.lines ?? [blank()]);
    setEditing(true);
    setReview(null);
    setNotice("");
    setSearch("");
    mutation.setError("");
  }
  function change(index: number, value: Partial<DraftLine>) {
    setInvalidField("");
    setLines(lines.map((l, i) => (i === index ? { ...l, ...value } : l)));
  }
  async function save(forReview: boolean) {
    setNotice("");
    return mutation.run(async () => {
      const seen = new Set<string>();
      for (const l of lines) {
        if (
          (l.quantity !== null &&
            (!Number.isInteger(l.quantity) ||
              l.quantity < 1 ||
              l.quantity > 2147483647)) ||
          (forReview && (!l.itemId || !l.quantity)) ||
          (l.itemId && seen.has(l.itemId))
        ) {
          setInvalidField(
            (!l.itemId || seen.has(l.itemId) ? "item-" : "qty-") + l.id,
          );
          throw new Error(
            "행의 품목 중복, 선택과 양의 정수 수량을 확인하세요.",
          );
        }
        if (l.itemId) seen.add(l.itemId);
      }
      let current = saved;
      if (!current || dirty) {
        const result = await mutation.send<{ id: string; rowVersion: number }>(
          "/api/purchase-requests",
          {
            ...(current
              ? { id: current.id, rowVersion: current.rowVersion }
              : {}),
            lines,
          },
        );
        current = { ...result, lines };
        setSaved(current);
        workspace.reload();
      }
      if (forReview) {
        const data = await requestJson<PurchaseReview>(
          "/api/purchase-requests/" + current.id + "/review",
          {},
          unauthorized,
        );
        if (data.rowVersion !== current.rowVersion)
          throw new Error("초안이 변경되었습니다. 목록에서 다시 여세요.");
        setReview(data);
      } else setNotice("구매요청 초안을 저장했습니다.");
      return true;
    });
  }
  function submit() {
    if (!review || !saved) return;
    void mutation.run(async () => {
      try {
        const r = await mutation.send<ApprovalResult>(
          "/api/purchase-requests/" + saved.id + "/submit",
          { rowVersion: review.rowVersion, reviewToken: review.reviewToken },
        );
        leaveWorkspace("/approvals?box=mine&id=" + r.id);
      } catch (e) {
        if (e instanceof RequestFailure && e.approvalId) {
          leaveWorkspace("/approvals?box=mine&id=" + e.approvalId);
          return;
        }
        if (e instanceof RequestFailure && e.status < 500) setReview(null);
        throw e;
      }
    });
  }
  const data = workspace.data;
  return (
    <>
      {mutation.error && (
        <p role="alert" className="inboxError" id="purchase-draft-error">
          {t(mutation.error)}
        </p>
      )}
      {notice && <p role="status">{t(notice)}</p>}
      {!data ? (
        <FetchState {...workspace} />
      ) : !editing ? (
        <section className="inboxPanel">
          <h2>{t("작성 중인 구매요청")}</h2>
          <div>
            <ActionButton primary onClick={() => open(null)}>
              {t("새 구매요청")}
            </ActionButton>
          </div>
          {data.drafts.length ? (
            <ul>
              {data.drafts.map((d) => (
                <li key={d.id}>
                  <ActionButton onClick={() => open(d)}>
                    {data.items.find((x) => x.id === d.lines[0]?.itemId)
                      ?.name ?? t("품목 미선택")}{" "}
                    / {d.lines.length}
                    {t("행 /")} {d.id.slice(0, 8)}
                  </ActionButton>
                </li>
              ))}
            </ul>
          ) : (
            <p>{t("작성 중인 구매요청이 없습니다.")}</p>
          )}
        </section>
      ) : (
        <section className="inboxPanel">
          <h2>{review ? t("구매요청 검토") : t("구매요청 작성")}</h2>
          {review ? (
            <>
              <ul>
                {review.lines.map((l) => (
                  <li key={l.sourceLineId}>
                    {l.code} / {l.name} / {l.quantity}
                    {l.unit}
                  </li>
                ))}
              </ul>
              <h3>{t("상신 결재선")}</h3>
              <ol>
                {review.steps.map((s, i) => (
                  <li key={i}>
                    {s.label} / {s.name}
                  </li>
                ))}
              </ol>
              <div className="inboxActions">
                <ActionButton
                  disabled={mutation.busy}
                  onClick={() => setReview(null)}
                >
                  {t("다시 수정")}
                </ActionButton>
                <ActionButton primary disabled={mutation.busy} onClick={submit}>
                  {t("상신하기")}
                </ActionButton>
              </div>
            </>
          ) : (
            <fieldset disabled={mutation.busy}>
              <label>
                {t("품목 검색")}
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t("품목명 또는 코드")}
                />
              </label>
              {lines.map((l, i) => (
                <div className="purchaseLine" key={l.id}>
                  <label>
                    {t("품목")} {i + 1}
                    <select
                      id={"item-" + l.id}
                      aria-invalid={
                        invalidField === "item-" + l.id || undefined
                      }
                      aria-describedby={
                        invalidField === "item-" + l.id
                          ? "purchase-draft-error"
                          : undefined
                      }
                      value={l.itemId ?? ""}
                      onChange={(e) =>
                        change(i, { itemId: e.target.value || null })
                      }
                    >
                      <option value="">{t("품목 선택")}</option>
                      {data.items
                        .filter(
                          (x) =>
                            x.id === l.itemId ||
                            (x.code + " " + x.name)
                              .toLowerCase()
                              .includes(search.toLowerCase()),
                        )
                        .map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.code} / {x.name} ({x.unit})
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    {t("수량")} {i + 1}
                    <input
                      id={"qty-" + l.id}
                      aria-invalid={invalidField === "qty-" + l.id || undefined}
                      aria-describedby={
                        invalidField === "qty-" + l.id
                          ? "purchase-draft-error"
                          : undefined
                      }
                      type="number"
                      min="1"
                      step="1"
                      value={l.quantity ?? ""}
                      onChange={(e) =>
                        change(i, {
                          quantity:
                            e.target.value === ""
                              ? null
                              : Number(e.target.value),
                        })
                      }
                    />
                  </label>
                  <ActionButton
                    aria-label={i + 1 + t("행 삭제")}
                    onClick={() => setLines(lines.filter((x) => x.id !== l.id))}
                  >
                    {t("행 삭제")}
                  </ActionButton>
                </div>
              ))}
              <div className="inboxActions">
                <ActionButton onClick={() => setLines([...lines, blank()])}>
                  {t("품목 추가")}
                </ActionButton>
                <ActionButton onClick={() => void save(false)}>
                  {t("임시저장")}
                </ActionButton>
                <ActionButton primary onClick={() => void save(true)}>
                  {t("검토하기")}
                </ActionButton>
                <ActionButton
                  onClick={() =>
                    request(() => {
                      setEditing(false);
                      setNotice("");
                      mutation.setError("");
                      workspace.reload();
                    })
                  }
                >
                  {t("목록으로")}
                </ActionButton>
              </div>
            </fieldset>
          )}
        </section>
      )}
    </>
  );
}
export default function Page() {
  return (
    <PurchaseShell
      currentHref="/purchasing"
      title="구매요청"
      permission="purchase.request"
    >
      <Editor />
    </PurchaseShell>
  );
}
