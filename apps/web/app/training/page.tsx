"use client";

import { useState, type FormEvent } from "react";
import type {
  TrainingCourse,
  TrainingOffering,
  TrainingWorkspace,
} from "@/packages/contracts/training";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { leaveWorkspace } from "../leaveWorkspace";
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
import { useWorkspaceUser } from "../useWorkspaceUser";
import "../benefits/benefits.css";
import { RequiredTraining } from "./RequiredTraining";

type Mode = "applications" | "courses" | "offerings" | "requirements";
const titles = {
  applications: "교육 신청과 이력",
  courses: "교육 과정 관리",
  offerings: "교육 회차 관리",
  requirements: "필수교육",
};
const codePattern = "[A-Z0-9_\\-]{1,20}";

function CourseForm({
  course,
  done,
}: {
  course?: TrainingCourse;
  done: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [dirty, setDirty] = useState(false);
  usePurchaseDraft({ dirty, busy: mutation.busy });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void mutation.run(async () => {
      await mutation.send("/api/training/courses", {
        id: course?.id ?? null,
        rowVersion: course?.rowVersion ?? null,
        code: fields.get("code"),
        name: fields.get("name"),
        active: fields.get("active") === "on",
      });
      done();
    });
  }
  return (
    <GridPanel title={course ? "교육 과정 수정" : "교육 과정 등록"}>
      <form
        className="benefitForm"
        onSubmit={submit}
        onChange={() => setDirty(true)}
      >
        <TextField
          label="과정 코드"
          required
          name="code"
          maxLength={20}
          pattern={codePattern}
          defaultValue={course?.code}
          readOnly={Boolean(course)}
        />
        <TextField
          label="과정명"
          required
          name="name"
          maxLength={100}
          defaultValue={course?.name}
        />
        <label className="benefitCheck">
          <input
            name="active"
            type="checkbox"
            defaultChecked={course?.active ?? true}
          />
          {t("사용")}
        </label>
        {mutation.error && (
          <p className="inboxError" role="alert">
            {t(mutation.error)}
          </p>
        )}
        <ActionButton
          primary
          type="submit"
          pending={mutation.busy}
          pendingLabel={t("저장 중")}
        >
          {t("저장")}
        </ActionButton>
      </form>
    </GridPanel>
  );
}

const dates = {
  enrollFrom: "모집 시작일",
  enrollThrough: "모집 종료일",
  startsOn: "교육 시작일",
  endsOn: "교육 종료일",
} as const;

function OfferingForm({
  offering,
  data,
  done,
}: {
  offering?: TrainingOffering;
  data: TrainingWorkspace;
  done: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [dirty, setDirty] = useState(false);
  usePurchaseDraft({ dirty, busy: mutation.busy });
  const courseOptions = data.courses.filter(
    (course) => course.active || course.id === offering?.courseId,
  );
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void mutation.run(async () => {
      await mutation.send("/api/training/offerings", {
        id: offering?.id ?? null,
        rowVersion: offering?.rowVersion ?? null,
        code: fields.get("code"),
        courseId: offering?.courseId ?? fields.get("courseId"),
        capacity: Number(fields.get("capacity")),
        open: fields.get("open") === "on",
        ...Object.fromEntries(
          Object.keys(dates).map((key) => [key, fields.get(key)]),
        ),
      });
      done();
    });
  }
  return (
    <GridPanel title={offering ? "교육 회차 수정" : "교육 회차 개설"}>
      {courseOptions.length ? (
        <form
          className="benefitForm"
          onSubmit={submit}
          onChange={() => setDirty(true)}
        >
          <label className="benefitControl">
            {t("교육 과정")}
            <select
              name="courseId"
              required
              disabled={Boolean(offering)}
              defaultValue={offering?.courseId ?? ""}
            >
              <option value="">{t("교육 과정 선택")}</option>
              {courseOptions.map((course) => (
                <option key={course.id} value={course.id}>
                  {course.code} / {course.name}
                </option>
              ))}
            </select>
          </label>
          <TextField
            label="회차 코드"
            name="code"
            required
            pattern={codePattern}
            maxLength={20}
            defaultValue={offering?.code}
            readOnly={Boolean(offering)}
          />
          {(Object.keys(dates) as (keyof typeof dates)[]).map((key) => (
            <TextField
              key={key}
              label={dates[key]}
              name={key}
              required
              type="date"
              defaultValue={
                offering?.[key] ??
                (key === "enrollFrom" ? data.today : undefined)
              }
            />
          ))}
          <TextField
            label="정원"
            name="capacity"
            required
            type="number"
            min={Math.max(offering?.reserved ?? 0, 1)}
            max={10000}
            step={1}
            defaultValue={offering?.capacity}
          />
          <label className="benefitCheck">
            <input
              name="open"
              type="checkbox"
              defaultChecked={offering?.open ?? false}
            />
            {t("신청 접수")}
          </label>
          {mutation.error && (
            <p className="inboxError" role="alert">
              {t(mutation.error)}
            </p>
          )}
          <ActionButton
            primary
            type="submit"
            pending={mutation.busy}
            pendingLabel={t("저장 중")}
          >
            {t("저장")}
          </ActionButton>
        </form>
      ) : (
        <p className="benefitHint">
          {t("사용 중인 교육 과정을 먼저 등록하세요.")}
        </p>
      )}
    </GridPanel>
  );
}

