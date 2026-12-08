import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { xpAboveLevel } from '../../src/domain/xp.ts';
import { checkPassword, loadBreachedPasswordFilter } from '../../src/modules/accounts/password-policy.ts';
import { retentionJobs } from '../../src/modules/privacy/retention.ts';

const run = promisify(execFile);
const COMPOSE = ['compose', '-f', 'docker/compose.yml', '-p', 'questline-e2e'];
const MAX_BUFFER = 64 * 1024 * 1024;
const secret = () => randomBytes(24).toString('base64url');
const key = () => randomBytes(32).toString('base64');
const zurichDate = (instant: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich' }).format(instant);
/** The worker polls the outbox every 5 s (`OUTBOX_POLL_MS`). */
const MAIL_WAIT_MS = 30_000;
const DAY_MS = 86_400_000;
/** The notice of the incident-notice drill (ADR-0021), mounted read-only into the maintenance job. */
const NOTICE_FILE = resolve('test/e2e/fixtures/incident-notice.json');

/** Plaintext SMTP to the mail catcher from inside the network: a plaintext server would answer within 2 s. */
const PLAINTEXT_SMTP_PROBE = [
  "const socket = require('node:net').connect(1025, 'mailpit');",
  "let received = '';",
  "socket.setEncoding('latin1');",
  "socket.on('connect', () => socket.write('EHLO probe\\r\\n'));",
  "socket.on('data', (chunk) => { received += chunk; });",
  "socket.on('error', () => undefined);",
  'setTimeout(() => { console.log(JSON.stringify({ smtpReply: /^\\d{3}[ -]/m.test(received) })); process.exit(0); }, 2000);',
].join(' ');

/** The image `docker/compose.yml` builds, and the distroless image its runtime is made of (ADR-0017). */
const APP_IMAGE = 'questline-api:local';
const DISTROLESS_IMAGE = /^ARG RUNTIME_IMAGE=(\S+)$/m.exec(readFileSync('docker/Dockerfile', 'utf8'))?.[1] ?? '';
/** The packages the image build takes out of the distroless image, and how their libraries are called. */
const REMOVED_PACKAGES = ['libssl3t64', 'libzstd1', 'zlib1g'];
const REMOVED_LIBRARIES = /\/(?:libssl|libcrypto|libzstd|libz)\.so[.\d]*$|\/engines-3(?:\/|$)/;

/**
 * Every path of an image outside /app as `[kind, mode and owner, path, content]`: a file's digest, a link's target
 * and whether it leads anywhere. What Docker itself puts into a running container is left out.
 */
const IMAGE_LISTING = [
  "const fs = require('node:fs');",
  "const { createHash } = require('node:crypto');",
  "const fromDocker = ['/app', '/proc', '/sys', '/dev', '/.dockerenv', '/etc/hostname', '/etc/hosts', '/etc/resolv.conf'];",
  'const entries = [];',
  'const walk = (directory) => {',
  '  for (const name of fs.readdirSync(directory)) {',
  "    const path = (directory === '/' ? '' : directory) + '/' + name;",
  '    if (fromDocker.includes(path)) continue;',
  '    const found = fs.lstatSync(path);',
  "    const about = (found.mode & 0o7777).toString(8) + ' ' + found.uid + ':' + found.gid;",
  "    if (found.isSymbolicLink()) entries.push(['link', about, path, fs.readlinkSync(path) + (fs.existsSync(path) ? '' : ' (dangling)')]);",
  "    else if (found.isFile()) entries.push(['file', about, path, createHash('sha256').update(fs.readFileSync(path)).digest('hex')]);",
  "    else entries.push([found.isDirectory() ? 'directory' : 'other', about, path, '']);",
  '    if (found.isDirectory()) walk(path);',
  '  }',
  '};',
  "walk('/');",
  'process.stdout.write(JSON.stringify(entries));',
].join(' ');

/** A random password the offline breach filter accepts: about 1 % of random strings are false positives (ADR-0012). */
function acceptedPassword(): string {
  const breached = loadBreachedPasswordFilter();
  let candidate = secret();
  while (checkPassword(breached, candidate) !== 'ok') candidate = secret();
  return candidate;
}

/** The status of a GET with the given `Host` header, which `fetch` would not send. */
function statusWithHost(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const sent = request(url, { headers: { host } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    sent.on('error', reject);
    sent.end();
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return port;
}

/** Builds the image, starts the Compose stack and checks the running containers [E-06, R-SUP-03, I-02]. */
describe('container smoke test', () => {
  const secrets = {
    POSTGRES_ADMIN_PASSWORD: secret(),
    DB_PASSWORD_MIGRATOR: secret(),
    DB_PASSWORD_APP: secret(),
    DB_PASSWORD_WORKER: secret(),
    LOCAL_KEK: key(),
    BLIND_INDEX_KEY: key(),
    RATE_LIMIT_KEY: key(),
    MAIL_CATCHER_PASSWORD: secret(),
  };
  const env: NodeJS.ProcessEnv = { ...process.env, ...secrets };
  let baseUrl = '';
  let mailUrl = '';

  const compose = (...args: string[]) => run('docker', [...COMPOSE, ...args], { env, maxBuffer: MAX_BUFFER });
  const inApi = (...command: string[]) => compose('exec', '-T', 'api', ...command);
  // The distroless runtime contains no shell or coreutils; Node.js is the only executable.
  const inApiNode = (script: string) => inApi('/nodejs/bin/node', '-e', script);
  const sqlIn = async (database: string, query: string) =>
    (await compose('exec', '-T', 'db', 'psql', '-U', 'postgres', '-d', database, '-tAc', query)).stdout.trim();
  const sql = (query: string) => sqlIn('questline', query);

  interface Request {
    readonly token?: string;
    readonly body?: unknown;
    /** Sends a fresh `Idempotency-Key`, as every create needs. */
    readonly create?: boolean;
    /** Otherwise GET without a body and POST with one. */
    readonly method?: 'DELETE';
  }
  const api = (path: string, { token, body, create = false, method }: Request = {}) =>
    fetch(`${baseUrl}${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(create ? { 'idempotency-key': randomUUID() } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  interface Mail {
    readonly ID: string;
  }
  /** The emails the catcher holds for the address, once there are `count` of them (or the wait is over). */
  const mailsTo = async (address: string, count: number): Promise<readonly Mail[]> => {
    const url = `${mailUrl}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`;
    const deadline = Date.now() + MAIL_WAIT_MS;
    for (;;) {
      const { messages } = (await (await fetch(url)).json()) as { messages: Mail[] };
      if (messages.length >= count || Date.now() > deadline) return messages;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const mailText = async (mail: Mail | undefined) =>
    ((await (await fetch(`${mailUrl}/api/v1/message/${mail?.ID ?? 'none'}`)).json()) as { Text: string }).Text;
  const mailContent = async (mail: Mail) =>
    (await (await fetch(`${mailUrl}/api/v1/message/${mail.ID}`)).json()) as { Subject: string; Text: string };
  const waitFor = async (probe: () => Promise<string>, done: (value: string) => boolean) => {
    let value = await probe();
    for (let attempt = 0; attempt < 60 && !done(value); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      value = await probe();
    }
    return value;
  };

  interface SignedUp {
    readonly email: string;
    readonly password: string;
    readonly accessToken: string;
    readonly id: string;
  }
  /** A new account, verified through the emailed link and signed in. */
  const signedUp = async (label: string): Promise<SignedUp> => {
    const email = `${label}-${randomBytes(6).toString('hex')}@example.test`;
    const password = acceptedPassword();
    await api('/v1/auth/register', {
      body: { email, password, privacy_policy_version: '2026-10-01', age_confirmed: true },
    });
    const [verification] = await mailsTo(email, 1);
    const token = /#token=([\w-]+)/.exec(await mailText(verification))?.[1] ?? 'missing';
    await api('/v1/auth/verify-email', { body: { token } });
    const login = await api('/v1/auth/login', { body: { email, password, client: 'ios' } });
    const { access_token: accessToken } = (await login.json()) as { access_token: string };
    const { id } = (await (await api('/v1/me', { token: accessToken })).json()) as { id: string };
    return { email, password, accessToken, id };
  };
  const loginStatus = async ({ email, password }: SignedUp) =>
    (await api('/v1/auth/login', { body: { email, password, client: 'ios' } })).status;
  /** A maintenance command's summary line: counts only. */
  const summaryOf = ({ stdout }: { stdout: string }, message: string) =>
    JSON.parse(stdout.split('\n').find((line) => line.includes(`"msg":"${message}"`)) ?? '{}') as Record<
      string,
      unknown
    >;

  beforeAll(async () => {
    env['API_PORT'] = String(await freePort());
    env['MAIL_UI_PORT'] = String(await freePort());
    baseUrl = `http://127.0.0.1:${env['API_PORT']}`;
    mailUrl = `http://127.0.0.1:${env['MAIL_UI_PORT']}`;
    await compose('up', '--build', '--detach', '--wait');
  });

  afterAll(async () => {
    await compose('down', '--volumes', '--remove-orphans');
  });

  it('serves readiness from the built image with the security headers', async () => {
    const response = await fetch(`${baseUrl}/health/ready`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('runs the API as a non-root user [E-06]', async () => {
    const { stdout } = await inApiNode('process.stdout.write(String(process.getuid()))');

    expect(stdout.trim()).toMatch(/^[1-9]\d*$/);
  });

  it('has a read-only root filesystem and a writable /tmp [E-06, R-SUP-03]', async () => {
    await expect(inApiNode("require('node:fs').writeFileSync('/app/intruder', 'x')")).rejects.toThrow();
    await expect(inApiNode("require('node:fs').writeFileSync('/tmp/allowed', 'x')")).resolves.toBeDefined();
  });

  it('contains no shell and no package manager [E-06]', async () => {
    await expect(inApi('/bin/sh', '-c', 'true')).rejects.toThrow();
    await expect(inApi('sh', '-c', 'true')).rejects.toThrow();
    await expect(inApi('npm', '--version')).rejects.toThrow();
  });

  it('runs the Node.js release that .nvmrc pins for the toolchain and for CI [T-10, ADR-0017]', async () => {
    const { stdout } = await inApiNode('process.stdout.write(process.version)');

    expect(stdout).toBe(`v${readFileSync('.nvmrc', 'utf8').trim()}`);
  });

  it('is the distroless Node.js image without its system OpenSSL, zstd and zlib: nothing else missing, added or changed [E-06, ADR-0017]', async () => {
    await run('docker', ['pull', '--quiet', DISTROLESS_IMAGE]);
    const listed = async (image: string) => {
      const { stdout } = await run(
        'docker',
        [
          'run',
          '--rm',
          '--user',
          '0',
          '--network',
          'none',
          '--entrypoint',
          '/nodejs/bin/node',
          image,
          '-e',
          IMAGE_LISTING,
        ],
        { maxBuffer: MAX_BUFFER },
      );
      return (JSON.parse(stdout) as [kind: string, about: string, path: string, content: string][]).map((entry) => ({
        path: entry[2],
        line: entry.join(' '),
      }));
    };
    const [distroless, ours] = await Promise.all([listed(DISTROLESS_IMAGE), listed(APP_IMAGE)]);
    const ofRemovedPackage = (path: string) =>
      REMOVED_LIBRARIES.test(path) ||
      REMOVED_PACKAGES.some(
        (name) =>
          path.startsWith(`/usr/share/doc/${name}/`) || path.endsWith(`/${name}`) || path.endsWith(`/${name}.md5sums`),
      );
    const inOurs = new Set(ours.map((entry) => entry.line));
    const inDistroless = new Set(distroless.map((entry) => entry.line));

    // The three packages are gone: their libraries, their other files and their entries in the package list.
    expect(ours.filter((entry) => ofRemovedPackage(entry.path))).toEqual([]);
    expect(distroless.filter((entry) => ofRemovedPackage(entry.path)).length).toBeGreaterThan(20);
    // Nothing else is: what the distroless image has besides them is here, with its content, mode and owner …
    expect(distroless.filter((entry) => !inOurs.has(entry.line) && !ofRemovedPackage(entry.path))).toEqual([]);
    // … and nothing was added, and no link lost what it points to.
    expect(ours.filter((entry) => !inDistroless.has(entry.line))).toEqual([]);
    expect(ours.length).toBeGreaterThan(1000);
  });

  it('keeps what the distroless image sets for its programs: the entry point, the paths, its user [ADR-0017]', async () => {
    interface ImageSettings {
      readonly Entrypoint: string[];
      readonly Env: string[];
      readonly User: string;
    }
    const settings = async (image: string) =>
      JSON.parse(
        (await run('docker', ['image', 'inspect', image, '--format', '{{json .Config}}'])).stdout,
      ) as ImageSettings;
    await run('docker', ['pull', '--quiet', DISTROLESS_IMAGE]);
    const [distroless, ours] = await Promise.all([settings(DISTROLESS_IMAGE), settings(APP_IMAGE)]);

    expect(distroless.Entrypoint).toEqual(['/nodejs/bin/node']);
    expect(ours.Entrypoint).toEqual(distroless.Entrypoint);
    expect(distroless.Env.length).toBeGreaterThan(0);
    expect(ours.Env).toEqual(expect.arrayContaining(distroless.Env));
    expect(ours.User).toBe(`${distroless.User}:${distroless.User}`);
  });

  it('loads libsodium with guarded memory from the only native prebuild left in the image [ADR-0005]', async () => {
    const { stdout } = await inApiNode(
      [
        "const sodium = require('/app/node_modules/sodium-native');",
        "const prebuilds = require('node:fs').readdirSync('/app/node_modules/sodium-native/prebuilds');",
        'const platform = `${process.platform}-${process.arch}`;',
        'process.stdout.write(JSON.stringify({ secure: sodium.sodium_malloc(32).secure, prebuilds, platform }));',
      ].join(' '),
    );
    const result = JSON.parse(stdout) as { secure: boolean; prebuilds: string[]; platform: string };

    expect(result.secure).toBe(true);
    expect(result.prebuilds).toEqual([result.platform]);
  });

  it('keeps the database, the API, the worker and the mail catcher running', async () => {
    const { stdout } = await compose('ps', '--status', 'running', '--services');

    expect(stdout.split(/\r?\n/).filter(Boolean).sort()).toEqual(['api', 'db', 'mailpit', 'worker']);
  });

  it('runs every scheduled job in the worker container with the worker role [R-PRIV-07, A-20, ADR-0009]', async () => {
    // The retention jobs and the daily goal evaluation.
    const expected = String(retentionJobs().length + 1);
    const succeededJobs = () => sql("select count(distinct job_name) from job_runs where status = 'succeeded'");
    let succeeded = await succeededJobs();
    for (let attempt = 0; attempt < 20 && succeeded !== expected; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      succeeded = await succeededJobs();
    }

    expect(succeeded).toBe(expected);
    const { stdout } = await compose('logs', '--no-color', 'worker');
    expect(stdout).toContain('"email_delivery":"on"');
  });

  it('runs the mail catcher with TLS-only SMTP and its web UI on 127.0.0.1 only [E-12, Q-45, I-23]', async () => {
    const { stdout: published } = await compose('port', 'mailpit', '8025');
    const { stdout: probe } = await compose('exec', '-T', 'worker', '/nodejs/bin/node', '-e', PLAINTEXT_SMTP_PROBE);

    expect(published.trim()).toBe(`127.0.0.1:${env['MAIL_UI_PORT'] ?? ''}`);
    expect(JSON.parse(probe)).toEqual({ smtpReply: false });
    // Only requests for the published address are answered, against DNS rebinding.
    expect(await statusWithHost(`${mailUrl}/api/v1/messages`, 'attacker.example')).toBe(403);
  });

  it('registers an account in the built image: one user, its data key, both emails delivered over TLS, nothing logged [R-AUTH-07, R-LOG-02]', async () => {
    const email = `e2e-${randomBytes(6).toString('hex')}@example.test`;
    const password = acceptedPassword();
    const register = (chosen: string) =>
      api('/v1/auth/register', {
        body: { email, password: chosen, privacy_policy_version: '2026-10-01', age_confirmed: true },
      });

    const first = await register(password);
    const again = await register(password);
    const breached = await register('password1234');

    expect([first.status, again.status, breached.status]).toEqual([202, 202, 422]);
    expect(await again.json()).toEqual(await first.json());
    expect(await sql("select (select count(*) from users) || ' ' || (select count(*) from user_keys)")).toBe('1 1');
    // The verification link, and the notice that someone tried again, which never carries a link (A-33).
    const texts = await Promise.all((await mailsTo(email, 2)).map(mailText));
    expect(texts.map((text) => /\/verify-email#token=[\w-]+/.test(text)).sort()).toEqual([false, true]);
    // A sent email leaves the outbox at once; the catcher may hold it a moment before the worker commits that.
    let queued = await sql('select count(*) from email_outbox');
    for (let attempt = 0; attempt < 20 && queued !== '0'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      queued = await sql('select count(*) from email_outbox');
    }
    expect(queued).toBe('0');
    const logs = await compose('logs', '--no-color');
    for (const value of [email, password]) expect(logs.stdout + logs.stderr).not.toContain(value);
  });

  it('takes a new user from sign-up through the emailed link to their stats, data export and account deletion: the app journey [Q-45, R-PRIV-05, R-PRIV-06, I-23]', async () => {
    const email = `journey-${randomBytes(6).toString('hex')}@example.test`;
    const password = acceptedPassword();
    const today = zurichDate(new Date());

    const registered = await api('/v1/auth/register', {
      body: { email, password, privacy_policy_version: '2026-10-01', age_confirmed: true },
    });
    const [verification] = await mailsTo(email, 1);
    const token = /#token=([\w-]+)/.exec(await mailText(verification))?.[1] ?? 'missing';
    const verified = await api('/v1/auth/verify-email', { body: { token } });
    const login = await api('/v1/auth/login', { body: { email, password, client: 'ios' } });
    const { access_token: accessToken } = (await login.json()) as { access_token: string };
    const consent = await api('/v1/me/consents', {
      token: accessToken,
      body: { type: 'goal_content', version: '2026-10-01' },
    });
    const achievement = await api('/v1/achievements', {
      token: accessToken,
      create: true,
      body: { title: 'Run a half marathon', target_date: zurichDate(new Date(Date.now() + 30 * DAY_MS)) },
    });
    const { id: achievementId } = (await achievement.json()) as { id: string };
    const questIds: string[] = [];
    for (const title of ['Run 10 km', 'Run 21 km']) {
      const quest = await api(`/v1/achievements/${achievementId}/quests`, {
        token: accessToken,
        create: true,
        body: { title, type: 'one_time', size: 'M' },
      });
      questIds.push(((await quest.json()) as { id: string }).id);
    }
    const checkIn = (questId = 'missing') =>
      api(`/v1/quests/${questId}/check-ins`, { token: accessToken, create: true, body: { local_date: today } });
    const firstCheckIn = await checkIn(questIds[0]);
    const gamble = await api(`/v1/achievements/${achievementId}/gambles`, {
      token: accessToken,
      create: true,
      body: {},
    });
    const unlock = await checkIn(questIds[1]);
    const stats = await api('/v1/me/stats', { token: accessToken });
    // The login above was the password entry the export needs (R-AUTH-06).
    const exported = await api('/v1/me/export', { token: accessToken });
    const deleted = await api('/v1/me', { token: accessToken, method: 'DELETE' });
    const afterDeletion = await api('/v1/me', { token: accessToken });

    expect(
      [registered, verified, login, consent, achievement, firstCheckIn, gamble, unlock, stats, exported].map(
        (r) => r.status,
      ),
    ).toEqual([202, 204, 200, 201, 201, 201, 201, 201, 200, 200]);
    expect(await gamble.json()).toMatchObject({ status: 'pending', stake: xpAboveLevel(25) });
    // Within 7 × 24 h of its creation an unlock pays no rank bonus and the win pays nothing (A-34).
    expect(await unlock.json()).toMatchObject({ achievement_unlocked: true, gamble: { outcome: 'won', xp_delta: 0 } });
    expect(await stats.json()).toMatchObject({ xp_total: 50, gambles: { won: 1, lost: 0 } });
    expect(await exported.json()).toMatchObject({
      account: { email },
      achievements: [{ title: 'Run a half marathon', status: 'completed', gambles: [{ status: 'won' }] }],
    });
    // Deactivated at once, every session ended, and the owner told the deadline by email (R-PRIV-06, E-13).
    expect([deleted.status, afterDeletion.status]).toEqual([202, 401]);
    const { deletion_scheduled_for: deadline } = (await deleted.json()) as { deletion_scheduled_for: string };
    expect(Math.abs(Date.parse(deadline) - (Date.now() + 30 * DAY_MS))).toBeLessThan(60_000);
    const texts = await Promise.all((await mailsTo(email, 2)).map(mailText));
    expect(texts.filter((text) => text.includes('in 30 Tagen'))).toHaveLength(1);
    const logs = await compose('logs', '--no-color');
    for (const value of [email, password, token]) expect(logs.stdout + logs.stderr).not.toContain(value);
  });

  it('rehearses a restore: a backup, an account deleted for good after it, the restore and the tombstone replay — that account is gone again, the rest kept [Q-13, I-18, RR-4, ADR-0020]', async () => {
    const kept = await signedUp('kept');
    const deleted = await signedUp('deleted');
    const maintenance = (...options: string[]) =>
      compose('run', '--rm', '--no-deps', '-T', ...options, 'migrate', 'dist/maintenance.js', 'replay-after-restore');
    const summary = (output: { stdout: string }) => summaryOf(output, 'replayed after restore');
    const tombstone = () =>
      sql(`select to_char(deleted_at, 'YYYY-MM-DD HH24:MI:SS.US') from deleted_user_tombstones
           where user_id = '${deleted.id}'`);

    // The image's maintenance entrypoint refuses while the API and the worker are connected (ADR-0020).
    const refused = (await maintenance().catch((error: unknown) => error)) as { code?: number; stderr?: string };
    // The backup: a dump of the whole database.
    await compose('exec', '-T', 'db', 'pg_dump', '-U', 'postgres', '-d', 'questline', '-Fc', '-f', '/tmp/q.dump');
    // After it, the account is deleted for good: its request moved 30 days back, and the worker, restarted, runs
    // the hourly hard delete at once.
    const deletion = await api('/v1/me', { token: deleted.accessToken, method: 'DELETE' });
    // And the other account changes its password, which the restore would undo (Q-57).
    const newPassword = acceptedPassword();
    const passwordChange = await api('/v1/me/password', {
      token: kept.accessToken,
      body: { current_password: kept.password, new_password: newPassword },
    });
    await sql(`update users set deactivated_at = deactivated_at - interval '30 days' where id = '${deleted.id}'`);
    await sql("delete from job_runs where job_name = 'purge_deleted_accounts'");
    await compose('restart', 'worker');
    const deletedAt = await waitFor(tombstone, (value) => value !== '');
    // The restore (docs/runbooks/restore.md): the API and the worker stopped, the dump restored into a new database
    // that takes the old one's name, the bootstrap run again for the database's access rights, then the replay.
    await compose('stop', 'api', 'worker');
    await sqlIn('postgres', 'create database questline_restored owner questline_migrator');
    await compose('exec', '-T', 'db', 'pg_restore', '-U', 'postgres', '-d', 'questline_restored', '-e', '/tmp/q.dump');
    await sqlIn('postgres', 'alter database questline rename to questline_replaced');
    await sqlIn('postgres', 'alter database questline_restored rename to questline');
    const bootstrapped = await compose('run', '--rm', '--no-deps', '-T', 'db-init');
    const restoredAccounts = await sql(`select count(*) from users where id in ('${kept.id}', '${deleted.id}')`);
    const source = `REPLACED_DATABASE_URL=postgres://questline_migrator:${secrets.DB_PASSWORD_MIGRATOR}@db:5432/questline_replaced`;
    const replayed = await maintenance('-e', source);
    const again = await maintenance('-e', source);
    await compose('up', '--detach', '--wait', '--no-deps', 'api', 'worker');

    expect(refused.code).toBe(1);
    // Compose reports the run container on stderr as well.
    expect(refused.stderr).toContain('Startup failed (MaintenanceRefusedError: processes_connected).');
    expect([deletion.status, deletedAt === '']).toEqual([202, false]);
    // The backup still holds the account the restore brings back, and the replay deletes it again.
    expect(restoredAccounts).toBe('2');
    expect(passwordChange.status).toBe(204);
    expect(summary(replayed)).toMatchObject({ imported: 1, deleted: 1, passwords: 1, addressConflicts: 0 });
    expect(summary(replayed)['sessions']).toBeGreaterThan(0);
    expect(summary(again)).toMatchObject({ imported: 0, deleted: 0, passwords: 0, sessions: 0 });
    expect(await sql(`select count(*) from users where id = '${deleted.id}'`)).toBe('0');
    // Its tombstone kept its date, so it still expires 35 days after the deletion.
    expect(await tombstone()).toBe(deletedAt);
    // The password changed after the backup works and the restored one does not; the deleted account is gone.
    expect([
      await loginStatus({ ...kept, password: newPassword }),
      await loginStatus(kept),
      await loginStatus(deleted),
    ]).toEqual([200, 401, 401]);
    // As locked down as before the restore: no access to the database for PUBLIC.
    expect(await sqlIn('postgres', "select datacl::text from pg_database where datname = 'questline'")).not.toMatch(
      /[{,]=/,
    );
    for (const output of [replayed, again, bootstrapped]) {
      for (const value of [...Object.values(secrets), kept.id, deleted.id, deleted.email]) {
        expect(output.stdout + output.stderr).not.toContain(value);
      }
    }
  }, 240_000);

  it('rehearses a KEK rotation: every data key re-wrapped under a new KEK, the API and the worker restarted with it [E-11, ADR-0020]', async () => {
    const account = await signedUp('rotating');
    const [previous, next] = [env['LOCAL_KEK'] ?? '', key()];
    const rotate = () =>
      compose(
        ...['run', '--rm', '--no-deps', '-T', '-e', 'KEK_SOURCE=env', '-e', `LOCAL_KEK=${next}`],
        ...['-e', `PREVIOUS_LOCAL_KEK=${previous}`, 'migrate', 'dist/maintenance.js', 'rewrap-data-keys'],
      );

    await compose('stop', 'api', 'worker');
    const rotated = await rotate();
    const again = await rotate();
    // From now on the API and the worker start with the new KEK; Compose recreates them for the changed setting.
    env['LOCAL_KEK'] = next;
    await compose('up', '--detach', '--wait', '--no-deps', 'api', 'worker');
    const login = await api('/v1/auth/login', {
      body: { email: account.email, password: account.password, client: 'ios' },
    });
    const { access_token: token } = (await login.json()) as { access_token: string };
    const me = await api('/v1/me', { token });

    expect(summaryOf(rotated, 'data keys re-wrapped')).toMatchObject({ current: 0, unknown: 0 });
    expect(summaryOf(rotated, 'data keys re-wrapped')['rewrapped']).toBeGreaterThan(0);
    expect(summaryOf(again, 'data keys re-wrapped')).toMatchObject({ rewrapped: 0, unknown: 0 });
    // The address is stored encrypted with the account's data key, which only the new KEK opens now.
    expect([login.status, me.status]).toEqual([200, 200]);
    expect(((await me.json()) as { email: string }).email).toBe(account.email);
    const logs = await compose('logs', '--no-color');
    for (const output of [rotated, again, logs]) {
      for (const value of [previous, next]) expect(output.stdout + output.stderr).not.toContain(value);
    }
  }, 240_000);

  it('rehearses a blind-index key rotation: every address indexed again, the API restarted with the new key [RR-3, ADR-0020]', async () => {
    const account = await signedUp('indexed');
    const [previous, next] = [env['BLIND_INDEX_KEY'] ?? '', key()];
    const reindex = () =>
      compose(
        ...['run', '--rm', '--no-deps', '-T', '-e', 'KEK_SOURCE=env', '-e', `LOCAL_KEK=${env['LOCAL_KEK'] ?? ''}`],
        ...['-e', `BLIND_INDEX_KEY=${next}`, '-e', `PREVIOUS_BLIND_INDEX_KEY=${previous}`],
        ...['migrate', 'dist/maintenance.js', 'reindex-email-blind-index'],
      );
    const accounts = () => sql('select count(*) from users');

    await compose('stop', 'api', 'worker');
    const reindexed = await reindex();
    const again = await reindex();
    env['BLIND_INDEX_KEY'] = next;
    await compose('up', '--detach', '--wait', '--no-deps', 'api', 'worker');
    const before = await accounts();
    const registeredAgain = await api('/v1/auth/register', {
      body: {
        email: account.email,
        password: acceptedPassword(),
        privacy_policy_version: '2026-10-01',
        age_confirmed: true,
      },
    });

    expect(summaryOf(reindexed, 'blind indexes re-indexed')).toMatchObject({ current: 0, unknown: 0 });
    expect(summaryOf(reindexed, 'blind indexes re-indexed')['reindexed']).toBeGreaterThan(0);
    expect(summaryOf(again, 'blind indexes re-indexed')).toMatchObject({ reindexed: 0, unknown: 0 });
    // The API finds the address under the new key: the account signs in, and registering it again adds no account.
    expect(await loginStatus(account)).toBe(200);
    expect([registeredAgain.status, await accounts()]).toEqual([202, before]);
    for (const output of [reindexed, again]) {
      for (const value of [previous, next, account.email]) expect(output.stdout + output.stderr).not.toContain(value);
    }
  }, 240_000);

  it('rehearses an incident notice: previewed, then queued for every account in its language while the service runs, never twice, nothing of it logged [Q-61, S-20, R-LOG-02, ADR-0021]', async () => {
    const french = await signedUp('notice-fr');
    const english = await signedUp('notice-en');
    await sql(`update users set locale = 'fr-CH' where id = '${french.id}'`);
    await sql(`update users set locale = 'en' where id = '${english.id}'`);
    const { incident, notices } = JSON.parse(readFileSync(NOTICE_FILE, 'utf8')) as {
      incident: string;
      notices: Readonly<Record<'de' | 'fr' | 'it' | 'en', { subject: string; body: string }>>;
    };
    const file = ['-v', `${NOTICE_FILE}:/incident/notice.json:ro`, '-e', 'INCIDENT_NOTICE_FILE=/incident/notice.json'];
    const kek = ['-e', 'KEK_SOURCE=env', '-e', `LOCAL_KEK=${env['LOCAL_KEK'] ?? ''}`];
    const notice = (command: string, ...options: string[]) =>
      compose('run', '--rm', '--no-deps', '-T', ...file, ...options, 'migrate', 'dist/maintenance.js', command);
    const received = async ({ email }: SignedUp, subject: string) => {
      const mails = await Promise.all((await mailsTo(email, 2)).map(mailContent));
      return mails.find((mail) => mail.Subject === subject)?.Text.replaceAll('\r\n', '\n') ?? '';
    };
    const accounts = Number(await sql('select count(*) from users'));

    // It only adds rows, so unlike the other maintenance commands it runs while the API and the worker run.
    const previewed = await notice('preview-incident-notice');
    const sent = await notice('send-incident-notice', ...kek);
    const again = await notice('send-incident-notice', ...kek);
    const inFrench = await received(french, notices.fr.subject);
    const inEnglish = await received(english, notices.en.subject);

    const preview = summaryOf(previewed, 'incident notice previewed');
    expect(preview).toMatchObject({ incident, alreadyNotified: 0 });
    expect(Object.values(preview['recipients'] as Record<string, number>).reduce((sum, n) => sum + n, 0)).toBe(
      accounts,
    );
    expect(summaryOf(sent, 'incident notice queued')).toMatchObject({
      incident,
      queued: accounts,
      alreadyNotified: 0,
      unreadable: 0,
    });
    expect(summaryOf(again, 'incident notice queued')).toMatchObject({
      queued: 0,
      alreadyNotified: accounts,
      unreadable: 0,
    });
    // The operator's text between the fixed greeting and the fixed warning against phishing (S-20).
    expect(inFrench).toContain(`Bonjour,\n\n${notices.fr.body}\n\nQuestline ne vous demande jamais votre mot de passe`);
    expect(inEnglish).toContain(`Hello,\n\n${notices.en.body}\n\nQuestline never asks for your password`);
    const logs = await compose('logs', '--no-color');
    for (const output of [previewed, sent, again, logs]) {
      for (const text of Object.values(notices)) {
        expect(output.stdout + output.stderr).not.toContain(text.subject);
        expect(output.stdout + output.stderr).not.toContain(text.body.split('\n')[0]);
      }
    }
    for (const output of [previewed, sent, again]) {
      for (const value of [french.email, english.email, french.id, english.id]) {
        expect(output.stdout + output.stderr).not.toContain(value);
      }
    }
  }, 240_000);

  it('never writes a password to any container log', async () => {
    const { stdout, stderr } = await compose('logs', '--no-color');

    for (const value of Object.values(secrets)) {
      expect(stdout + stderr).not.toContain(value);
    }
  });

  it('refuses to start in production with weak settings and prints no secret [E-08]', async () => {
    const weak = 'WeakSecretValue1';
    const failure = (await run('docker', [
      'run',
      '--rm',
      '-e',
      'APP_ENV=production',
      '-e',
      `DATABASE_URL_APP=postgres://questline_app:${weak}@db/questline`,
      'questline-api:local',
    ]).catch((error: unknown) => error)) as { code?: number; stdout?: string; stderr?: string };

    expect(failure.code).toBe(1);
    expect(failure.stderr).toContain('Invalid configuration');
    expect(`${failure.stdout ?? ''}${failure.stderr ?? ''}`).not.toContain(weak);
  });

  it('refuses to start when the KEK cannot be obtained, naming the reason but never the token [E-11, R-ENC-05]', async () => {
    const token = secret();
    const failure = (await run('docker', [
      'run',
      '--rm',
      ...['-e', 'APP_ENV=development', '-e', 'DATABASE_URL_APP=postgres://questline_app:x@db/questline'],
      ...['-e', 'KEK_SOURCE=onepassword-connect', '-e', 'OP_CONNECT_URL=http://127.0.0.1:9'],
      ...['-e', `OP_CONNECT_TOKEN=${token}`, '-e', 'OP_KEK_VAULT_ID=a1b2c3d4e5f6g7h8i9j0k1l2m3'],
      ...['-e', 'OP_KEK_ITEM_ID=z9y8x7w6v5u4t3s2r1q0p9o8n7'],
      ...['-e', `BLIND_INDEX_KEY=${key()}`, '-e', `RATE_LIMIT_KEY=${key()}`],
      'questline-api:local',
    ]).catch((error: unknown) => error)) as { code?: number; stdout?: string; stderr?: string };

    expect(failure.code).toBe(1);
    expect(failure.stderr?.trim()).toBe('Startup failed (KekSourceError: connect_unreachable).');
    expect(`${failure.stdout ?? ''}${failure.stderr ?? ''}`).not.toContain(token);
  });
});
