"use client";
import { useEffect, useRef, useState } from "react";
import type { EmployeeRow } from "@/packages/contracts/employees";
import { requestJson } from "@/packages/ui/request";
import { keepEmployeeInput } from "./employee-http";

type FileInfo = {
  id: string;
  originalName: string;
  size: number;
  state: string;
  scanStatus: string;
};
export type EmployeeDetailData = {
  id: string;
  employee: EmployeeRow | null;
  files: FileInfo[];
};

export function useEmployeeDetail(
  detailId: string | undefined,
  refresh: number,
  setNotice: (text: string) => void,
  setError: (text: string) => void,
) {
  const [detail, setDetail] = useState<EmployeeDetailData | null>(null);
  const currentDetail = detail?.id === detailId ? detail : null;
  const currentEmployee = currentDetail?.employee;
  const [fileBusy, setFileBusy] = useState(false);
  const [detailRevision, setDetailRevision] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!detailId) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const url = `/api/employees/${detailId}`;
    void Promise.all([
      requestJson<EmployeeRow>(url, { signal }, keepEmployeeInput).catch(
        () => null,
      ),
      requestJson<{ rows: FileInfo[] }>(
        url + "/files",
        { signal },
        keepEmployeeInput,
      ).catch(() => ({ rows: [] })),
    ]).then(([row, data]) => {
      if (!signal.aborted) {
        setDetail({
          id: detailId,
          employee: row?.id === detailId ? row : null,
          files: data.rows ?? [],
        });
      }
    });
    return () => controller.abort();
  }, [detailId, refresh, detailRevision]);

  async function uploadFile() {
    const file = fileInput.current?.files?.[0];
    if (!file || !currentEmployee) return;
    setFileBusy(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const data = await requestJson<{ state: string }>(
        `/api/employees/${currentEmployee.id}/files`,
        { method: "POST", body },
        keepEmployeeInput,
      );
      setNotice(
        data.state === "AVAILABLE"
          ? "가상 테스트 파일 검사 면제로 업로드했습니다."
          : "파일을 격리했습니다. 검사 전에는 다운로드할 수 없습니다.",
      );
      setDetailRevision((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "업로드 실패");
    } finally {
      setFileBusy(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function deleteFile(id: string) {
    try {
      await requestJson(
        `/api/files/${id}`,
        { method: "DELETE" },
        keepEmployeeInput,
      );
      setNotice("첨부 삭제를 접수했습니다.");
      setDetailRevision((value) => value + 1);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "첨부 삭제에 실패했습니다",
      );
    }
  }

  return {
    currentDetail,
    setDetail,
    detailRevision,
    setDetailRevision,
    fileInput,
    fileBusy,
    uploadFile,
    deleteFile,
  };
}
