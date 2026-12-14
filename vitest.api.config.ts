import { defineConfig } from 'vitest/config';

// Caddy 앞에서 HTTP로만 시험한다. 파일 순서대로 한 번에 하나씩 돌려 기록 순서를 고정한다.
export default defineConfig({
  test: {
    include: ['tests/api/**/*.test.ts'],
    testTimeout: 30000,
    fileParallelism: false,
  },
});
