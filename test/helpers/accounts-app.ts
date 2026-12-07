import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { inject } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { loadBreachedPasswordFilter } from '../../src/modules/accounts/password-policy.ts';
import { createEmailChangeService } from '../../src/modules/accounts/email-change-service.ts';
import { createPasswordsService } from '../../src/modules/accounts/password-service.ts';
import { createProfileService } from '../../src/modules/accounts/profile-service.ts';
import { createAccountsService } from '../../src/modules/accounts/service.ts';
import { createAchievementsService } from '../../src/modules/achievements/service.ts';
import { createCheckInsService } from '../../src/modules/check-ins/service.ts';
import { createConsentsService } from '../../src/modules/consents/service.ts';
import { createGamblesService } from '../../src/modules/gambles/service.ts';
import { createDeletionService } from '../../src/modules/privacy/deletion-service.ts';
import { createExportService } from '../../src/modules/privacy/export-service.ts';
import { createQuestsService } from '../../src/modules/quests/service.ts';
import { createRateLimiter } from '../../src/modules/rate-limit/limiter.ts';
import { createSessionsService, type SessionsService } from '../../src/modules/sessions/service.ts';
import { createPasskeysService } from '../../src/modules/sign-in-methods/passkey-service.ts';
import { createTotpService } from '../../src/modules/sign-in-methods/totp-service.ts';
import { principalOf, registerAuthGuard } from '../../src/modules/sessions/guard.ts';
import { createStatsService } from '../../src/modules/stats/service.ts';
import { emailBlindIndex } from '../../src/platform/crypto/blind-index.ts';
import { createDataKeys, type DataKeys } from '../../src/platform/crypto/data-keys.ts';
import { decryptText } from '../../src/platform/crypto/field-cipher.ts';
import { envKekSource, type Kek } from '../../src/platform/crypto/kek-source.ts';
import { localKeyWrapper } from '../../src/platform/crypto/key-wrapper.ts';
import { createArgon2idHasher, type PasswordHasher } from '../../src/platform/crypto/password.ts';
import { databaseUrl } from '../../src/platform/db/bootstrap.ts';
import { createDatabaseClient, type DatabaseClient } from '../../src/platform/db/client.ts';
import { createDatabase } from '../../src/platform/db/database.ts';
import { createLogger } from '../../src/platform/logging/logger.ts';
import { contractInject } from './contract.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';
import { FakeClock } from './fake-clock.ts';
import { LogCapture, registerSeeded } from './log-capture.ts';
import { ALLOW_ALL } from './stub-services.ts';

export interface QueuedEmail {
  readonly userId: string;
  readonly template: string;
  readonly payload: { readonly to: string; readonly locale: string; readonly token?: string };
}

export interface TestAccount {
  readonly email: string;
  readonly password: string;
  readonly userId: string;
}

export interface AccountsApp {
  readonly app: FastifyInstance;
  readonly clock: FakeClock;
  readonly database: TestDatabase;
  /** Worker role: reads every row, like the background jobs. */
  readonly worker: DatabaseClient;
  /** Superuser, bypasses row-level security: arranges states the API cannot create (deactivation, a lost key). */
  readonly admin: DatabaseClient;
  /** Data keys under the same KEK as the API, as the worker holds them. */
  readonly dataKeys: DataKeys;
  /** The KEK of the API instances, for starting a worker on the same database. */
  readonly kek: Kek;
  /** The API instances' blind-index key, for rotating it (ADR-0020). */
  readonly blindIndexKey: Uint8Array;
  /** Runs after every successful or failed password verification, before the login continues (race tests). */
  afterPasswordVerified: (() => Promise<void>) | undefined;
  blindIndex(email: string): Buffer;
  /** Number of Argon2id hashes computed so far. */
  hashCount(): number;
  /** Number of Argon2id verifications (including those against the dummy hash) so far. */
  verifyCount(): number;
  /** JSON POST through the contract-validating inject, optionally from another client address. */
  post(
    url: string,
    body: unknown,
    headers?: Record<string, string>,
    remoteAddress?: string,
  ): Promise<LightMyRequestResponse>;
  /** Registers an account through the API and, unless `verified: false`, verifies it with the emailed token. */
  account(options?: { readonly verified?: boolean }): Promise<TestAccount>;
  /** Decrypts a field with the user's data key, as the API does. */
  decrypt(userId: string, recordId: string, field: string, blob: Buffer): Promise<string>;
  /** Queued emails, decrypted as the worker will (KEK → data key → payload). */
  emails(): Promise<QueuedEmail[]>;
  /** Another API instance on the same database and keys (as a second container would be); closed with close. */
  createInstance(): Promise<FastifyInstance>;
  close(): Promise<void>;
}

