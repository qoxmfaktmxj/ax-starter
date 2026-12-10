"use client";
import { useState, type FormEvent } from "react";
import type { AssetRow } from "@/packages/contracts/assets";
import type { FinanceAccount } from "@/packages/contracts/finance";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import {
  usePurchaseDraft,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { useMutation } from "../purchasing/Workspace";

export function DisposalForm({
  asset,
  accounts,
  today,
  done,
}: {
  asset: AssetRow;
  accounts: FinanceAccount[];
  today: string;
  done: () => void;
}) {
  const { t } = useLanguage(),
    write = useMutation(),
    navigate = usePurchaseNavigation();
  const [open, setOpen] = useState(false),
    [kind, setKind] = useState<"SALE" | "SCRAP">("SALE"),
    [amount, setAmount] = useState(""),
    [vat, setVat] = useState("0"),
    [dirty, setDirty] = useState(false);
  usePurchaseDraft({ dirty, busy: write.busy });
  const archived = asset.disposal;
  if (archived)
    return (
      <section aria-label={t("처분 이력")}>
        <h4>{t(archived.kind === "SALE" ? "매각 완료" : "폐기 완료")}</h4>
        <dl className="assetDisposalAmounts">
          {[
            ["처분일", archived.date],
            ["처분 직전 장부가(원)", formatDecimal(archived.carryingValue)],
            ["처분 대금(원)", formatDecimal(archived.proceeds)],
            ["매각 부가세(원)", formatDecimal(archived.vatAmount)],
            ...(archived.kind === "SALE"
              ? [
                  [
                    "총 입금액(원)",
                    formatDecimal(
                      (
                        BigInt(archived.proceeds) + BigInt(archived.vatAmount)
                      ).toString(),
                    ),
                  ],
                ]
              : []),
            ["처분손익(원)", formatDecimal(archived.gainLoss)],
            ["처분 근거", archived.reference],
            ["전표 번호", archived.journalNo ?? archived.journalId],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{t(label)}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </section>
    );
  if (!open)
    return (
      <ActionButton onClick={() => setOpen(true)}>
        {t("매각/폐기")}
      </ActionButton>
    );
  const valid =
    kind === "SCRAP" ||
    (/^[1-9]\d{0,15}$/.test(amount) &&
      /^(0|[1-9]\d{0,15})$/.test(vat) &&
      (BigInt(amount) + BigInt(vat)).toString().length <= 16);
  const gainLoss = valid
    ? BigInt(kind === "SCRAP" ? "0" : amount) - BigInt(asset.bookValue)
    : null;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (!valid) return;
    void write.run(async () => {
      await write.send("/api/assets", {
        type: "dispose",
        assetId: asset.id,
        expectedPosted: asset.posted,
        kind,
        date: f.get("date"),
        reference: f.get("reference"),
        proceeds: kind === "SCRAP" ? "0" : amount,
        vatAmount: kind === "SALE" ? vat : "0",
        vatAccount: kind === "SALE" && vat !== "0" ? f.get("vatAccount") : null,
        bankAccount: kind === "SALE" ? f.get("bankAccount") : null,
        gainLossAccount: gainLoss ? f.get("gainLossAccount") : null,
      });
      setDirty(false);
      setOpen(false);
      done();
    });
  }
  return (
    <form
      aria-label={t("자산 처분")}
      className="assetForm"
      onChange={() => setDirty(true)}
      onSubmit={submit}
    >
      <h4>{t("자산 처분")}</h4>
      <label>
        {t("처분 유형")}
        <select
          value={kind}
          onChange={(e) =>
            setKind(e.target.value === "SCRAP" ? "SCRAP" : "SALE")
          }
        >
          <option value="SALE">{t("매각")}</option>
          <option value="SCRAP">{t("폐기")}</option>
        </select>
      </label>
      <TextField
        label="처분일"
        name="date"
        type="date"
        max={today}
        defaultValue={today}
        required
      />
      {kind === "SALE" && (
        <>
          <TextField
            label="처분 대금(원)"
            hint="부가세를 제외한 순매각대금입니다."
            required
            type="text"
            inputMode="numeric"
            maxLength={16}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <TextField
            label="매각 부가세(원)"
            required
            inputMode="numeric"
            maxLength={16}
            value={vat}
            onChange={(e) => setVat(e.target.value)}
          />
          {vat !== "" && vat !== "0" && (
            <label>
              {t("매각 부가세 계정")}
              <select name="vatAccount" required defaultValue="">
                <option value="">{t("선택")}</option>
                {accounts
                  .filter(
                    (a) =>
                      a.type === "LIABILITY" &&
                      a.code !== "2100" &&
                      !a.inventoryControlled,
                  )
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} / {a.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {valid && (
            <p>
              {t("총 입금액(원)")}{" "}
              {formatDecimal((BigInt(amount) + BigInt(vat)).toString())}
            </p>
          )}
          <label>
            {t("대금 입금 계정")}
            <select name="bankAccount" defaultValue="" required>
              <option value="">{t("선택")}</option>
              {accounts
                .filter((a) => a.isBank && !a.inventoryControlled)
                .map((a) => (
                  <option value={a.id} key={a.id}>
                    {a.code} / {a.name}
                  </option>
                ))}
            </select>
          </label>
        </>
      )}
      <p>
        {t("처분 직전 장부가(원)")} {formatDecimal(asset.bookValue)} /{" "}
        {t("처분손익(원)")}{" "}
        {gainLoss === null ? "-" : formatDecimal(gainLoss.toString())}
      </p>
      {gainLoss !== null && gainLoss !== 0n && (
        <label>
          {t(gainLoss > 0n ? "처분이익 계정" : "처분손실 계정")}
          <select
            key={gainLoss > 0n ? "gain" : "loss"}
            name="gainLossAccount"
            defaultValue=""
            required
          >
            <option value="">{t("선택")}</option>
            {accounts
              .filter(
                (a) =>
                  a.type === (gainLoss > 0n ? "INCOME" : "EXPENSE") &&
                  !a.inventoryControlled,
              )
              .map((a) => (
                <option value={a.id} key={a.id}>
                  {a.code} / {a.name}
                </option>
              ))}
          </select>
        </label>
      )}
      <TextField label="처분 근거" name="reference" required maxLength={160} />
      {write.error && (
        <p role="alert" className="inboxError">
          {t(write.error)}
        </p>
      )}
      <div className="inboxActions">
        <ActionButton
          disabled={write.busy}
          onClick={() =>
            navigate(() => {
              setDirty(false);
              setOpen(false);
              setAmount("");
              setVat("0");
              setKind("SALE");
              write.setError("");
            })
          }
        >
          {t("취소")}
        </ActionButton>
        <ActionButton primary type="submit" disabled={!valid || write.busy}>
          {t("처분 전표 전기")}
        </ActionButton>
      </div>
    </form>
  );
}
