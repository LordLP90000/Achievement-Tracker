import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  loadApiConfig,
  loadBootstrapConfig,
  loadMaintenanceConfig,
  loadMigrateConfig,
  loadWorkerConfig,
} from './config.ts';

const STRONG_PASSWORD = 'Vq7mXr2pLk9sTz4wNb6c'; // gitleaks:allow — synthetic test value
const devUrl = 'postgres://questline_app:dev@localhost:5432/questline';
const prodUrl = (user: string, password = STRONG_PASSWORD) =>
  `postgres://${user}:${password}@db.internal:5432/questline?sslmode=verify-full`;

const productionApiEnv = {
  APP_ENV: 'production',
  TRUST_PROXY_HOPS: '1',
  DATABASE_URL_APP: prodUrl('questline_app'),
  WEBAUTHN_RP_ID: 'questline.ch',
  WEBAUTHN_ORIGINS: 'https://questline.ch',
};
const ANDROID_ORIGIN = `android:apk-key-hash:${'A'.repeat(42)}w`;
/** What `docker/.env.example` shows in place of each password: published, so never a secret. */
const EXAMPLE_PASSWORDS = [
  ...new Set(
    [...readFileSync('docker/.env.example', 'utf8').matchAll(/^\w*PASSWORD\w*=(\S+)$/gm)].map(
      (match) => match[1] ?? '',
    ),
  ),
];

function configErrorOf(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('expected a ConfigError');
}

