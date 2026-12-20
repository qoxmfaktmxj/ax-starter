import parser from '@typescript-eslint/parser';
import plugin from '@typescript-eslint/eslint-plugin';
import reactHooks from 'eslint-plugin-react-hooks';

// 화면과 공통 UI. Next API 경로와 서버 코드는 Rust 이관에서 지워지므로 새 규칙을 걸지 않는다.
const ui = ['apps/web/app/**/*.{ts,tsx}', 'apps/web-portal/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}', 'packages/grid/**/*.{ts,tsx}'];
const api = ['apps/web/app/api/**'];

// 기존 위반은 eslint-suppressions.json에 고정한다. 고친 뒤에는 `pnpm lint --prune-suppressions`로 줄인다.
export default [{ ignores: ['**/.next/**', '**/node_modules/**', 'apps/web-portal/dist/**', 'apps/desktop/target/**', 'storybook-static/**'] }, {
  files: ['apps/**/*.{ts,tsx}', 'packages/**/*.{ts,tsx}', 'scripts/**/*.ts', 'tests/**/*.ts'],
  languageOptions: { parser, parserOptions: { ecmaFeatures: { jsx: true } } },
  plugins: { '@typescript-eslint': plugin, 'react-hooks': reactHooks },
  rules: {
    'no-eval': 'error',
    'no-implied-eval': 'error',
    '@typescript-eslint/no-explicit-any': 'error',
    '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
  },
}, {
  files: ui,
  ignores: api,
  rules: {
    // 확인과 사유 입력은 공통 대화상자를 쓴다.
    'no-alert': 'error',
    'react-hooks/rules-of-hooks': 'error',
    'react-hooks/exhaustive-deps': 'error',
    'max-lines': ['error', { max: 400, skipBlankLines: true, skipComments: true }],
  },
}, {
  files: ['apps/web/app/**/*.{ts,tsx}', 'apps/web-portal/**/*.{ts,tsx}'],
  ignores: api,
  rules: {
    'no-restricted-imports': ['error', { patterns: [{ regex: '^(\\.\\./)+packages/', message: '@/packages/... 경로를 쓴다.' }] }],
    // 401 처리와 오류 문구가 화면마다 달라지지 않게 한다.
    'no-restricted-globals': ['error', { name: 'fetch', message: 'packages/ui/request의 requestJson, postJson, useRemote를 쓴다.' }],
  },
}, {
  // story는 상태를 나란히 놓는 예시라 길이 제한을 두지 않는다.
  files: ['**/*.stories.tsx'],
  rules: { 'max-lines': 'off' },
}];
