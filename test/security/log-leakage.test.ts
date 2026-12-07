import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { LogController, type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RECOVERY_CODES } from '../../src/platform/crypto/recovery-codes.ts';
import { hotp, totpStep } from '../../src/platform/crypto/totp.ts';
import { createSmtpEmailSender } from '../../src/platform/email/smtp-sender.ts';
import { startAccountsApp, TEST_PASSWORD, type AccountsApp } from '../helpers/accounts-app.ts';
import { buildTestApp, LEAKY_ERROR_MESSAGE, UUID_V4, type TestAppOptions } from '../helpers/app.ts';
import { contractInject } from '../helpers/contract.ts';
import { FakeEmailSender, RELAY_DOWN } from '../helpers/fake-email-sender.ts';
import { bearer } from '../helpers/goals.ts';
import {
  captureFile,
  LogCapture,
  registerSensitiveValue,
  requestValues,
  responseValues,
} from '../helpers/log-capture.ts';
import { FASTIFY_MESSAGES, LOG_MESSAGES } from '../helpers/log-catalogue.ts';
import { lineFindings, readCapture, SeededValues } from '../helpers/log-check.ts';
import type { ValueSource } from '../helpers/log-record.ts';
import {
  appsWithoutLogger,
  captureRuleBreaks,
  logCallsOf,
  sourcesUnder,
  unreadLogCallsOf,
} from '../helpers/log-rules.ts';
import { STAND_IN_PASSWORD, STAND_IN_USER, startSmtpStandIn } from '../helpers/smtp-stand-in.ts';
import { fromBase32, totpCode } from '../helpers/totp.ts';

const ALLOWED_REQUEST_LOG_KEYS = [
  'duration_ms',
  'level',
  'method',
  'msg',
  'request_id',
  'route',
  'service',
  'status',
  'time',
];

describe('request logging [R-LOG-01, R-LOG-02, I-02]', () => {
  let app: FastifyInstance | undefined;
  let logs: LogCapture;

  afterEach(async () => {
    await app?.close();
  });

  const start = async (options: Omit<TestAppOptions, 'logCapture'> = {}) => {
    logs = new LogCapture();
    app = await buildTestApp({ ...options, logCapture: logs });
    return app;
  };

  const requestLines = () => logs.records().filter((record) => record['msg'] === 'request completed');

  it('logs one allowlisted line per request with the route pattern, never the raw URL', async () => {
    const server = await start();
    await server.inject({ method: 'GET', url: '/__test/items/ItemIdValue77?token=QueryTokenValue' });

    const lines = requestLines();
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(ALLOWED_REQUEST_LOG_KEYS);
    expect(lines[0]).toMatchObject({
      level: 'info',
      service: 'questline-api',
      request_id: expect.stringMatching(UUID_V4) as unknown,
      method: 'GET',
      route: '/__test/items/:id',
      status: 200,
    });
    expect(logs.text).not.toContain('ItemIdValue77');
    expect(logs.text).not.toContain('QueryTokenValue');
  });

  it('never logs headers, bodies, query strings, tokens or emails', async () => {
    const server = await start();
    await server.inject({
      method: 'POST',
      url: '/__test/echo?email=query@example.test',
      headers: {
        authorization: 'Bearer ql_at_AuthorizationSecretValue',
        cookie: 'sid=CookieSecretValue',
        'x-api-key': 'HeaderSecretValue',
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ password: 'BodyPasswordValue', email: 'body@example.test' }),
    });

    for (const value of [
      'AuthorizationSecretValue',
      'CookieSecretValue',
      'HeaderSecretValue',
      'BodyPasswordValue',
      'body@example.test',
      'query@example.test',
    ]) {
      expect(logs.text).not.toContain(value);
    }
    expect(requestLines()[0]).toMatchObject({ method: 'POST', route: '/__test/echo', status: 200 });
  });

  it('logs unexpected errors by name and code only', async () => {
    const server = await start();
    await server.inject({ method: 'GET', url: '/__test/boom' });

    const errorLine = logs.records().find((record) => record['level'] === 'error');
    expect(errorLine).toMatchObject({ msg: 'request failed', err: { name: 'Error' } });
    expect(logs.text).not.toContain(LEAKY_ERROR_MESSAGE);
    expect(logs.text).not.toContain('secret.ts');
    expect(requestLines()[0]).toMatchObject({ route: '/__test/boom', status: 500 });
  });

  it('logs unmatched routes without their path', async () => {
    const server = await start();
    await server.inject({ method: 'GET', url: '/users/alice@example.test/secrets' });

    expect(requestLines()[0]).toMatchObject({ route: null, status: 404 });
    expect(logs.text).not.toContain('alice@example.test');
  });

  it('does not log successful health probes, which arrive every few seconds [Q-28]', async () => {
    const server = await start();
    await server.inject({ method: 'GET', url: '/health/live' });
    await server.inject({ method: 'GET', url: '/health/ready' });

    expect(requestLines()).toEqual([]);
  });

  it('has one line of Fastify’s own, for a request that arrives while the app closes, as catalogued', async () => {
    const server = await start();
    // What Fastify does with such a request before any route runs (lib/route.js), on the logger it makes for a request.
    new LogController().serviceUnavailable(server.log.child({ request_id: randomUUID() }), server);

    const lines = logs.records();
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(['level', 'msg', 'request_id', 'res', 'service', 'time']);
    expect(lines[0]).toMatchObject({ level: 'info', res: { statusCode: 503 } });
    expect(Object.keys(FASTIFY_MESSAGES)).toEqual([lines[0]?.['msg']]);
    expect(lineFindings(logs.text, new SeededValues(new Map()))).toEqual([]);
  });

  it('still logs a failed readiness probe: its 503 request line and a warning [Q-28]', async () => {
    const server = await start({ readiness: () => Promise.resolve(false) });
    await server.inject({ method: 'GET', url: '/health/ready' });

    expect(requestLines()).toMatchObject([{ route: '/health/ready', status: 503 }]);
    expect(logs.records().filter((record) => record['level'] === 'warn')).toMatchObject([
      { msg: 'readiness check reported not ready' },
    ]);
  });
});

