import type { Preview } from "@storybook/react-vite";
import { brandLabels } from "@/packages/ui/appearance";
import { LanguageProvider } from "@/packages/ui/i18n/LanguageProvider";
import "@/packages/ui/base.css";
import "@/packages/ui/workspace/workspace.css";

const choice = (
  title: string,
  icon: "paintbrush" | "mirror" | "listunordered" | "globe",
  items: { value: string; title: string }[],
) => ({ toolbar: { title, icon, items, dynamicTitle: true } });

const preview: Preview = {
  // 포털의 화면 설정(브랜드, 명암, 표 밀도)과 언어를 도구 모음에서 바꾼다.
  globalTypes: {
    brand: choice(
      "브랜드",
      "paintbrush",
      Object.entries(brandLabels).map(([value, title]) => ({ value, title })),
    ),
    mode: choice("명암", "mirror", [
      { value: "light", title: "라이트" },
      { value: "dark", title: "다크" },
    ]),
    density: choice("표 밀도", "listunordered", [
      { value: "compact", title: "촘촘하게" },
      { value: "default", title: "보통" },
    ]),
    language: choice("언어", "globe", [
      { value: "ko", title: "한국어" },
      { value: "en", title: "English" },
    ]),
  },
  initialGlobals: {
    brand: "isu",
    mode: "light",
    density: "compact",
    language: "ko",
  },
  decorators: [
    (Story, { globals }) => {
      const html = document.documentElement;
      html.lang = globals.language;
      // 포털의 main.tsx와 같은 속성을 쓴다. surface는 셸 없이 업무 화면 값을 켠다.
      Object.assign(html.dataset, {
        surface: "workspace",
        theme: globals.brand,
        mode: globals.mode,
        agThemeMode: globals.mode,
        density: globals.density,
      });
      return (
        <LanguageProvider key={globals.language} initial={globals.language}>
          <Story />
        </LanguageProvider>
      );
    },
  ],
  parameters: {
    layout: "padded",
    backgrounds: { disable: true },
    controls: { expanded: true },
    options: {
      storySort: {
        order: ["기초 규칙", "컴포넌트", "업무 패턴", "화면 템플릿"],
      },
    },
  },
};

export default preview;
