import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LanguageProvider } from "../../packages/ui/i18n/LanguageProvider";
import { CheckboxField } from "../../packages/ui/workspace/CheckboxField";
import { Notice } from "../../packages/ui/workspace/Notice";
import { SelectField } from "../../packages/ui/workspace/SelectField";

const html = (element: ReactElement) =>
  renderToStaticMarkup(
    createElement(LanguageProvider, { initial: "ko", children: element }),
  );

describe("CheckboxField", () => {
  it("레이블이 체크박스를 감싸고 둘 다 공통 입력 표시를 가진다", () => {
    const markup = html(
      createElement(CheckboxField, {
        label: "휴직자 포함",
        name: "leave",
        defaultChecked: true,
      }),
    );
    expect(markup).toBe(
      '<label class="workCheck" data-ui=""><input data-ui="" type="checkbox" name="leave" checked=""/>휴직자 포함</label>',
    );
  });

  it("type을 바꿀 수 없고 비활성을 전달한다", () => {
    const markup = html(
      createElement(CheckboxField, {
        label: "마감",
        disabled: true,
        // @ts-expect-error type은 props에 없다
        type: "text",
      }),
    );
    expect(markup).toContain('type="checkbox"');
    expect(markup).toContain('disabled=""');
  });
});

describe("Notice", () => {
  it("오류는 바로 읽히는 alert다", () => {
    expect(
      html(createElement(Notice, { tone: "error" }, "저장하지 못했습니다.")),
    ).toBe(
      '<p class="workNotice" data-tone="error" role="alert">저장하지 못했습니다.</p>',
    );
  });

  it("성공과 진행 안내는 status다", () => {
    expect(
      html(createElement(Notice, { tone: "success" }, "저장했습니다.")),
    ).toContain('data-tone="success" role="status"');
    expect(html(createElement(Notice, null, "불러오는 중입니다."))).toContain(
      'data-tone="info" role="status"',
    );
  });

  it("내용이 없으면 그리지 않는다", () => {
    expect(html(createElement(Notice, { tone: "error" }, ""))).toBe("");
    expect(html(createElement(Notice, { tone: "error" }, undefined))).toBe("");
  });
});

describe("SelectField", () => {
  const options = [
    { id: "a", label: "본사" },
    { id: "b", label: "공장" },
  ];

  it("레이블과 선택 상자를 연결하고 빈 선택을 막는다", () => {
    const markup = html(
      createElement(SelectField, { label: "조직", name: "org", options }),
    );
    const id = /<select id="([^"]+)"/.exec(markup)?.[1];
    expect(id).toBeTruthy();
    expect(markup).toContain(`<label for="${id}" class="workField">조직`);
    expect(markup).toContain('name="org" required=""');
    expect(markup).toContain('<option value="" disabled="" selected="">선택');
  });

  it("optional을 주면 그 문구로 빈 값을 고를 수 있다", () => {
    const markup = html(
      createElement(SelectField, { label: "조직", options, optional: "전체" }),
    );
    expect(markup).not.toContain("required");
    expect(markup).toContain('<option value="" selected="">전체</option>');
  });
});