export interface AccountsAppOptions {
  readonly logCapture?: LogCapture;
  /** Argon2id concurrency; the default never refuses work in tests. */
  readonly hashing?: { readonly maxConcurrent: number; readonly maxQueued: number };
  /** Real PostgreSQL rate limits (R-AUTH-08); other suites send many requests from one address and opt out. */
  readonly rateLimits?: 'enforced';
  /** With enforced limits: multiplies them, as `RATE_LIMIT_SCALE` does for the DAST stack (Q-60). */
  readonly rateLimitScale?: number;
}

export const TEST_PASSWORD = 'purple elephants dance quietly';

/** The relying party of the test apps (Q-51): `questline.test`, its https origin and an Android app. */
export const TEST_WEBAUTHN = Object.freeze({
  rpId: 'questline.test',
  rpName: 'Questline',
  origins: Object.freeze(['https://questline.test', `android:apk-key-hash:${'A'.repeat(42)}w`]),
});

export async function startAccountsApp(options: AccountsAppOptions = {}): Promise<AccountsApp> {
  const database = await createTestDatabase();
  const role = (url: string) => createDatabaseClient({ url, applicationName: 'questline-test' });
  const [api, worker, admin] = [
    role(database.urls.app),
    role(database.urls.worker),
    role(databaseUrl(inject('database').adminUrl, database.name)),
  ];
  const clock = new FakeClock('2026-10-29T12:00:00Z');
  const kek = await envKekSource(randomBytes(32))();
  const wrapper = localKeyWrapper(kek);
  const blindIndexKey = randomBytes(32);
  const rateLimitKey = randomBytes(32);
  const argon2 = await createArgon2idHasher(options.hashing ?? { maxConcurrent: 4, maxQueued: 64 });
  let hashes = 0;
  let verifications = 0;
  const hasher: PasswordHasher = {
    ...argon2,
    hash: (password) => {
      hashes += 1;
      return argon2.hash(password);
    },
    verify: async (storedHash, password) => {
      verifications += 1;
      const matches = await argon2.verify(storedHash, password);
      await context.afterPasswordVerified?.();
      return matches;
    },
  };
  // What the test does not capture for itself still goes to the capture of the run (R-LOG-02).
  const logs: LogCapture = options.logCapture ?? new LogCapture();
  const logger = createLogger({ service: 'questline-api', level: 'info' }, logs.stream);
  const breachedPasswords = loadBreachedPasswordFilter();
  const extraClients: DatabaseClient[] = [];
  const extraApps: FastifyInstance[] = [];

  /** One API instance: its own pool and services on the shared database, keys and clock. */
  const buildInstance = (client: DatabaseClient): { app: FastifyInstance; sessions: SessionsService } => {
    const shared = { db: createDatabase(client), clock, hasher, blindIndexKey, dataKeys: createDataKeys(wrapper) };
    const sessions = createSessionsService({ ...shared, webauthn: TEST_WEBAUTHN });
    const instance = buildApp({
      http: { trustProxyHops: 0 },
      logger,
      readiness: () => Promise.resolve(true),
      services: {
        accounts: createAccountsService({ ...shared, breachedPasswords }),
        achievements: createAchievementsService(shared),
        checkIns: createCheckInsService(shared),
        consents: createConsentsService(shared),
        deletions: createDeletionService(shared),
        emailChanges: createEmailChangeService(shared),
        exports: createExportService(shared),
        gambles: createGamblesService(shared),
        passwords: createPasswordsService({ ...shared, breachedPasswords }),
        profiles: createProfileService(shared),
        quests: createQuestsService(shared),
        rateLimiter:
          options.rateLimits === 'enforced'
            ? createRateLimiter({ ...shared, rateLimitKey, scale: options.rateLimitScale ?? 1 })
            : ALLOW_ALL,
        sessions,
        stats: createStatsService(shared),
        totp: createTotpService(shared),
        passkeys: createPasskeysService({ ...shared, webauthn: TEST_WEBAUTHN }),
      },
    });
    return { app: instance, sessions };
  };

  const { app, sessions } = buildInstance(api);
  // A test-only route behind the same guard as `/v1`, to observe authentication without side effects.
  void app.register((scope, _options, done) => {
    registerAuthGuard(scope, sessions);
    scope.get('/__test/v1/whoami', (request) => principalOf(request));
    done();
  });
  await app.ready();

  const json = { 'content-type': 'application/json' };
  const post = (url: string, body: unknown, headers: Record<string, string> = {}, remoteAddress = '127.0.0.1') =>
    contractInject(app, {
      method: 'POST',
      url,
      headers: { ...json, ...headers },
      payload: JSON.stringify(body),
      remoteAddress,
    });
  /** Fixtures come from their own address, so they never use up a client's per-IP allowance. */
  const fixtureAddress = () => `198.18.${String(randomBytes(1)[0])}.${String(randomBytes(1)[0])}`;

  const emails = async (): Promise<QueuedEmail[]> => {
    const rows = await worker.sql<
      {
        id: string;
        user_id: string;
        template: string;
        payload_enc: Buffer;
        wrapped_dek: Buffer;
        kek_id: string;
        kek_version: number;
      }[]
    >`select o.id, o.user_id, o.template, o.payload_enc, k.wrapped_dek, k.kek_id, k.kek_version
      from email_outbox o join user_keys k on k.user_id = o.user_id
      order by o.created_at, o.xmin::text::bigint`; // the fake clock stands still: insertion order breaks ties
    const queued = rows.map((row) => ({
      userId: row.user_id,
      template: row.template,
      payload: JSON.parse(
        decryptWith(row.user_id, row.id, 'payload_enc', row.payload_enc, {
          blob: row.wrapped_dek,
          kekId: row.kek_id,
          kekVersion: row.kek_version,
        }),
      ) as QueuedEmail['payload'],
    }));
    registerSeeded('email', ...queued.flatMap(({ payload }) => [payload.to, payload.token ?? '']));
    return queued;
  };

  const decryptWith = (
    userId: string,
    recordId: string,
    field: string,
    blob: Buffer,
    key: { blob: Buffer; kekId: string; kekVersion: number },
  ): string => decryptText(wrapper.unwrap(key, userId), { userId, recordId, field }, blob);

  const context: AccountsApp = {
    app,
    clock,
    database,
    worker,
    admin,
    dataKeys: createDataKeys(wrapper),
    kek,
    blindIndexKey,
    afterPasswordVerified: undefined,
    blindIndex: (email) => emailBlindIndex(blindIndexKey, email),
    hashCount: () => hashes,
    verifyCount: () => verifications,
    post,
    async account(accountOptions = {}) {
      const email = `user-${randomUUID().slice(0, 8)}@example.test`;
      registerSeeded('account', email, TEST_PASSWORD);
      const registered = await post(
        '/v1/auth/register',
        { email, password: TEST_PASSWORD, privacy_policy_version: '2026-10-01', age_confirmed: true },
        {},
        fixtureAddress(),
      );
      if (registered.statusCode !== 202) throw new Error(`registration failed: ${String(registered.statusCode)}`);
      const [user] = await worker.sql<{ id: string }[]>`
        select id from users where email_blind_index = ${emailBlindIndex(blindIndexKey, email)}`;
      if (user === undefined) throw new Error('registered account not found');
      if (accountOptions.verified !== false) {
        const token = (await emails()).findLast((queued) => queued.payload.to === email)?.payload.token ?? '';
        const verified = await post('/v1/auth/verify-email', { token }, {}, fixtureAddress());
        if (verified.statusCode !== 204) throw new Error(`verification failed: ${String(verified.statusCode)}`);
      }
      return { email, password: TEST_PASSWORD, userId: user.id };
    },
    async decrypt(userId, recordId, field, blob) {
      const [key] = await worker.sql<{ wrapped_dek: Buffer; kek_id: string; kek_version: number }[]>`
        select wrapped_dek, kek_id, kek_version from user_keys where user_id = ${userId}`;
      if (key === undefined) throw new Error('the account has no data key');
      return decryptWith(userId, recordId, field, blob, {
        blob: key.wrapped_dek,
        kekId: key.kek_id,
        kekVersion: key.kek_version,
      });
    },
    emails,
    async createInstance() {
      const client = role(database.urls.app);
      extraClients.push(client);
      const instance = buildInstance(client).app;
      extraApps.push(instance);
      await instance.ready();
      return instance;
    },
    async close() {
      await Promise.all([app, ...extraApps].map((instance) => instance.close()));
      await Promise.all([api, worker, admin, ...extraClients].map((client) => client.close()));
      await database.drop();
    },
  };
  return context;
}
