import { defineConfig } from 'vitest/config';

// Tests import workspace packages by name; node_modules links them to the built
// `dist/`, exactly as `node --test` did, so a run needs the same prebuild.
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'apps/**/tests/**/*.test.ts',
      'packages/**/tests/**/*.test.ts',
      'plugins/**/tests/**/*.test.ts',
    ],
  },
});
