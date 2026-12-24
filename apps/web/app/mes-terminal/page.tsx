"use client";

import { useRef, useState } from "react";
import type { MesTerminal } from "@/packages/contracts/mes";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { Notice } from "@/packages/ui/workspace/Notice";
import { FetchState, PageShell } from "../PageShell";
import { useLive } from "../useLive";
import { JobList, inOrder } from "./JobList";
import { JobPanel } from "./JobPanel";
import { StationBar, type Station } from "./StationBar";
import "@/packages/ui/workspace/forms.css";
import "./mes-terminal.css";

const everywhere: Station = { orgId: "", workCenterId: "", equipmentId: "" };

// 단말마다 자기 작업장과 설비로 열리도록 주소에 남긴다.
function readStation(): Station {
  const query = new URLSearchParams(window.location.search);
  return {
    orgId: query.get("orgId") ?? "",
    workCenterId: query.get("workCenterId") ?? "",
    equipmentId: query.get("equipmentId") ?? "",
  };
}

function Terminal() {
  const { t } = useLanguage();
  const [station, setStation] = useState(readStation);
  const [worker, setWorker] = useState("");
  const [jobId, setJobId] = useState("");
  const [notice, setNotice] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const query = new URLSearchParams();
  if (station.orgId) query.set("orgId", station.orgId);
  if (station.workCenterId) query.set("workCenterId", station.workCenterId);
  const live = useLive<MesTerminal>("/api/mes/terminal?" + query, 15);
  const { data, last } = live;

  function move(next: Station) {
    setStation(next);
    setJobId("");
    setNotice("");
    const url = new URL(window.location.href);
    for (const [key, id] of Object.entries(next)) {
      if (id) url.searchParams.set(key, id);
      else url.searchParams.delete(key);
    }
    window.history.replaceState(window.history.state, "", url);
  }
  function open(id: string) {
    setJobId(id);
    setNotice("");
  }
  /** 로트 번호나 작업지시 코드로 이 작업장의 작업을 연다. 끝나지 않은 공정이 먼저다. */
  function scan(code: string) {
    const found = jobs.find((job) =>
      [job.order.lotCode, job.order.code].some(
        (value) => value.toLowerCase() === code.toLowerCase(),
      ),
    );
    if (!found) return false;
    open(found.id);
    // 작업이 바뀐 화면이 그려진 뒤 제목으로 옮겨 다음 Tab이 첫 버튼에 닿게 한다.
    requestAnimationFrame(() =>
      heading.current?.focus({ preventScroll: true }),
    );
    return true;
  }

  if (!last)
    return (
      <FetchState
        error={live.error}
        reload={() => {
          move(everywhere);
          live.reload();
        }}
      />
    );
  const jobs = inOrder(data?.operations ?? []);
  const equipment = data?.equipment ?? [];
  const machine =
    equipment.find((row) => row.id === station.equipmentId) ??
    (equipment.length === 1 ? equipment[0] : undefined);
  const chosen = jobs.find((row) => row.id === jobId);
  const job =
    chosen ?? jobs.find((row) => row.id === machine?.operationId) ?? jobs[0];
  return (
    <section className="mesTerminal" data-view={chosen ? "job" : "list"}>
      <StationBar
        last={last}
        station={station}
        machine={machine}
        equipment={equipment}
        move={move}
        worker={worker}
        setWorker={setWorker}
        scan={scan}
      />
      {live.error && <FetchState {...live} />}
      <Notice tone="success">{notice}</Notice>
      <Notice>
        {data &&
          jobId &&
          !chosen &&
          t(
            "보던 작업이 목록에서 빠졌습니다. 입고를 마쳤거나 배포를 취소한 작업입니다.",
          )}
      </Notice>
      {!last.workCenters.length ? (
        <p role="status">
          {t(
            "등록된 작업장이 없습니다. 재고/생산의 기준정보에서 작업장을 먼저 등록하세요.",
          )}
        </p>
      ) : !data ? (
        <FetchState reload={live.reload} />
      ) : !job ? (
        <p role="status">{t("이 작업장에 배포한 작업이 없습니다.")}</p>
      ) : (
        <div className="mesTerminalColumns">
          <JobList jobs={jobs} selected={job.id} open={open} />
          <JobPanel
            key={job.id}
            job={job}
            data={data}
            at={live.at}
            machine={machine}
            worker={worker}
            heading={heading}
            back={() => open("")}
            // 명령을 시작한 작업을 고정한다. 다른 단말이 목록 순서를 바꿔도 화면과 입력이 남는다.
            begin={() => open(job.id)}
            settled={live.reload}
            done={setNotice}
          />
        </div>
      )}
    </section>
  );
}

export default function Page() {
  return (
    <PageShell
      title="작업 현장"
      currentHref="/mes-terminal"
      permission="mes.execute"
    >
      <Terminal />
    </PageShell>
  );
}
