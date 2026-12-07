import { defineConfig } from 'vitest/config';

/** Fixed fast-check seed for the domain property tests (also in vitest.unit.config.ts). */
const FAST_CHECK_SETUP = 'test/helpers/fast-check-setup.ts';

export default defineConfig({
  test: {
    retry: 0,
    restoreMocks: true,
    projects: [
      { extends: true, test: { name: 'unit', include: ['src/**/*.test.ts'], setupFiles: [FAST_CHECK_SETUP] } },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/**/*.test.ts'],
          exclude: ['test/e2e/**'],
          globalSetup: ['test/helpers/global-setup.ts'],
          // The run's log capture (R-LOG-02), before each test file and whatever the file imports: every request
          // that a test sends to a Fastify app with `inject` goes to its registry, also in a file without a logger.
          setupFiles: ['test/helpers/log-capture.ts'],
          // Real Argon2id (64 MiB) and PostgreSQL work runs in parallel across files; 5 s timed out once under load.
          testTimeout: 20_000,
          // Hooks create and drop a database per file under the same load: an afterAll ran over the 10 s default once
          // (2026-10-29, scheduler.test.ts, after all its tests had passed).
          hookTimeout: 20_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // The process entry files are three-line wrappers around tested src/main modules; they are exercised by the
      // end-to-end smoke test against the built container image (test/e2e).
      exclude: [
        'src/**/*.test.ts',
        'src/server.ts',
        'src/worker.ts',
        'src/migrate.ts',
        'src/bootstrap-db.ts',
        'src/maintenance.ts',
      ],
      thresholds: {
        lines: 85,
        branches: 85,
        functions: 85,
        statements: 85,
        'src/domain/**': { branches: 95 },
      },
    },
  },
});
