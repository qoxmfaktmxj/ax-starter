import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import {
  LanguageProvider,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { languageCookie, readLanguage } from "@/packages/ui/i18n/language";
import { appearanceCookie, readAppearance } from "@/packages/ui/appearance";
import { BRAND_NAME } from "@/packages/core/brand";
import "@/packages/ui/base.css";

import { ChatSession } from "./chat/live";
const routes = {
  "/chat": lazy(() => import("./chat/Chat")),
  "/": lazy(() => import("./Home")),
  "/my-profile": lazy(() => import("./Profile")),
  "/desktop-link": lazy(() => import("./DeviceConsent")),
  "/employees": lazy(() => import("../web/app/employees/page")),
  "/purchase-receipts": lazy(() => import("../web/app/purchase-receipts/page")),
  "/purchase-orders": lazy(() => import("../web/app/purchase-orders/page")),
  "/purchasing": lazy(() => import("../web/app/purchasing/page")),
  "/my-requests": lazy(() => import("../web/app/my-requests/page")),
  "/approvals": lazy(() => import("../web/app/approvals/page")),
  "/approval-policies": lazy(() => import("../web/app/approval-policies/page")),
  "/mail": lazy(() => import("../web/app/mail/page")),
  "/audit": lazy(() => import("../web/app/audit/page")),
  "/organization": lazy(() => import("../web/app/organization/page")),
  "/design-system": lazy(() => import("../web/app/design-system/page")),
  "/login": lazy(async () => {
    const { default: LoginScreen } =
      await import("../web/app/login/LoginScreen");
    return {
      default: () => <LoginScreen desktop={"__AX_WINDOWS__" in window} />,
    };
  }),
};

function preference(name: string) {
  return document.cookie
    .split("; ")
    .find((pair) => pair.startsWith(name + "="))
    ?.slice(name.length + 1);
}

function Portal() {
  const { t } = useLanguage();
  return (
    <BrowserRouter>
      <ChatSession>
        <Suspense fallback={<p role="status">{t("불러오는 중")}</p>}>
          <Routes>
            {Object.entries(routes).map(([path, Page]) => (
              <Route key={path} path={path} element={<Page />} />
            ))}
          </Routes>
        </Suspense>
      </ChatSession>
    </BrowserRouter>
  );
}

const language = readLanguage(preference(languageCookie));
const appearance = readAppearance(preference(appearanceCookie));
const html = document.documentElement;
html.lang = language;
Object.assign(html.dataset, appearance, { agThemeMode: appearance.mode });
document.title = BRAND_NAME + (language === "ko" ? " 그룹웨어" : " Groupware");
createRoot(document.getElementById("root")!).render(
  <LanguageProvider initial={language}>
    <Portal />
  </LanguageProvider>,
);

if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (
      event.source !== navigator.serviceWorker.controller ||
      event.data?.type !== "ax-open-room" ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(event.data.room)
    )
      return;
    location.assign("/chat?room=" + event.data.room);
  });
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}