describe('loadApiConfig', () => {
  it('parses a development environment and applies secure defaults [R-SUP-04]', () => {
    const config = loadApiConfig({ APP_ENV: 'development', DATABASE_URL_APP: devUrl });

    expect(config).toEqual({
      appEnv: 'development',
      logLevel: 'info',
      http: { host: '127.0.0.1', port: 3000, trustProxyHops: 0 },
      databaseUrl: devUrl,
      webauthn: { rpId: 'questline.test', rpName: 'Questline', origins: ['https://questline.test'] },
      rateLimitScale: 1,
    });
  });

  it('parses explicit values', () => {
    const config = loadApiConfig({
      APP_ENV: 'test',
      LOG_LEVEL: 'warn',
      HOST: '0.0.0.0',
      PORT: '8080',
      TRUST_PROXY_HOPS: '2',
      DATABASE_URL_APP: devUrl,
    });

    expect(config.logLevel).toBe('warn');
    expect(config.http).toEqual({ host: '0.0.0.0', port: 8080, trustProxyHops: 2 });
  });

  it('multiplies the rate limits by RATE_LIMIT_SCALE for the DAST stack, outside production [Q-60]', () => {
    const scaled = (value: string) =>
      loadApiConfig({ APP_ENV: 'test', DATABASE_URL_APP: devUrl, RATE_LIMIT_SCALE: value }).rateLimitScale;

    expect([scaled('1000'), scaled('1'), scaled('')]).toEqual([1000, 1, 1]);
  });

  it('treats empty variables as unset', () => {
    const config = loadApiConfig({ APP_ENV: 'development', DATABASE_URL_APP: devUrl, LOG_LEVEL: '', PORT: '' });

    expect(config.logLevel).toBe('info');
    expect(config.http.port).toBe(3000);
  });

  it('ignores unrelated environment variables', () => {
    expect(() => loadApiConfig({ APP_ENV: 'development', DATABASE_URL_APP: devUrl, PATH: '/usr/bin' })).not.toThrow();
  });

  it('returns a deeply frozen object', () => {
    const config = loadApiConfig({ APP_ENV: 'development', DATABASE_URL_APP: devUrl });

    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.http)).toBe(true);
    expect(Object.isFrozen(config.webauthn)).toBe(true);
    expect(Object.isFrozen(config.webauthn.origins)).toBe(true);
  });

  describe('passkey relying party [Q-51, ADR-0019]', () => {
    const env = (webauthn: Record<string, string>) => ({
      APP_ENV: 'development',
      DATABASE_URL_APP: devUrl,
      ...webauthn,
    });

    it('takes the RP ID and the origins, trimmed and each once, from the environment', () => {
      const config = loadApiConfig(
        env({
          WEBAUTHN_RP_ID: 'questline.ch',
          WEBAUTHN_ORIGINS: `https://questline.ch, https://app.questline.ch:8443 ,${ANDROID_ORIGIN},https://questline.ch`,
        }),
      );

      expect(config.webauthn).toEqual({
        rpId: 'questline.ch',
        rpName: 'Questline',
        origins: ['https://questline.ch', 'https://app.questline.ch:8443', ANDROID_ORIGIN],
      });
    });

    it('defaults the origins to the RP ID outside production', () => {
      expect(loadApiConfig(env({ WEBAUTHN_RP_ID: 'localhost' })).webauthn.origins).toEqual(['https://localhost']);
    });

    it.each([
      'a',
      'a.b',
      'questline.ch',
      '123.questline.ch',
      'questline.a1b.ch',
      `${'a'.repeat(63)}.ch`,
      'xn--qustline-b4a.ch',
      'a-b.c-d.ch',
    ])('accepts the RP ID %s', (rpId) => {
      expect(loadApiConfig(env({ WEBAUTHN_RP_ID: rpId })).webauthn.rpId).toBe(rpId);
    });

    it.each([
      'Questline.ch',
      'https://questline.ch',
      'questline.ch/',
      'questline.ch.',
      '192.168.1.10',
      '1234',
      'questline..ch',
      '-questline.ch',
      'questline-.ch',
      'questline_app.ch',
      `${'a'.repeat(64)}.ch`,
    ])('refuses the RP ID %s', (rpId) => {
      expect(configErrorOf(() => loadApiConfig(env({ WEBAUTHN_RP_ID: rpId }))).issues).toEqual([
        'WEBAUTHN_RP_ID: must be a domain name in lower case',
      ]);
    });

    it.each([
      ['plain http', 'http://questline.ch'],
      ['another site', 'https://evil.ch'],
      ['a site that only ends like the RP ID', 'https://xquestline.ch'],
      ['a path', 'https://questline.ch/'],
      ['credentials', 'https://anna@questline.ch'],
      ['a query', 'https://questline.ch?app'],
      ['upper case', 'https://Questline.ch'],
      ['a default port written out', 'https://questline.ch:443'],
      ['an Android key hash that is not SHA-256', 'android:apk-key-hash:c2hvcnQ'],
      ['an Android key hash one character too long', `${ANDROID_ORIGIN}A`],
      ['an Android key hash one character too short', ANDROID_ORIGIN.slice(0, -1)],
      ['an Android key hash that is not canonical base64url', `${ANDROID_ORIGIN.slice(0, -1)}x`],
      ['something before the Android prefix', `x${ANDROID_ORIGIN}`],
      ['an iOS bundle ID', 'ios:bundle-id:ch.questline'],
      ['an empty entry', 'https://questline.ch,'],
    ])('refuses an origin with %s', (_label, origins) => {
      const error = configErrorOf(() =>
        loadApiConfig(env({ WEBAUTHN_RP_ID: 'questline.ch', WEBAUTHN_ORIGINS: origins })),
      );

      expect(error.issues).toEqual([
        'WEBAUTHN_ORIGINS: each must be https://<the RP ID or a subdomain>[:port] or android:apk-key-hash:<SHA-256, base64url>',
      ]);
    });

    it('accepts 10 origins and refuses more', () => {
      const origins = (count: number) =>
        Array.from({ length: count }, (_, index) => `https://app${String(index)}.questline.ch`).join(',');

      expect(
        loadApiConfig(env({ WEBAUTHN_RP_ID: 'questline.ch', WEBAUTHN_ORIGINS: origins(10) })).webauthn.origins,
      ).toHaveLength(10);
      expect(
        configErrorOf(() => loadApiConfig(env({ WEBAUTHN_RP_ID: 'questline.ch', WEBAUTHN_ORIGINS: origins(11) })))
          .issues,
      ).toEqual(['WEBAUTHN_ORIGINS: at most 10 origins']);
    });
  });

  it('refuses to start without required variables and names each of them [R-SUP-04, E-08, E-07]', () => {
    const error = configErrorOf(() => loadApiConfig({}));

    expect(error.issues).toEqual(['APP_ENV: is required', 'DATABASE_URL_APP: is required']);
    expect(error.message).toContain('APP_ENV: is required');
  });

  it.each([
    ['APP_ENV', 'staging', 'APP_ENV: must be one of development, test, production'],
    ['LOG_LEVEL', 'verbose', 'LOG_LEVEL: must be one of fatal, error, warn, info, debug, trace, silent'],
    ['PORT', '0', 'PORT: must be an integer between 1 and 65535'],
    ['PORT', '70000', 'PORT: must be an integer between 1 and 65535'],
    ['PORT', '80.5', 'PORT: must be an integer between 1 and 65535'],
    ['PORT', 'http', 'PORT: must be an integer between 1 and 65535'],
    ['TRUST_PROXY_HOPS', '-1', 'TRUST_PROXY_HOPS: must be an integer between 0 and 10'],
    ['TRUST_PROXY_HOPS', '11', 'TRUST_PROXY_HOPS: must be an integer between 0 and 10'],
    ['RATE_LIMIT_SCALE', '0', 'RATE_LIMIT_SCALE: must be an integer between 1 and 1000'],
    ['RATE_LIMIT_SCALE', '1001', 'RATE_LIMIT_SCALE: must be an integer between 1 and 1000'],
    ['RATE_LIMIT_SCALE', '2.5', 'RATE_LIMIT_SCALE: must be an integer between 1 and 1000'],
    ['RATE_LIMIT_SCALE', 'many', 'RATE_LIMIT_SCALE: must be an integer between 1 and 1000'],
    ['DATABASE_URL_APP', 'mysql://u:p@h/db', 'DATABASE_URL_APP: must be a postgres:// or postgresql:// URL'],
    ['DATABASE_URL_APP', 'not a url', 'DATABASE_URL_APP: must be a postgres:// or postgresql:// URL'],
  ])('rejects an invalid %s', (name, value, expectedIssue) => {
    const env = { APP_ENV: 'development', DATABASE_URL_APP: devUrl, [name]: value };

    expect(configErrorOf(() => loadApiConfig(env)).issues).toEqual([expectedIssue]);
  });

  it('never echoes a submitted value in errors [R-LOG-02]', () => {
    const secretish = 'mysql://admin:Sup3rS3cretValue@h/db';
    const error = configErrorOf(() => loadApiConfig({ APP_ENV: 'development', DATABASE_URL_APP: secretish }));

    expect(error.message).not.toContain('Sup3rS3cretValue');
    expect(JSON.stringify(error.issues)).not.toContain('Sup3rS3cretValue');
  });

  describe('production guards [R-SUP-04, E-08]', () => {
    it('accepts a hardened production environment', () => {
      const config = loadApiConfig(productionApiEnv);

      expect(config.appEnv).toBe('production');
      expect(config.http.trustProxyHops).toBe(1);
    });

    it.each(['debug', 'trace'])('refuses LOG_LEVEL=%s', (level) => {
      const error = configErrorOf(() => loadApiConfig({ ...productionApiEnv, LOG_LEVEL: level }));

      expect(error.issues).toEqual(['LOG_LEVEL: debug and trace are not allowed in production']);
    });

    it('refuses RATE_LIMIT_SCALE, whatever its value: the limits are never relaxed in production [Q-60]', () => {
      const error = configErrorOf(() => loadApiConfig({ ...productionApiEnv, RATE_LIMIT_SCALE: '1' }));

      expect(error.issues).toEqual(['RATE_LIMIT_SCALE: only in development and test']);
    });

    it('requires TRUST_PROXY_HOPS to be set explicitly', () => {
      const env = { ...productionApiEnv, TRUST_PROXY_HOPS: '' };

      expect(configErrorOf(() => loadApiConfig(env)).issues).toEqual(['TRUST_PROXY_HOPS: is required in production']);
    });

    it('requires the passkey relying party and its origins [Q-51]', () => {
      const env = { ...productionApiEnv, WEBAUTHN_RP_ID: '', WEBAUTHN_ORIGINS: '' };

      expect(configErrorOf(() => loadApiConfig(env)).issues).toEqual([
        'WEBAUTHN_RP_ID: is required in production',
        'WEBAUTHN_ORIGINS: is required in production',
      ]);
    });

    it.each([
      'questline.test',
      'localhost',
      'app.localhost',
      'questline.example',
      'questline.invalid',
      'questline.local',
    ])('refuses the reserved domain %s as the RP ID [S-13]', (rpId) => {
      const env = { ...productionApiEnv, WEBAUTHN_RP_ID: rpId, WEBAUTHN_ORIGINS: `https://${rpId}` };

      expect(configErrorOf(() => loadApiConfig(env)).issues).toEqual([
        'WEBAUTHN_RP_ID: must not be a reserved or local domain in production',
      ]);
    });

    it.each(['test.questline.ch', 'questline.contest', 'localhost-app.ch', 'example.ch'])(
      'accepts %s, which only resembles a reserved domain',
      (rpId) => {
        const env = { ...productionApiEnv, WEBAUTHN_RP_ID: rpId, WEBAUTHN_ORIGINS: `https://${rpId}` };

        expect(loadApiConfig(env).webauthn.rpId).toBe(rpId);
      },
    );

    it.each([
      ['without sslmode', `postgres://questline_app:${STRONG_PASSWORD}@db.internal:5432/questline`],
      ['with sslmode=require', `postgres://questline_app:${STRONG_PASSWORD}@db/questline?sslmode=require`],
    ])('refuses a database URL %s [I-08]', (_label, url) => {
      const error = configErrorOf(() => loadApiConfig({ ...productionApiEnv, DATABASE_URL_APP: url }));

      expect(error.issues).toEqual(['DATABASE_URL_APP: must use sslmode=verify-full in production']);
    });

    it.each([
      ['missing', 'postgres://questline_app@db.internal:5432/questline?sslmode=verify-full'],
      ['shorter than 16 characters', prodUrl('questline_app', 'Short1Password')],
      ['a repeated character', prodUrl('questline_app', 'a'.repeat(20))],
      ['a placeholder', prodUrl('questline_app', 'change-me-in-production-please')],
      ['containing "password"', prodUrl('questline_app', 'MyDatabasePassword2026')],
      ['equal to the user name', prodUrl('questline_app_role_x', 'questline_app_role_x')],
    ])('refuses a database password that is %s', (_label, url) => {
      const error = configErrorOf(() => loadApiConfig({ ...productionApiEnv, DATABASE_URL_APP: url }));

      expect(error.issues).toEqual(['DATABASE_URL_APP: password is missing or too weak for production']);
    });

    it('refuses the example passwords of docker/.env.example as a database password', () => {
      expect(EXAMPLE_PASSWORDS.length).toBeGreaterThan(0);
      for (const example of EXAMPLE_PASSWORDS) {
        const url = prodUrl('questline_app', example);
        const error = configErrorOf(() => loadApiConfig({ ...productionApiEnv, DATABASE_URL_APP: url }));

        expect(error.issues).toEqual(['DATABASE_URL_APP: password is missing or too weak for production']);
      }
    });

    it('evaluates a password with malformed percent-encoding as typed instead of crashing', () => {
      const url = prodUrl('questline_app', 'Xk9%E0%A4%Aqz7Lm2Vb5Nc');

      expect(loadApiConfig({ ...productionApiEnv, DATABASE_URL_APP: url }).databaseUrl).toBe(url);
    });

    it('reports every production problem at once', () => {
      const error = configErrorOf(() =>
        loadApiConfig({ APP_ENV: 'production', LOG_LEVEL: 'debug', DATABASE_URL_APP: devUrl }),
      );

      expect(error.issues).toEqual([
        'LOG_LEVEL: debug and trace are not allowed in production',
        'TRUST_PROXY_HOPS: is required in production',
        'DATABASE_URL_APP: must use sslmode=verify-full in production',
        'DATABASE_URL_APP: password is missing or too weak for production',
        'WEBAUTHN_RP_ID: is required in production',
        'WEBAUTHN_ORIGINS: is required in production',
      ]);
    });
  });
});

