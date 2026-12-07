import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { bootstrapDatabase, databaseUrl } from '../../src/platform/db/bootstrap.ts';
import { runMigrations } from '../../src/platform/db/migrate.ts';
import { NOT_YET_IMPLEMENTED } from '../contract/not-yet-implemented.ts';
import type { DatabaseServer } from './database.ts';
import { logCaptureProblems } from './log-check.ts';
import { specOperations } from './openapi.ts';
import { POSTGRES_IMAGE } from './postgres-image.ts';

const TEMPLATE_DATABASE = 'questline_template';
const randomSecret = () => randomBytes(24).toString('base64url');

async function coveredOperations(dir: string): Promise<Set<string>> {
  const files = await readdir(dir);
  const contents = await Promise.all(files.map((file) => readFile(join(dir, file), 'utf8')));
  return new Set(contents.flatMap((text) => text.split('\n')).filter((line) => line.length > 0));
}

/** Problems with spec coverage (ADR-0010): every operation must be tested or explicitly pending. */
export function specCoverageProblems(covered: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  for (const { operationId } of specOperations) {
    const pending = NOT_YET_IMPLEMENTED.has(operationId);
    if (!pending && !covered.has(operationId)) {
      problems.push(`- ${operationId}: no contract-validated test exercises it`);
    }
    if (pending && covered.has(operationId)) {
      problems.push(`- ${operationId}: is tested — remove it from NOT_YET_IMPLEMENTED`);
    }
  }
  return problems;
}

export interface RunDirectories {
  /** The operations that contract-validated tests exercised, one file per process (`contract.ts`). */
  readonly contractCoverage: string;
  /** The log lines and the seeded values of the run, one file per process (`log-capture.ts`). */
  readonly logCapture: string;
}

const failureOf = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : 'something that is not an error';

/**
 * What the teardown reports after the last test: the spec coverage (ADR-0010), unless `CONTRACT_COVERAGE=off` says
 * that the run is partial, and the log capture (R-LOG-02, I-02), which needs no complete run. Each check reports
 * whatever the other finds, and a check that fails itself is a problem as well. Both directories are removed.
 */
export async function endOfRunProblems(directories: RunDirectories, environment: NodeJS.ProcessEnv): Promise<string[]> {
  const checks = [
    async (): Promise<string[]> => {
      if (environment['CONTRACT_COVERAGE'] === 'off') return [];
      const problems = specCoverageProblems(await coveredOperations(directories.contractCoverage));
      const failed = 'OpenAPI spec coverage failed (set CONTRACT_COVERAGE=off only for partial runs):';
      return problems.length === 0 ? [] : [`${failed}\n${problems.join('\n')}`];
    },
    (): Promise<string[]> =>
      Promise.resolve(logCaptureProblems(directories.logCapture, environment['LOG_CAPTURE_REPORT'])),
  ];
  const problems: string[] = [];
  for (const check of checks) {
    try {
      problems.push(...(await check()));
    } catch (error) {
      problems.push(`A check of the test run failed itself: ${failureOf(error)}`);
    }
  }
  await rm(directories.contractCoverage, { recursive: true, force: true });
  await rm(directories.logCapture, { recursive: true, force: true });
  return problems;
}

/** One PostgreSQL container per run; a hardened, migrated template database is cloned per test file. */
async function startDatabaseServer(): Promise<{ server: DatabaseServer; stop: () => Promise<void> }> {
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withDatabase('postgres')
    .withUsername('test_superuser')
    .withPassword(randomSecret())
    .start();
  const passwords = { migrator: randomSecret(), app: randomSecret(), worker: randomSecret() };
  const adminUrl = container.getConnectionUri();

  await bootstrapDatabase(adminUrl, { database: TEMPLATE_DATABASE, passwords });
  await runMigrations(
    databaseUrl(adminUrl, TEMPLATE_DATABASE, { user: 'questline_migrator', password: passwords.migrator }),
  );

  return {
    server: { adminUrl, host: container.getHost(), port: container.getPort(), template: TEMPLATE_DATABASE, passwords },
    stop: async () => {
      await container.stop();
    },
  };
}

/**
 * Vitest calls this with the project alone before the first test file, and what it returns after the last one: that
 * stops the database, runs both checks whatever the stop did, and throws all that went wrong. The other two
 * parameters are for the test of this wiring, which starts no container and reads no environment.
 */
export default async function setup(
  project: Pick<TestProject, 'provide'>,
  startDatabase: typeof startDatabaseServer = startDatabaseServer,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<() => Promise<void>> {
  const directories: RunDirectories = {
    contractCoverage: await mkdtemp(join(tmpdir(), 'questline-contract-')),
    logCapture: await mkdtemp(join(tmpdir(), 'questline-logs-')),
  };
  const database = await startDatabase();
  project.provide('contractCoverageDir', directories.contractCoverage);
  project.provide('logCaptureDir', directories.logCapture);
  project.provide('database', database.server);

  return async () => {
    // A database that does not stop keeps neither check from running: the run fails with all of it.
    const stopped: string[] = [];
    try {
      await database.stop();
    } catch (error) {
      stopped.push(`The database of the test run did not stop: ${failureOf(error)}`);
    }
    const problems = [...(await endOfRunProblems(directories, environment)), ...stopped];
    if (problems.length > 0) throw new Error(problems.join('\n\n'));
  };
}
