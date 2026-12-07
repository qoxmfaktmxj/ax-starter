"use client";
import { useLanguage } from "../i18n/LanguageProvider";

import { LanguageSelect } from "../i18n/LanguageProvider";
import { Dialog } from "@base-ui/react/dialog";
import { useState } from "react";
import {
  appearanceCookie,
  brandLabels,
  readAppearance,
  type Appearance,
} from "../appearance";
import { WorkspaceIcon } from "./WorkspaceIcon";

import type { MenuLayout } from "./Workspace";
export function AppearanceSettings({
  layout,
  onLayoutChange,
}: {
  layout: MenuLayout;
  onLayoutChange?: (value: MenuLayout) => void;
}) {
  const { t } = useLanguage();
  const [choice, setChoice] = useState<Appearance>(() => readAppearance());
  const [temporary, setTemporary] = useState(false);

  function apply(next: Appearance) {
    const root = document.documentElement;
    root.dataset.theme = next.theme;
    root.dataset.mode = next.mode;
    root.dataset.agThemeMode = next.mode;
    root.dataset.density = next.density;
    setChoice(next);
    const pair = `${appearanceCookie}=${next.theme}.${next.mode}.${next.density}`;
    try {
      document.cookie =
        pair +
        "; Path=/; Max-Age=31536000; SameSite=Lax" +
        (location.protocol === "https:" ? "; Secure" : "");
      setTemporary(!document.cookie.split("; ").includes(pair));
    } catch {
      setTemporary(true);
    }
  }

  return (
    <Dialog.Root
      onOpenChange={(open) => {
        if (open) {
          const { theme, mode, density } = document.documentElement.dataset;
          setChoice(readAppearance(`${theme}.${mode}.${density}`));
        }
      }}
    >
      <Dialog.Trigger aria-label={t("화면 설정")} title={t("화면 설정")}>
        <WorkspaceIcon name="appearance" />
        <span>{t("화면 설정")}</span>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="workspaceModalBackdrop" />
        <Dialog.Popup className="workspaceModalPopup appearanceSettings">
          <Dialog.Title>{t("화면 설정")}</Dialog.Title>
          <Dialog.Description>
            {t("선택한 설정은 이 브라우저에 저장됩니다.")}
          </Dialog.Description>
          <LanguageSelect />
          {onLayoutChange && (
            <fieldset>
              <legend>{t("메뉴 배치")}</legend>
              {(["side", "top"] as const).map((value) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="menu-layout"
                    checked={layout === value}
                    onChange={() => onLayoutChange(value)}
                  />
                  {t(value === "side" ? "왼쪽 메뉴" : "상단 메뉴")}
                </label>
              ))}
            </fieldset>
          )}
          <fieldset className="brandChoices">
            <legend>{t("브랜드 색상")}</legend>
            {(Object.keys(brandLabels) as Appearance["theme"][]).map(
              (theme) => (
                <label key={theme}>
                  <input
                    type="radio"
                    name="brand"
                    className="brandSwatch"
                    data-brand={theme}
                    checked={choice.theme === theme}
                    onChange={() => apply({ ...choice, theme })}
                  />
                  {t(brandLabels[theme])}
                </label>
              ),
            )}
          </fieldset>
          <p className="brandHelp">
            {t("주요 버튼, 현재 메뉴, 선택한 탭과 표 머리글에 적용됩니다.")}
          </p>
          <fieldset>
            <legend>{t("화면 모드")}</legend>
            {(["light", "dark"] as const).map((mode) => (
              <label key={mode}>
                <input
                  type="radio"
                  name="mode"
                  checked={choice.mode === mode}
                  onChange={() => apply({ ...choice, mode })}
                />
                {mode === "light" ? t("라이트") : t("다크")}
              </label>
            ))}
          </fieldset>
          <fieldset>
            <legend>{t("표 밀도")}</legend>
            {(["compact", "default"] as const).map((density) => (
              <label key={density}>
                <input
                  type="radio"
                  name="density"
                  checked={choice.density === density}
                  onChange={() => apply({ ...choice, density })}
                />
                {density === "default" ? t("보통") : t("촘촘하게")}
              </label>
            ))}
          </fieldset>
          {temporary && (
            <p role="status">
              {t("쿠키를 저장할 수 없어 현재 화면에만 적용했습니다.")}
            </p>
          )}
          <div className="workspaceModalActions">
            <Dialog.Close>{t("닫기")}</Dialog.Close>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
