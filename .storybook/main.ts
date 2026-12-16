import { fileURLToPath } from "node:url";
import type { StorybookConfig } from "@storybook/react-vite";

const config: StorybookConfig = {
  stories: ["../packages/**/*.stories.tsx"],
  addons: ["@storybook/addon-a11y"],
  framework: "@storybook/react-vite",
  // 글꼴과 ISU 심볼은 포털과 같은 폴더에서 읽는다. 외부 CDN은 쓰지 않는다.
  staticDirs: ["../apps/web/public"],
  // 사용 통계, 오류 보고, 새 소식 조회를 모두 끈다. 실행 스크립트도 --disable-telemetry를 준다.
  core: {
    disableTelemetry: true,
    enableCrashReports: false,
    disableWhatsNewNotifications: true,
  },
  typescript: { reactDocgen: false },
  viteFinal: (vite) => ({
    ...vite,
    // 검사 결과 파일(output)이 쌓일 때 화면이 다시 열리지 않게 한다.
    server: {
      ...vite.server,
      watch: { ...vite.server?.watch, ignored: ["**/output/**"] },
    },
    resolve: {
      ...vite.resolve,
      alias: {
        ...vite.resolve?.alias,
        "@": fileURLToPath(new URL("..", import.meta.url)),
      },
    },
  }),
};

export default config;
