import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/shared/src/**/*.test.ts',
      'server/test/**/*.test.ts',
      'mobile/src/**/*.test.ts',
      'desktop/src/**/*.test.ts',
    ],
    environment: 'node',
  },
});