function OfferingView({ row }: { row: TrainingOffering }) {
  const { t } = useLanguage();
  return (
    <>
      <strong>
        {row.code} / {row.courseName}
      </strong>
      <span>
        {t("예정 인원/정원")} {row.reserved} / {row.capacity}
      </span>
      <span>
        {t("교육 일정")} {row.startsOn} ~ {row.endsOn}
      </span>
      <span>
        {t("모집 기간")} {row.enrollFrom} ~ {row.enrollThrough}
      </span>
    </>
  );
}

function Training() {
  const { t, dateFormat } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const navigate = usePurchaseNavigation();
  const remote = useRemote<TrainingWorkspace>("/api/training", unauthorized);
  const [mode, setMode] = useState<Mode>("applications");
  const [selected, select] = useState("");
  const [notice, setNotice] = useState("");
  const { data } = remote;
  if (!data) return <FetchState {...remote} />;
  const course = data.courses.find((item) => item.id === selected);
  const offering = data.offerings.find((item) => item.id === selected);
  const modes: Mode[] = data.canManage
    ? ["applications", "courses", "offerings", "requirements"]
    : ["applications", "requirements"];
  const choose = (id: string) => {
    if (id !== selected)
      navigate(() => {
        select(id);
        setNotice("");
      });
  };
  function saved(message: string) {
    select("");
    setNotice(message);
    remote.reload();
  }
  return (
    <>
      <div className="inboxActions benefitViews">
        {modes.map((key) => (
          <ActionButton
            key={key}
            primary={mode === key}
            aria-pressed={mode === key}
            onClick={() => {
              if (mode !== key)
                navigate(() => {
                  setMode(key);
                  select("");
                  setNotice("");
                });
            }}
          >
            {t(titles[key])}
          </ActionButton>
        ))}
        <ActionButton
          onClick={() =>
            navigate(() => {
              select("");
              setNotice("");
              remote.reload();
            })
          }
        >
          {t("새로고침")}
        </ActionButton>
      </div>
      {notice && (
        <p role="status" className="inboxNotice">
          {t(notice)}
        </p>
      )}
      {mode === "requirements" ? (
        <RequiredTraining data={data} />
      ) : mode === "courses" && data.canManage ? (
        <div className="benefitColumns">
          <GridPanel title="교육 과정">
            <div className="benefitPaging">
              <ActionButton aria-pressed={!selected} onClick={() => choose("")}>
                {t("새 과정")}
              </ActionButton>
            </div>
            {data.courses.length ? (
              <ul className="inboxRows benefitRows">
                {data.courses.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      aria-pressed={selected === item.id}
                      onClick={() => choose(item.id)}
                    >
                      <strong>
                        {item.code} / {item.name}
                      </strong>
                      <span>{t(item.active ? "사용" : "사용 중지")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="benefitHint">{t("등록한 교육 과정이 없습니다.")}</p>
            )}
          </GridPanel>
          <CourseForm
            key={course?.id ?? "new"}
            course={course}
            done={() => saved("교육 과정을 저장했습니다.")}
          />
        </div>
      ) : mode === "offerings" && data.canManage ? (
        <div className="benefitColumns">
          <GridPanel title="교육 회차">
            <div className="benefitPaging">
              <ActionButton aria-pressed={!selected} onClick={() => choose("")}>
                {t("새 회차")}
              </ActionButton>
            </div>
            {data.offerings.length ? (
              <ul className="inboxRows benefitRows">
                {data.offerings.map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      aria-pressed={selected === row.id}
                      onClick={() => choose(row.id)}
                    >
                      <OfferingView row={row} />
                      <span>{t(row.available ? "모집 중" : "접수 불가")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="benefitHint">{t("개설한 교육 회차가 없습니다.")}</p>
            )}
          </GridPanel>
          <OfferingForm
            key={offering?.id ?? "new"}
            data={data}
            offering={offering}
            done={() => saved("교육 회차를 저장했습니다.")}
          />
        </div>
      ) : (
        <div className="benefitColumns">
          <GridPanel title="모집 중인 교육">
            {data.offerings.some((item) => item.available) ? (
              <ul className="inboxRows">
                {data.offerings
                  .filter((item) => item.available)
                  .map((row) => (
                    <li key={row.id} className="benefitForm">
                      <OfferingView row={row} />
                      {data.canApply && (
                        <ActionButton
                          onClick={() =>
                            navigate(() =>
                              leaveWorkspace(
                                "/my-requests?new=1&course=" +
                                  row.educationCourseId,
                              ),
                            )
                          }
                        >
                          {t("신청서 작성")}
                        </ActionButton>
                      )}
                    </li>
                  ))}
              </ul>
            ) : (
              <p className="benefitHint">{t("모집 중인 교육이 없습니다.")}</p>
            )}
          </GridPanel>
          <GridPanel title="수강 승인 이력">
            {data.history.length ? (
              <ul className="inboxRows">
                {data.history.map((row) => (
                  <li key={row.id} className="benefitForm">
                    <a href={"/approvals?box=mine&id=" + row.id}>
                      {row.courseCode} / {row.courseName}
                    </a>
                    <time dateTime={row.approvedAt}>
                      {dateFormat.format(new Date(row.approvedAt))}
                    </time>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="benefitHint">{t("승인된 교육 신청이 없습니다.")}</p>
            )}
          </GridPanel>
        </div>
      )}
    </>
  );
}

export default function Page() {
  const { me } = useWorkspaceUser();
  const permission = me?.permissions.includes("training.manage")
    ? "training.manage"
    : "training.self";
  return (
    <PurchaseShell
      title="교육 관리"
      currentHref="/training"
      permission={permission}
    >
      <Training />
    </PurchaseShell>
  );
}
