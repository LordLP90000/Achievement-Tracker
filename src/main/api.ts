import type { AddressInfo } from 'node:net';
import type { Logger } from 'pino';
import { buildApp } from '../app.ts';
import { loadBreachedPasswordFilter } from '../modules/accounts/password-policy.ts';
import { createEmailChangeService } from '../modules/accounts/email-change-service.ts';
import { createPasswordsService } from '../modules/accounts/password-service.ts';
import { createProfileService } from '../modules/accounts/profile-service.ts';
import { createAccountsService } from '../modules/accounts/service.ts';
import { createAchievementsService } from '../modules/achievements/service.ts';
import { createCheckInsService } from '../modules/check-ins/service.ts';
import { createConsentsService } from '../modules/consents/service.ts';
import { createGamblesService } from '../modules/gambles/service.ts';
import { createDeletionService } from '../modules/privacy/deletion-service.ts';
import { createExportService } from '../modules/privacy/export-service.ts';
import { createQuestsService } from '../modules/quests/service.ts';
import { createRateLimiter } from '../modules/rate-limit/limiter.ts';
import { createSessionsService } from '../modules/sessions/service.ts';
import { createPasskeysService } from '../modules/sign-in-methods/passkey-service.ts';
import { createTotpService } from '../modules/sign-in-methods/totp-service.ts';
import { createStatsService } from '../modules/stats/service.ts';
import type { ApiConfig } from '../platform/config/config.ts';
import { createDataKeys } from '../platform/crypto/data-keys.ts';
import type { Kek } from '../platform/crypto/kek-source.ts';
import { localKeyWrapper, selfTestKeyWrapper } from '../platform/crypto/key-wrapper.ts';
import { createArgon2idHasher } from '../platform/crypto/password.ts';
import { createDatabaseClient, databaseReadiness } from '../platform/db/client.ts';
import { createDatabase } from '../platform/db/database.ts';
import { systemClock } from '../platform/time/clock.ts';
import type { Stoppable } from './shutdown.ts';

export interface RunningApi extends Stoppable {
  readonly url: string;
}

/** Keys the API needs at runtime; the KEK was fetched from its source before the API starts (R-ENC-05). */
export interface ApiKeyMaterial {
  readonly kek: Kek;
  readonly blindIndexKey: Uint8Array;
  readonly rateLimitKey: Uint8Array;
}

/**
 * Argon2id runs on libuv's thread pool (4 threads by default), which also serves DNS lookups and file I/O: two
 * hashes at a time leave room for both; a short queue absorbs bursts, anything beyond is refused with 429 (D-01).
 * To be tuned with the M6 load test on the chosen hosting (O-01).
 */
export const PASSWORD_HASHING = Object.freeze({ maxConcurrent: 2, maxQueued: 32 });

/**
 * Starts the API with the `questline_app` database role. It listens only after the KEK passed its self-test, so
 * whenever `/health/ready` answers, that holds; from then on readiness follows the database.
 */
export async function startApi(config: ApiConfig, keys: ApiKeyMaterial, logger: Logger): Promise<RunningApi> {
  const keyWrapper = localKeyWrapper(keys.kek);
  selfTestKeyWrapper(keyWrapper);
  if (config.rateLimitScale !== 1) {
    logger.warn({ rateLimitScale: config.rateLimitScale }, 'rate limits scaled: development and test only (Q-60)');
  }
  const hasher = await createArgon2idHasher(PASSWORD_HASHING);
  const breachedPasswords = loadBreachedPasswordFilter();
  const database = createDatabaseClient({ url: config.databaseUrl, applicationName: 'questline-api' });
  const shared = {
    db: createDatabase(database),
    clock: systemClock,
    hasher,
    blindIndexKey: keys.blindIndexKey,
    dataKeys: createDataKeys(keyWrapper),
  };
  const services = {
    accounts: createAccountsService({ ...shared, breachedPasswords }),
    passwords: createPasswordsService({ ...shared, breachedPasswords }),
    emailChanges: createEmailChangeService(shared),
    profiles: createProfileService(shared),
    consents: createConsentsService(shared),
    achievements: createAchievementsService(shared),
    quests: createQuestsService(shared),
    checkIns: createCheckInsService(shared),
    gambles: createGamblesService(shared),
    rateLimiter: createRateLimiter({ ...shared, rateLimitKey: keys.rateLimitKey, scale: config.rateLimitScale }),
    sessions: createSessionsService({ ...shared, webauthn: config.webauthn }),
    stats: createStatsService(shared),
    exports: createExportService(shared),
    deletions: createDeletionService(shared),
    totp: createTotpService(shared),
    passkeys: createPasskeysService({ ...shared, webauthn: config.webauthn }),
  };
  const app = buildApp({ http: config.http, logger, readiness: databaseReadiness(database), services });
  try {
    const url = await app.listen({ host: config.http.host, port: config.http.port });
    logger.info({ port: (app.server.address() as AddressInfo).port }, 'api listening');
    return {
      url,
      stop: async () => {
        await app.close();
        await database.close();
      },
    };
  } catch (error) {
    await database.close();
    throw error;
  }
}
