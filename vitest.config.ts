import { configDefaults, defineConfig } from 'vitest/config';

// .claude/worktrees에는 다른 작업의 시험 사본이 있다.
export default defineConfig({ test: { testTimeout: 30000, exclude: [...configDefaults.exclude, '.claude/**'] } });