describe('loadWorkerConfig', () => {
  const workerUrl = devUrl.replace('questline_app', 'questline_worker');
  const smtpEnv = {
    SMTP_HOST: 'smtp.relay.test',
    SMTP_USER: 'relay-user@questline.test',
    SMTP_PASSWORD: STRONG_PASSWORD,
    EMAIL_FROM: 'no-reply@questline.test',
    PUBLIC_LINK_BASE_URL: 'https://app.questline.test',
  };
  const developmentEnv = { APP_ENV: 'development', DATABASE_URL_WORKER: workerUrl };
  const productionEnv = { APP_ENV: 'production', DATABASE_URL_WORKER: prodUrl('questline_worker') };

  it('needs only the worker database URL: without SMTP settings, emails stay queued (development and tests)', () => {
    expect(loadWorkerConfig(developmentEnv)).toEqual({
      appEnv: 'development',
      logLevel: 'info',
      databaseUrl: workerUrl,
      email: undefined,
    });
    expect(loadWorkerConfig({ ...developmentEnv, APP_ENV: 'test', SMTP_HOST: '' }).email).toBeUndefined();
  });

  it('applies the production guards to its database URL', () => {
    const error = configErrorOf(() =>
      loadWorkerConfig({ ...smtpEnv, APP_ENV: 'production', DATABASE_URL_WORKER: devUrl }),
    );

    expect(error.issues).toEqual([
      'DATABASE_URL_WORKER: must use sslmode=verify-full in production',
      'DATABASE_URL_WORKER: password is missing or too weak for production',
    ]);
  });

  it('parses the SMTP settings: STARTTLS on port 587 unless configured otherwise [ADR-0014]', () => {
    expect(loadWorkerConfig({ ...developmentEnv, ...smtpEnv }).email).toEqual({
      smtp: {
        host: 'smtp.relay.test',
        port: 587,
        tls: 'starttls',
        user: 'relay-user@questline.test',
        password: STRONG_PASSWORD,
        from: 'no-reply@questline.test',
      },
      linkBaseUrl: 'https://app.questline.test',
    });
  });

  it('uses port 465 for implicit TLS and accepts an explicit port', () => {
    expect(loadWorkerConfig({ ...developmentEnv, ...smtpEnv, SMTP_TLS: 'implicit' }).email?.smtp).toMatchObject({
      tls: 'implicit',
      port: 465,
    });
    expect(loadWorkerConfig({ ...developmentEnv, ...smtpEnv, SMTP_PORT: '2525' }).email?.smtp).toMatchObject({
      tls: 'starttls',
      port: 2525,
    });
  });

  it('keeps the path of the link base and drops a trailing slash', () => {
    const email = (base: string) =>
      loadWorkerConfig({ ...developmentEnv, ...smtpEnv, PUBLIC_LINK_BASE_URL: base }).email;

    expect(email('https://questline.test/app/')?.linkBaseUrl).toBe('https://questline.test/app');
    expect(email('http://localhost:8080')?.linkBaseUrl).toBe('http://localhost:8080');
  });

  it('requires every SMTP setting once one is given, naming each missing variable', () => {
    const error = configErrorOf(() => loadWorkerConfig({ ...developmentEnv, SMTP_HOST: 'smtp.relay.test' }));

    expect(error.issues).toEqual([
      'SMTP_USER: is required',
      'SMTP_PASSWORD: is required',
      'EMAIL_FROM: is required',
      'PUBLIC_LINK_BASE_URL: is required',
    ]);
  });

  it('refuses plaintext SMTP and malformed settings without echoing them [E-12]', () => {
    const error = configErrorOf(() =>
      loadWorkerConfig({
        ...developmentEnv,
        ...smtpEnv,
        SMTP_HOST: 'smtp://relay.test',
        SMTP_PORT: '70000',
        SMTP_TLS: 'none',
        EMAIL_FROM: 'Questline <no-reply@questline.test>',
        PUBLIC_LINK_BASE_URL: 'ftp://app.questline.test',
      }),
    );

    expect(error.issues).toEqual([
      'SMTP_HOST: must be a host name or IPv4 address',
      'SMTP_PORT: must be an integer between 1 and 65535',
      'SMTP_TLS: must be one of starttls, implicit (plaintext SMTP is not supported)',
      'EMAIL_FROM: must be a plain email address',
      'PUBLIC_LINK_BASE_URL: must be an http(s) URL without credentials, query or fragment',
    ]);
    expect(error.message).not.toContain('relay.test');
  });

  it('refuses a link base with credentials, a query or a fragment', () => {
    for (const base of [
      'https://user:pw@app.questline.test',
      'https://app.questline.test/?ref=mail',
      'https://app.questline.test/#x',
      'not a url',
    ]) {
      const error = configErrorOf(() =>
        loadWorkerConfig({ ...developmentEnv, ...smtpEnv, PUBLIC_LINK_BASE_URL: base }),
      );
      expect(error.issues).toEqual([
        'PUBLIC_LINK_BASE_URL: must be an http(s) URL without credentials, query or fragment',
      ]);
    }
  });

  it('requires SMTP in production [E-12]', () => {
    const error = configErrorOf(() => loadWorkerConfig(productionEnv));

    expect(error.issues).toEqual([
      'SMTP_HOST: is required',
      'SMTP_USER: is required',
      'SMTP_PASSWORD: is required',
      'EMAIL_FROM: is required',
      'PUBLIC_LINK_BASE_URL: is required',
    ]);
  });

  it('requires a strong SMTP password and an https link base in production [E-12]', () => {
    const error = configErrorOf(() =>
      loadWorkerConfig({
        ...productionEnv,
        ...smtpEnv,
        SMTP_PASSWORD: 'change-me-please-now',
        PUBLIC_LINK_BASE_URL: 'http://app.questline.test',
      }),
    );

    expect(error.issues).toEqual([
      'SMTP_PASSWORD: is too weak for production',
      'PUBLIC_LINK_BASE_URL: must use https in production',
    ]);
    expect(error.message).not.toContain('change-me');
  });

  it('refuses the example passwords of docker/.env.example as the SMTP password in production [E-12]', () => {
    for (const example of EXAMPLE_PASSWORDS) {
      const error = configErrorOf(() => loadWorkerConfig({ ...productionEnv, ...smtpEnv, SMTP_PASSWORD: example }));

      expect(error.issues).toEqual(['SMTP_PASSWORD: is too weak for production']);
    }
  });

  it('accepts a complete production configuration', () => {
    expect(loadWorkerConfig({ ...productionEnv, ...smtpEnv }).email?.smtp.host).toBe('smtp.relay.test');
  });
});