/**
 * The capture of the whole run (R-LOG-02): what the tests of this project log goes to one file for each process, with
 * everything the run seeded, and the global teardown fails the run when a line holds what it must not
 * (`test/helpers/log-check.ts`, whose own tests are in `log-capture.test.ts`). Here: that the lines and the values
 * of this very process arrive there, and that no test gets round the capture.
 */
describe('the log capture of the run [R-LOG-02, I-02]', () => {
  const JSON_BODY = { 'content-type': 'application/json' };
  const TOKEN = `ql_at_${'cH41n_'.repeat(7)}x`;
  /** What this process has written to the capture of the run so far. */
  const captured = () => {
    const { lines, values } = readCapture([captureFile]);
    return {
      lines: lines.map(({ text, testFile }) => ({ testFile, record: JSON.parse(text) as Record<string, unknown> })),
      sourcesOf: (value: string): ValueSource[] => [...(values.get(value) ?? [])].sort(),
    };
  };
  let app: FastifyInstance;

  beforeAll(async () => {
    // No capture of its own: the helper's logger, which was silent once.
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('takes a request sent through the standard helper: its log line, and the personal value of its body', async () => {
    const response = await contractInject(app, {
      method: 'POST',
      url: '/__test/validate',
      headers: JSON_BODY,
      payload: JSON.stringify({ email: 'Chain value 4711, not an address' }),
    });

    expect(response.statusCode).toBe(400);
    const problem = response.json<{ request_id: string; title: string; instance: string }>();
    const requestId = problem.request_id;
    const { lines, sourcesOf } = captured();
    expect(lines.filter(({ record }) => record['request_id'] === requestId)).toEqual([
      {
        testFile: 'test/security/log-leakage.test.ts',
        record: expect.objectContaining({
          service: 'questline-api',
          msg: 'request completed',
          route: '/__test/validate',
          status: 400,
        }) as unknown,
      },
    ]);
    expect(sourcesOf('Chain value 4711, not an address')).toEqual(['request']);
    // What the response says is registered as well, but not the path that it repeats: the line holds the route.
    expect(sourcesOf(problem.title)).toEqual(['response']);
    expect(sourcesOf(requestId)).toEqual(['response']);
    expect(problem.instance).toBe('/__test/validate');
    expect(sourcesOf(problem.instance)).toEqual([]);
  });

  it('registers what a request carries and what its response returns, however the request is sent', async () => {
    const echoed = await app.inject({
      method: 'POST',
      url: '/__test/echo?note=Query+value+0815',
      headers: { ...JSON_BODY, authorization: 'Bearer chain-credentials-0815', cookie: 'sid=ChainCookie0815' },
      payload: JSON.stringify({ title: 'Body value 0815', nested: [{ token: TOKEN }] }),
    });
    const address = '203.0.113.77';
    await new Promise<void>((resolve, reject) => {
      const request = { method: 'GET', url: '/__test/ip', query: { note: 'Callback value 0815' } } as const;
      app.inject({ ...request, remoteAddress: address }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    await app.inject('/__test/ok?note=String%20value%200815');

    expect(echoed.json()).toEqual({ received: { title: 'Body value 0815', nested: [{ token: TOKEN }] } });
    const { sourcesOf } = captured();
    for (const value of [
      'Query value 0815',
      'chain-credentials-0815',
      'ChainCookie0815',
      'Callback value 0815',
      'String value 0815',
    ]) {
      expect(sourcesOf(value), value).toEqual(['request']);
    }
    // The body came back, and the address of the sender came in a response alone.
    expect(sourcesOf('Body value 0815')).toEqual(['request', 'response']);
    expect(sourcesOf(TOKEN)).toEqual(['request', 'response']);
    expect(sourcesOf(address)).toEqual(['response']);
    expect(sourcesOf(String(echoed.headers['content-type']))).toEqual(['response']);
  });

  it('counts as content whatever a response carries besides its status and the path of its request', async () => {
    const request = { method: 'POST', url: '/__test/echo?note=in+the+query', headers: JSON_BODY } as const;
    const body = { title: 'a title', count: 20000, done: true, none: null, parts: [{ link: `https://app/#${TOKEN}` }] };
    const response = await app.inject({ ...request, payload: JSON.stringify(body) });

    const carried = responseValues(response, request);

    expect(carried).toEqual(expect.arrayContaining(['a title', '20000', `https://app/#${TOKEN}`, TOKEN]));
    expect(carried).toEqual(expect.arrayContaining(Object.values(response.headers).map(String)));
    expect(carried).not.toContain('true');
    // A problem document repeats the path of its request; a body that is not JSON is read as a request's is.
    const refused = await app.inject({ method: 'POST', url: '/__test/validate?note=x', payload: { email: 1 } });
    expect(refused.json()).toMatchObject({ instance: '/__test/validate' });
    expect(responseValues(refused, { method: 'POST', url: '/__test/validate?note=x' })).not.toContain(
      '/__test/validate',
    );
    expect(responseValues(refused, '/__test/ok')).toContain('/__test/validate');
    const text = {
      ...response,
      payload: 'plain "quoted" text',
      headers: {},
      cookies: [{ name: 'sid', value: 'c00kie' }],
    };
    expect(responseValues(text, request).sort()).toEqual(
      [' text', 'c00kie', 'plain ', 'plain "quoted" text', 'quoted'].sort(),
    );
  });

  it('counts as personal content whatever a request carries besides its method and its path', () => {
    const carried = requestValues({
      method: 'PATCH',
      url: '/v1/quests/3d0c8f4e-7a55-4c1b-9e2f-6b1a0c9d8e7f?cursor=Y3Vyc29y&note=two+words%21#fragment',
      query: { limit: '20', tag: ['first', 'second'] },
      headers: {
        authorization: 'Bearer credentials',
        cookie: 'sid=cookie-one; theme=cookie-two',
        'x-api-key': 'header-value',
        'x-forwarded-for': ['203.0.113.7', '198.51.100.9'],
        'content-length': 42,
      },
      cookies: { session: 'cookie-three', other: { value: 'cookie-four', path: '/' } },
      payload: JSON.stringify({ title: 'a title', target: 20000, done: true, none: null, parts: [{ note: 'deep' }] }),
    });

    expect(carried.sort()).toEqual(
      [
        ...['Y3Vyc29y', 'two words!', '20', 'first', 'second'],
        ...['credentials', 'cookie-one', 'cookie-two', 'header-value', '203.0.113.7', '198.51.100.9', '42'],
        ...['cookie-three', 'cookie-four'],
        ...['a title', '20000', 'deep'],
      ].sort(),
    );
  });

  it('reads a body in every form that a test can send it in', () => {
    const body = { title: 'a title', parts: ['one', 2] };
    const values = ['a title', 'one', '2'];

    expect(requestValues({ url: '/', payload: body }).sort()).toEqual(values.sort());
    expect(requestValues({ url: '/', body: JSON.stringify(body) }).sort()).toEqual(values.sort());
    expect(requestValues({ url: '/', payload: Buffer.from(JSON.stringify(body)) }).sort()).toEqual(values.sort());
    expect(requestValues({ url: '/', payload: '"only a string"' })).toEqual(['only a string']);
    // Not JSON: the text as a whole, and what stands between double quotes.
    expect(requestValues({ url: '/', payload: '{"title": "cut off' })).toEqual(
      expect.arrayContaining(['{"title": "cut off', 'title', 'cut off']),
    );
    expect(requestValues({ url: '/', payload: 'title=a+title' })).toEqual(['title=a+title']);
    expect(requestValues({ url: { pathname: '/v1/quests', query: 'note=in+the+url' } })).toEqual(['in the url']);
    expect(requestValues('/v1/quests?note=a%20string')).toEqual(['a string']);
    expect(requestValues({ method: 'GET', url: '/v1/quests/not-a-value' })).toEqual([]);
    // A stream is the one body that is not read: reading it would take it from the request.
    expect(requestValues({ url: '/', payload: Readable.from(['{"title":"streamed"}']) })).toEqual([]);
  });

  it('registers what a worker sent or tried to send, and the secret of an authenticator app', async () => {
    const message = { to: 'chain-worker@example.test', subject: 'Reset', text: `https://app/#token=${TOKEN}\n` };
    const base32 = 'CHAINVALUE234567CHAINVALUE234567';

    await expect(new FakeEmailSender().failNext(RELAY_DOWN).send(message)).rejects.toBe(RELAY_DOWN);
    totpCode(base32, new Date(0));
    registerSensitiveValue('Inserted past the API 0815');

    const { sourcesOf } = captured();
    expect(sourcesOf('chain-worker@example.test')).toEqual(['email']);
    expect(sourcesOf(TOKEN)).toContain('email');
    expect(sourcesOf(base32)).toEqual(['account']);
    expect(sourcesOf('Inserted past the API 0815')).toEqual(['test']);
    expect(sourcesOf(LEAKY_ERROR_MESSAGE)).toEqual(['test']);
  });

  it('registers what reaches the SMTP stand-in, and the password of the relay', async () => {
    const standIn = await startSmtpStandIn({ tls: 'starttls' });
    const sender = createSmtpEmailSender(
      {
        host: '127.0.0.1',
        port: standIn.port,
        tls: 'starttls',
        user: STAND_IN_USER,
        password: STAND_IN_PASSWORD,
        from: 'no-reply@questline.test',
      },
      { ca: standIn.cert },
    );
    const token = `ql_vt_${'sMtP_'.repeat(8)}xyz`;

    await sender.send({ to: 'chain-relay@example.test', subject: 'Verify', text: `https://app/#token=${token}\n` });
    sender.close();
    await standIn.close();

    const { sourcesOf } = captured();
    expect(sourcesOf('chain-relay@example.test')).toEqual(['email']);
    expect(sourcesOf(token)).toEqual(['email']);
    expect(sourcesOf(STAND_IN_PASSWORD)).toEqual(['account']);
  });

  describe('with accounts', () => {
    let ctx: AccountsApp;

    beforeAll(async () => {
      ctx = await startAccountsApp();
    });

    afterAll(async () => {
      await ctx.close();
    });

    it('registers the address and the password of an account, and what its emails and its login carry', async () => {
      const { email, password } = await ctx.account();
      const login = await ctx.post('/v1/auth/login', { email, password, client: 'ios' });
      const queued = (await ctx.emails()).find(({ payload }) => payload.to === email);

      expect(login.statusCode).toBe(200);
      const tokens = login.json<{ access_token: string; refresh_token: string }>();
      const { lines, sourcesOf } = captured();
      expect(sourcesOf(email)).toEqual(['account', 'email', 'request']);
      expect(sourcesOf(TEST_PASSWORD)).toEqual(['account', 'request']);
      expect(sourcesOf(queued?.payload.token ?? '')).toEqual(['email', 'request']);
      expect(sourcesOf(tokens.access_token)).toEqual(['response']);
      expect(sourcesOf(tokens.refresh_token)).toEqual(['response']);
      // The app's logger was silent once, too: now the run has the lines of the three requests.
      const routes = lines.map(({ record }) => record['route']);
      expect(routes.filter((route) => typeof route === 'string' && route.startsWith('/v1/auth/'))).toEqual([
        '/v1/auth/register',
        '/v1/auth/verify-email',
        '/v1/auth/login',
      ]);
    });

    it('registers the secrets that a response shows once, whatever the test does with them', async () => {
      const { email, password } = await ctx.account();
      const login = await ctx.post('/v1/auth/login', { email, password, client: 'ios' });
      const authorized = bearer(login.json<{ access_token: string }>().access_token);
      const start = async () => {
        const started = await contractInject(ctx.app, { method: 'POST', url: '/v1/me/totp', headers: authorized });
        return started.json<{ secret: string; otpauth_uri: string }>();
      };
      // The first secret is replaced before anything is done with it; of the second, the code is worked out here,
      // not by the helper that registers a secret itself.
      const [unused, enrolment] = [await start(), await start()];
      const code = hotp(fromBase32(enrolment.secret), totpStep(ctx.clock.now()));
      const confirmed = await contractInject(ctx.app, {
        method: 'POST',
        url: '/v1/me/totp/confirm',
        headers: { ...authorized, ...JSON_BODY },
        payload: JSON.stringify({ code }),
      });

      expect(confirmed.statusCode).toBe(200);
      const codes = confirmed.json<{ recovery_codes: string[] }>().recovery_codes;
      expect(codes).toHaveLength(RECOVERY_CODES.count);
      const { sourcesOf } = captured();
      for (const secret of [unused.secret, unused.otpauth_uri, enrolment.secret, enrolment.otpauth_uri, ...codes]) {
        expect(sourcesOf(secret), secret).toEqual(['response']);
      }
      // What the capture of the run is searched for: the secret as it is, and every code also without its hyphens.
      const { values } = readCapture([captureFile]);
      const held = (text: string) => new SeededValues(values).in([text.toLowerCase()]).map(({ value }) => value);
      expect(held(`a line with ${unused.secret} in it`)).toContain(unused.secret);
      for (const shown of codes) {
        expect(held(`a line with ${shown.replaceAll('-', '')} in it`), shown).toEqual([shown]);
      }
    });
  });

  it('finds in the files under test/ none of the ways round the capture that the static rules report', () => {
    const tests = sourcesUnder('test', (file) => file.startsWith('test/e2e/'));

    expect(tests.map(({ file }) => file)).toEqual(
      expect.arrayContaining(['test/helpers/accounts-app.ts', 'test/perf/run.ts', 'test/security/log-leakage.test.ts']),
    );
    expect(tests.filter(({ file }) => file.startsWith('test/e2e/'))).toEqual([]);
    expect(tests.flatMap(captureRuleBreaks)).toEqual([]);
    // An app without a logger has none, so code of src/ on it would log to nowhere, and the syntax does not show what
    // a test puts on an app. Each file listed here has such an app with routes of its test alone.
    expect([...new Set(tests.flatMap(appsWithoutLogger).map((where) => where.replace(/:\d+$/, '')))]).toEqual([
      'test/contract/contract-harness.test.ts',
      'test/security/log-capture.test.ts',
    ]);
  });

  it('lists in the catalogue exactly the messages that src/ logs, each a fixed text at its level', () => {
    const sources = sourcesUnder('src', (file) => file.endsWith('.test.ts'));
    const calls = sources.flatMap(logCallsOf);

    // A call that the rule cannot read would keep a message or a field from this comparison.
    expect(sources.flatMap(unreadLogCallsOf)).toEqual([]);
    expect(calls.filter(({ message }) => message === undefined)).toEqual([]);
    expect([...new Set(calls.map(({ level, message }) => `${level}: ${message ?? ''}`))].sort()).toEqual(
      Object.entries(LOG_MESSAGES)
        .map(([message, { level }]) => `${level}: ${message}`)
        .sort(),
    );
  });
});
