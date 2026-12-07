/** Architecture rules (docs/architecture.md §2, ADR-0003), checked in CI and before every push. */

/**
 * The code that only the worker or a one-off command (maintenance, migration, database bootstrap) uses: every source
 * file that another entry point reaches and the API's does not, the entry points themselves included. It works across
 * users, as other database roles or with the mail relay, so the API must not reach it (threat E-09).
 * test/security/api-import-boundary.test.ts works this list out again from the import graph and fails when the two
 * differ: a new file of the worker or of a command is added here, and a file is taken off only when the API is meant
 * to use it.
 */
const NOT_FOR_THE_API = [
  'src/bootstrap-db.ts',
  'src/main/database.ts',
  'src/main/maintenance.ts',
  'src/main/worker.ts',
  'src/maintenance.ts',
  'src/migrate.ts',
  'src/modules/accounts/reindex-repository.ts',
  'src/modules/accounts/reindex.ts',
  'src/modules/accounts/rewrap-repository.ts',
  'src/modules/accounts/rewrap.ts',
  'src/modules/goals/daily-evaluation.ts',
  'src/modules/privacy/incident-notice-repository.ts',
  'src/modules/privacy/incident-notice.ts',
  'src/modules/privacy/restore-replay.ts',
  'src/modules/privacy/restore-repository.ts',
  'src/modules/privacy/retention-repository.ts',
  'src/modules/privacy/retention.ts',
  'src/modules/privacy/tombstone-replay.ts',
  'src/modules/privacy/tombstone-repository.ts',
  'src/platform/crypto/key-rotation.ts',
  'src/platform/db/bootstrap.ts',
  'src/platform/db/migrate.ts',
  'src/platform/db/sessions.ts',
  'src/platform/email/delivery.ts',
  'src/platform/email/sender.ts',
  'src/platform/email/smtp-sender.ts',
  'src/platform/email/templates.ts',
  'src/platform/jobs/job-runs-repository.ts',
  'src/platform/jobs/poller.ts',
  'src/platform/jobs/scheduler.ts',
  'src/worker.ts',
];

/** A file's path as a pattern that matches this file and no other. */
const exactly = (file) => `^${file.replace(/[$()*+.?[\\\]^{|}]/gu, '\\$&')}$`;

/** @type {import('dependency-cruiser').IConfiguration} */
export default {
  forbidden: [
    {
      name: 'no-circular',
      comment: 'Circular imports make layering and test seams impossible to reason about.',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'domain-is-pure',
      comment: 'src/domain holds pure functions: no platform, modules, Node.js built-ins or packages.',
      severity: 'error',
      from: { path: '^src/domain/', pathNot: '\\.test\\.ts$' },
      to: { pathNot: '^src/domain/' },
    },
    {
      name: 'domain-tests-use-only-the-domain-and-test-tools',
      comment: 'Domain tests stay pure as well: the domain itself, Vitest and fast-check (property tests), no I/O.',
      severity: 'error',
      from: { path: '^src/domain/.+\\.test\\.ts$' },
      to: { pathNot: '^(src/domain/|node_modules/(vitest|fast-check)/)' },
    },
    {
      name: 'database-drivers-only-in-platform-db',
      comment: 'Only src/platform/db opens connections and runs migrations (ADR-0003).',
      severity: 'error',
      from: { path: '^src/', pathNot: '^src/platform/db/' },
      to: { path: 'node_modules/(postgres|drizzle-kit)/' },
    },
    {
      name: 'query-builder-only-in-repositories',
      comment:
        'Queries are built only in src/platform/db and in repository files (`*repository.ts`, architecture §2); ' +
        'services and routes call repositories (ADR-0003).',
      severity: 'error',
      from: { path: '^src/', pathNot: '(^src/platform/db/|repository\\.ts$)' },
      to: { path: 'node_modules/drizzle-orm/' },
    },
    {
      name: 'crypto-library-only-in-platform-crypto',
      comment: 'libsodium is used only behind src/platform/crypto (ADR-0005), so every use is reviewed in one place.',
      severity: 'error',
      from: { path: '^src/', pathNot: '^src/platform/crypto/' },
      to: { path: 'node_modules/sodium-native/' },
    },
    {
      name: 'smtp-client-only-in-smtp-sender',
      comment:
        'Nodemailer is used only by the SMTP sender (ADR-0014), where TLS is enforced and file/URL access is off; ' +
        'everything else depends on the EmailSender interface.',
      severity: 'error',
      from: { path: '^src/', pathNot: '^src/platform/email/smtp-sender\\.ts$' },
      to: { path: 'node_modules/nodemailer/' },
    },
    {
      name: 'webauthn-library-only-in-platform-webauthn',
      comment:
        'Passkeys are verified only behind src/platform/webauthn (ADR-0019), where the relying party, the origins and ' +
        'the required checks are fixed; everything else uses its functions.',
      severity: 'error',
      from: { path: '^src/', pathNot: '^src/platform/webauthn/' },
      to: { path: 'node_modules/@simplewebauthn/' },
    },
    {
      name: 'api-not-to-worker-or-command-code',
      comment:
        'What only the worker or a one-off command uses works across users, as other database roles or with the mail ' +
        'relay: from its entry point the API reaches none of it, by any chain of imports (threat E-09).',
      severity: 'error',
      from: { path: '^src/server\\.ts$' },
      to: { path: NOT_FOR_THE_API.map(exactly), reachable: true },
    },
    {
      name: 'production-code-not-to-tests',
      severity: 'error',
      from: { path: '^src/', pathNot: '\\.test\\.ts$' },
      to: { path: '(^test/|\\.test\\.ts$)' },
    },
    {
      name: 'production-code-not-to-dev-dependencies',
      comment: 'Dev dependencies are not installed in the container image.',
      severity: 'error',
      from: { path: '^src/', pathNot: '\\.test\\.ts$' },
      to: { dependencyTypes: ['npm-dev'] },
    },
    {
      name: 'no-unresolvable-imports',
      severity: 'error',
      from: {},
      // k6 provides its own modules to the load test (test/perf/limits.js) at run time.
      to: { couldNotResolve: true, pathNot: '^k6(/|$)' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      extensions: ['.ts', '.js', '.d.ts'],
    },
  },
};