describe('loadMigrateConfig', () => {
  it('requires the migrator database URL', () => {
    expect(configErrorOf(() => loadMigrateConfig({ APP_ENV: 'test' })).issues).toEqual([
      'DATABASE_URL_MIGRATOR: is required',
    ]);
  });

  it('accepts a production migrator URL', () => {
    const config = loadMigrateConfig({ APP_ENV: 'production', DATABASE_URL_MIGRATOR: prodUrl('questline_migrator') });

    expect(config.databaseUrl).toBe(prodUrl('questline_migrator'));
  });

  it('skips the production guards outside production', () => {
    expect(loadMigrateConfig({ APP_ENV: 'development', DATABASE_URL_MIGRATOR: devUrl })).toEqual({
      appEnv: 'development',
      logLevel: 'info',
      databaseUrl: devUrl,
    });
  });
});

describe('loadMaintenanceConfig', () => {
  it('requires the migrator database URL: the maintenance commands run with the migrator role (ADR-0020)', () => {
    expect(configErrorOf(() => loadMaintenanceConfig({ APP_ENV: 'test' })).issues).toEqual([
      'DATABASE_URL_MIGRATOR: is required',
    ]);
  });

  it('takes the database a restore replaced as an optional source of tombstones', () => {
    expect(loadMaintenanceConfig({ APP_ENV: 'development', DATABASE_URL_MIGRATOR: devUrl })).toEqual({
      appEnv: 'development',
      logLevel: 'info',
      databaseUrl: devUrl,
      replacedDatabaseUrl: undefined,
    });
    const base = { APP_ENV: 'development', DATABASE_URL_MIGRATOR: devUrl };
    expect(loadMaintenanceConfig({ ...base, REPLACED_DATABASE_URL: '' }).replacedDatabaseUrl).toBeUndefined();
    expect(
      loadMaintenanceConfig({ ...base, REPLACED_DATABASE_URL: `${devUrl}_before_restore` }).replacedDatabaseUrl,
    ).toBe(`${devUrl}_before_restore`);
  });

  it('refuses a source that is not a PostgreSQL URL', () => {
    const env = {
      APP_ENV: 'test',
      DATABASE_URL_MIGRATOR: devUrl,
      REPLACED_DATABASE_URL: 'https://db.internal',
    };

    expect(configErrorOf(() => loadMaintenanceConfig(env)).issues).toEqual([
      'REPLACED_DATABASE_URL: must be a postgres:// or postgresql:// URL',
    ]);
  });

  it('holds both connections to the production rules: verified TLS, a strong password, no debug logs', () => {
    const env = {
      APP_ENV: 'production',
      LOG_LEVEL: 'debug',
      DATABASE_URL_MIGRATOR: `postgres://questline_migrator:${STRONG_PASSWORD}@db.internal/questline`,
      REPLACED_DATABASE_URL: 'postgres://questline_worker:Short1Password@db-before.internal/questline',
    };

    expect(configErrorOf(() => loadMaintenanceConfig(env)).issues).toEqual([
      'LOG_LEVEL: debug and trace are not allowed in production',
      'DATABASE_URL_MIGRATOR: must use sslmode=verify-full in production',
      'REPLACED_DATABASE_URL: must use sslmode=verify-full in production',
      'REPLACED_DATABASE_URL: password is missing or too weak for production',
    ]);
  });

  it('accepts a production configuration with a source', () => {
    const config = loadMaintenanceConfig({
      APP_ENV: 'production',
      DATABASE_URL_MIGRATOR: prodUrl('questline_migrator'),
      REPLACED_DATABASE_URL: prodUrl('questline_worker'),
    });

    expect(config).toEqual({
      appEnv: 'production',
      logLevel: 'info',
      databaseUrl: prodUrl('questline_migrator'),
      replacedDatabaseUrl: prodUrl('questline_worker'),
    });
  });
});

