import { defineConfig } from 'vitest/config';

// Caddy 앞에서 HTTP로만 시험한다. 파일 순서대로 한 번에 하나씩 돌려 기록 순서를 고정한다.
export default defineConfig({
  test: {
    include: ['tests/api/**/*.test.ts'],
    // api.as는 로그인 429에 x-retry-after(최대 61초)를 기다려 최대 2회 다시 보낸다. 그 대기가 들어가게 잡는다.
    testTimeout: 150000,
    hookTimeout: 150000,
    fileParallelism: false,
  },
});
