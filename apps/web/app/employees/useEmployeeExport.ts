"use client";
import { useEffect, useRef, useState } from "react";
import type { EmployeeQuery } from "@/packages/contracts/employees";
import { requestJson } from "@/packages/ui/request";
import type { OutputFormat } from "@/packages/ui/workspace/ExportActions";
import { clientUuid } from "../clientUuid";
import { jsonPost, keepEmployeeInput } from "./employee-http";

export type ExportInfo = {
  jobId: string;
  status: string;
  format: OutputFormat;
  snapshotAt?: string | null;
  errorCode?: string | null;
};

export function useEmployeeExport(
  query: EmployeeQuery,
  selectedIds: string[],
  setError: (text: string) => void,
) {
  const [exportJob, setExportJob] = useState<ExportInfo | null>(null);
  const [exportPending, setExportPending] = useState<{
    format: OutputFormat;
    selected: boolean;
  } | null>(null);
  const exportLock = useRef(false);
  const lastRequest = useRef({ payload: "", id: "" });
  const exportBusy =
    Boolean(exportPending) ||
    exportJob?.status === "PENDING" ||
    exportJob?.status === "RUNNING";

  useEffect(() => {
    if (
      !exportJob ||
      ["SUCCEEDED", "FAILED", "DENIED"].includes(exportJob.status)
    )
      return;
    const { jobId, format } = exportJob;
    const controller = new AbortController();
    const { signal } = controller;
    async function poll() {
      try {
        const data = await requestJson<ExportInfo>(
          `/api/exports/${jobId}`,
          { signal },
          keepEmployeeInput,
        );
        if (!signal.aborted) setExportJob({ ...data, jobId, format });
      } catch {
        if (signal.aborted) return;
        setError("출력 작업 상태를 확인하지 못했습니다. 다시 확인 중입니다.");
        timer = setTimeout(poll, 2000);
      }
    }
    let timer = setTimeout(poll, 2000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [exportJob, setError]);

  async function exportData(format: OutputFormat, selected = false) {
    if (
      exportLock.current ||
      exportJob?.status === "PENDING" ||
      exportJob?.status === "RUNNING"
    )
      return;
    exportLock.current = true;
    setExportPending({ format, selected });
    setError("");
    try {
      if (selected && selectedIds.some((id) => id.startsWith("new-")))
        throw new Error("저장된 사원만 선택 출력할 수 있습니다");
      const body = { format, ...(selected ? { selectedIds } : { query }) };
      const payload = JSON.stringify(body);
      // 응답을 잃은 요청을 다시 보낼 때 같은 번호를 써야 출력 작업이 두 번 생기지 않는다.
      if (lastRequest.current.payload !== payload)
        lastRequest.current = { payload, id: clientUuid() };
      const { status, data } = await jsonPost<{
        jobId: string;
        status: string;
        message?: string;
      }>("/api/exports", { requestId: lastRequest.current.id, ...body });
      if (status !== 202)
        throw new Error(data.message ?? "출력 요청이 거부됐습니다");
      lastRequest.current = { payload: "", id: "" };
      setExportJob({ jobId: data.jobId, status: data.status, format });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "출력 요청에 실패했습니다",
      );
    } finally {
      exportLock.current = false;
      setExportPending(null);
    }
  }

  return { exportJob, setExportJob, exportPending, exportBusy, exportData };
}