describe('loadBootstrapConfig', () => {
  const developmentEnv = {
    APP_ENV: 'development',
    DATABASE_ADMIN_URL: 'postgres://postgres:dev@localhost:5432/postgres',
    DB_PASSWORD_MIGRATOR: 'dev-migrator',
    DB_PASSWORD_APP: 'dev-app',
    DB_PASSWORD_WORKER: 'dev-worker',
  };

  it('parses the administrator URL, database name and role passwords', () => {
    expect(loadBootstrapConfig(developmentEnv)).toEqual({
      appEnv: 'development',
      logLevel: 'info',
      adminUrl: developmentEnv.DATABASE_ADMIN_URL,
      database: 'questline',
      passwords: { migrator: 'dev-migrator', app: 'dev-app', worker: 'dev-worker' },
    });
  });

  it('requires every role password and rejects a database name that is not an identifier', () => {
    const error = configErrorOf(() =>
      loadBootstrapConfig({ APP_ENV: 'development', DATABASE_ADMIN_URL: devUrl, DATABASE_NAME: 'Quest-Line' }),
    );

    expect(error.issues).toEqual([
      'DATABASE_NAME: must be a lower-case PostgreSQL identifier',
      'DB_PASSWORD_MIGRATOR: is required',
      'DB_PASSWORD_APP: is required',
      'DB_PASSWORD_WORKER: is required',
    ]);
  });

  it('in production requires TLS for the administrator connection and strong, distinct role passwords', () => {
    const error = configErrorOf(() =>
      loadBootstrapConfig({
        APP_ENV: 'production',
        DATABASE_ADMIN_URL: `postgres://admin:${STRONG_PASSWORD}@db.internal/postgres`,
        DB_PASSWORD_MIGRATOR: STRONG_PASSWORD,
        DB_PASSWORD_APP: STRONG_PASSWORD,
        DB_PASSWORD_WORKER: 'change-me-worker-password',
      }),
    );

    expect(error.issues).toEqual([
      'DATABASE_ADMIN_URL: must use sslmode=verify-full in production',
      'DB_PASSWORD_APP: must differ from the other role passwords',
      'DB_PASSWORD_WORKER: password is missing or too weak for production',
    ]);
  });

  it('refuses the example passwords of docker/.env.example as role passwords in production', () => {
    for (const example of EXAMPLE_PASSWORDS) {
      const error = configErrorOf(() =>
        loadBootstrapConfig({
          APP_ENV: 'production',
          DATABASE_ADMIN_URL: prodUrl('admin'),
          DB_PASSWORD_MIGRATOR: 'Mg7xQ2vLp9sRt4wZ', // gitleaks:allow — synthetic test value
          DB_PASSWORD_APP: 'Ap3kV8nWq5zTy2xB', // gitleaks:allow — synthetic test value
          DB_PASSWORD_WORKER: example,
        }),
      );

      expect(error.issues).toEqual(['DB_PASSWORD_WORKER: password is missing or too weak for production']);
    }
  });

  it('accepts a hardened production bootstrap', () => {
    const config = loadBootstrapConfig({
      APP_ENV: 'production',
      DATABASE_ADMIN_URL: prodUrl('admin'),
      DB_PASSWORD_MIGRATOR: 'Mg7xQ2vLp9sRt4wZ', // gitleaks:allow — synthetic test value
      DB_PASSWORD_APP: 'Ap3kV8nWq5zTy2xB', // gitleaks:allow — synthetic test value
      DB_PASSWORD_WORKER: 'Wk6hJ9cXr4mPs7qD', // gitleaks:allow — synthetic test value
    });

    expect(config.database).toBe('questline');
  });

  it('never echoes a password in its errors', () => {
    const error = configErrorOf(() =>
      loadBootstrapConfig({ ...developmentEnv, APP_ENV: 'production', DB_PASSWORD_APP: 'WeakButSecretValue' }),
    );

    expect(error.message).not.toContain('WeakButSecretValue');
  });
});
