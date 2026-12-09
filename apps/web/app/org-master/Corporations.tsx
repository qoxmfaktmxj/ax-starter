"use client";
import { useState, type FormEvent } from "react";
import type { CorporationDirectory } from "@/packages/contracts/corporations";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { FetchState, useMutation } from "../purchasing/Workspace";

const api = "/api/org-master/corporations";
export function Corporations({ assignment }: { assignment: boolean }) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const [selected, setSelected] = useState("");
  const [date, setDate] = useState("");
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState("");
  const write = useMutation();
  usePurchaseDraft({ dirty, busy: write.busy });
  const query = new URLSearchParams();
  if (assignment && selected) query.set("orgId", selected);
  if (date) query.set("asOf", date);
  const remote = useRemote<CorporationDirectory>(
    api + "?" + query,
    usePurchaseExpiry(),
  );
  const data = remote.data;
  if (!data) return <FetchState {...remote} />;
  const entity = data.corporations.find((c) => c.id === selected);
  const dept = data.departments.find((d) => d.id === selected);
  const names = new Map(data.corporations.map((c) => [c.id, c.name]));
  function change(next: () => void) {
    navigate(() => {
      setDirty(false);
      setNotice("");
      write.setError("");
      next();
    });
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(e.currentTarget));
    void write.run(async () => {
      if (assignment && dept) {
        await write.send(api, {
          action: "assign",
          orgId: dept.id,
          previousId: dept.latestId,
          ...values,
        });
        setNotice("부서의 법인 소속을 저장했습니다.");
      } else {
        const result = await write.send<{ id: string }>(api, {
          action: "save",
          id: entity?.id ?? null,
          rowVersion: entity?.rowVersion ?? null,
          ...values,
          businessNumber: values.businessNumber || null,
        });
        setSelected(result.id);
        setNotice("법인 정보를 저장했습니다.");
      }
      setDirty(false);
      remote.reload();
    });
  }
  function cancel(id: string) {
    void write.run(async () => {
      await write.send(api, {
        action: "cancel",
        orgId: selected,
        assignmentId: id,
      });
      setNotice("예정된 소속 변경을 취소했습니다.");
      setDirty(false);
      remote.reload();
    });
  }
  return (
    <>
      {notice && (
        <p className="inboxNotice" role="status">
          {t(notice)}
        </p>
      )}
      {write.error && (
        <p className="inboxError" role="alert">
          {t(write.error)}
        </p>
      )}
      <div className="orgMasterColumns">
        <GridPanel title={assignment ? "기준일별 부서 소속" : "법인 목록"}>
          {assignment ? (
            <div className="orgMasterForm">
              <TextField
                type="date"
                label="조회 기준일"
                value={data.asOf}
                onChange={(e) => {
                  const day = e.target.value;
                  if (day) change(() => setDate(day));
                }}
              />
            </div>
          ) : (
            <div className="orgMasterForm">
              <ActionButton
                disabled={!selected}
                onClick={() => change(() => setSelected(""))}
              >
                {t("새 법인")}
              </ActionButton>
            </div>
          )}
          <ul className="orgMasterTree">
            {(assignment ? data.departments : data.corporations).map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  className="orgMasterBranch"
                  aria-pressed={row.id === selected}
                  onClick={() => {
                    if (selected !== row.id) change(() => setSelected(row.id));
                  }}
                >
                  <strong>{row.name}</strong>
                  <span>{row.code}</span>
                  {"corporationId" in row && (
                    <span>
                      {names.get(row.corporationId ?? "") ?? t("법인 미배정")}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
          {!assignment && !data.corporations.length && (
            <p className="orgMasterMessage">{t("등록된 법인이 없습니다.")}</p>
          )}
        </GridPanel>
        {assignment ? (
          <GridPanel title="부서 법인 소속 이력">
            {dept ? (
              <>
                <div className="orgMasterForm">
                  <strong>
                    {dept.code} / {dept.name}
                  </strong>
                  {data.history.map((h) => (
                    <div key={h.id}>
                      <strong>
                        {h.startsOn} / {names.get(h.corporationId)}
                      </strong>
                      <p>
                        {h.reason}
                        {h.cancelled ? " / " + t("예약 취소") : ""}
                      </p>
                      {h.id === dept.latestId && h.startsOn > data.today && (
                        <ActionButton
                          disabled={dirty || write.busy}
                          onClick={() => cancel(h.id)}
                        >
                          {t("예약 취소")}
                        </ActionButton>
                      )}
                    </div>
                  ))}
                </div>
                {data.corporations.length ? (
                  <form
                    key={dept.id}
                    className="orgMasterForm"
                    onChange={() => setDirty(true)}
                    onSubmit={submit}
                  >
                    <label className="orgMasterField">
                      {t("배정 법인")}
                      <select name="corporationId" defaultValue="" required>
                        <option value="">{t("법인 선택")}</option>
                        {data.corporations.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.code} / {c.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <TextField
                      type="date"
                      name="startsOn"
                      label="소속 시작일"
                      defaultValue={data.today}
                      min={dept.latestId ? data.today : undefined}
                      required
                    />
                    <TextField
                      name="reason"
                      label="배정 근거"
                      required
                      maxLength={200}
                    />
                    <ActionButton primary type="submit" disabled={write.busy}>
                      {t("소속 배정")}
                    </ActionButton>
                  </form>
                ) : (
                  <p className="orgMasterMessage">
                    {t("법인을 먼저 등록하세요.")}
                  </p>
                )}
              </>
            ) : (
              <p className="orgMasterMessage">
                {t("소속을 확인할 부서를 선택하세요.")}
              </p>
            )}
          </GridPanel>
        ) : (
          <GridPanel title={entity ? "법인 수정" : "법인 등록"}>
            <form
              key={entity?.id ?? "new"}
              className="orgMasterForm"
              onSubmit={submit}
              onChange={() => setDirty(true)}
            >
              <TextField
                label="법인 코드"
                name="code"
                required
                pattern={"[A-Z0-9_\\-]{1,20}"}
                maxLength={20}
                defaultValue={entity?.code}
                readOnly={Boolean(entity)}
              />
              <TextField
                label="법인명"
                name="name"
                required
                defaultValue={entity?.name}
                maxLength={120}
              />
              <TextField
                label="사업자등록번호 (선택)"
                name="businessNumber"
                inputMode="numeric"
                pattern="[0-9]{10}"
                maxLength={10}
                hint="하이픈 없이 숫자 10자리를 입력하세요."
                defaultValue={entity?.businessNumber ?? ""}
              />
              <ActionButton primary type="submit" disabled={write.busy}>
                {t("저장")}
              </ActionButton>
            </form>
          </GridPanel>
        )}
      </div>
    </>
  );
}
