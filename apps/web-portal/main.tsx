import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import {
  createBrowserRouter,
  RouterProvider,
  Route,
  Routes,
  useLocation,
} from "react-router-dom";
import {
  LanguageProvider,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { languageCookie, readLanguage } from "@/packages/ui/i18n/language";
import { appearanceCookie, readAppearance } from "@/packages/ui/appearance";
import { BRAND_NAME } from "@/packages/core/brand";
import "@/packages/ui/base.css";
import {
  PortalWorkspace,
  WorkspaceRoute,
  workspacePageKey,
} from "./WorkspaceRoute";
import { WorkspacePending } from "@/packages/ui/workspace/WorkspaceAccess";
import { setWorkspaceNavigation } from "../web/app/leaveWorkspace";

import { ChatSession } from "./chat/live";
const routes = {
  "/org-master": lazy(() => import("../web/app/org-master/page")),
  "/personnel": lazy(() => import("../web/app/personnel/page")),
  "/maintenance": lazy(() => import("../web/app/maintenance/page")),
  "/retirement": lazy(() => import("../web/app/retirement/page")),
  "/severance": lazy(() => import("../web/app/severance/page")),
  "/subcontract": lazy(() => import("../web/app/subcontract/page")),

  "/projects": lazy(() => import("../web/app/projects/page")),
  "/performance": lazy(() => import("../web/app/performance/page")),
  "/recruiting": lazy(() => import("../web/app/recruiting/page")),

  "/hr-register": lazy(() => import("../web/app/hr-register/page")),
  "/benefits": lazy(() => import("../web/app/benefits/page")),
  "/payroll": lazy(() => import("../web/app/payroll/page")),
  "/pay-profiles": lazy(() => import("../web/app/pay-profiles/page")),
  "/leave": lazy(() => import("../web/app/leave/page")),
  "/leave-accrual": lazy(() => import("../web/app/leave-accrual/page")),
  "/leave-promotion": lazy(() => import("../web/app/leave-promotion/page")),
  "/work-regimes": lazy(() => import("../web/app/work-regimes/page")),
  "/lot-trace": lazy(() => import("../web/app/lot-trace/page")),
  "/nonconformance": lazy(() => import("../web/app/nonconformance/page")),
  "/training": lazy(() => import("../web/app/training/page")),
  "/finance": lazy(() => import("../web/app/finance/page")),
  "/manufacturing": lazy(() => import("../web/app/manufacturing/page")),
  "/mes": lazy(() => import("../web/app/mes/page")),
  "/mes-master": lazy(() => import("../web/app/mes-master/page")),
  "/mes-terminal": lazy(() => import("../web/app/mes-terminal/page")),
  "/inventory-valuation": lazy(
    () => import("../web/app/inventory-valuation/page"),
  ),
  "/sales": lazy(() => import("../web/app/sales/page")),
  "/sales-tax-invoices": lazy(
    () => import("../web/app/sales-tax-invoices/page"),
  ),
  "/assets": lazy(() => import("../web/app/assets/page")),

  "/chat": lazy(() => import("./chat/Chat")),
  "/": lazy(() => import("./Home")),
  "/my-profile": lazy(() => import("./Profile")),
  "/desktop-link": lazy(() => import("./DeviceConsent")),
  "/employees": lazy(() => import("../web/app/employees/page")),
  "/purchase-receipts": lazy(() => import("../web/app/purchase-receipts/page")),
  "/purchase-orders": lazy(() => import("../web/app/purchase-orders/page")),
  "/purchase-rfqs": lazy(() => import("../web/app/purchase-rfqs/page")),
  "/purchase-returns": lazy(() => import("../web/app/purchase-returns/page")),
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
  const location = useLocation();
  const { pathname } = location;
  const standalone = pathname === "/login" || pathname === "/desktop-link";
  const content = (
    <Suspense
      key={workspacePageKey(location)}
      fallback={
        standalone ? (
          <main className="workspaceAuth">
            <p role="status">{t("불러오는 중입니다.")}</p>
          </main>
        ) : (
          <WorkspacePending />
        )
      }
    >
      <Routes>
        {Object.entries(routes).map(([path, Page]) => (
          <Route
            key={path}
            path={path}
            element={
              standalone || path === "/" || path === "/my-profile" ? (
                <Page />
              ) : (
                <WorkspaceRoute>
                  <Page />
                </WorkspaceRoute>
              )
            }
          />
        ))}
      </Routes>
    </Suspense>
  );
  return (
    <ChatSession>
      {standalone ? content : <PortalWorkspace>{content}</PortalWorkspace>}
    </ChatSession>
  );
}

const router = createBrowserRouter([{ path: "*", element: <Portal /> }]);
setWorkspaceNavigation((href) => {
  const url = new URL(href, location.href);
  if (
    url.origin !== location.origin ||
    !Object.hasOwn(routes, url.pathname) ||
    url.pathname === "/login" ||
    url.pathname === "/desktop-link"
  )
    return false;
  void router.navigate(url.pathname + url.search + url.hash, {
    state: { approved: true },
  });
  return true;
});

const language = readLanguage(preference(languageCookie));
const appearance = readAppearance(preference(appearanceCookie));
const html = document.documentElement;
html.lang = language;
Object.assign(html.dataset, appearance, { agThemeMode: appearance.mode });
document.title = BRAND_NAME + (language === "ko" ? " 그룹웨어" : " Groupware");
createRoot(document.getElementById("root")!).render(
  <LanguageProvider initial={language}>
    <RouterProvider router={router} />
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
