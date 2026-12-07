import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, inject, it } from 'vitest';
import { NOT_YET_IMPLEMENTED } from '../contract/not-yet-implemented.ts';
import { base32 } from '../../src/platform/crypto/base32.ts';
import { issueRecoveryCodes } from '../../src/platform/crypto/recovery-codes.ts';
import { issueToken, TOKEN_KINDS, type TokenKind } from '../../src/platform/crypto/tokens.ts';
import { newTotpSecret } from '../../src/platform/crypto/totp.ts';
import setup, { endOfRunProblems } from '../helpers/global-setup.ts';
import { FASTIFY_MESSAGES, LINE_FIELDS, LOG_MESSAGES } from '../helpers/log-catalogue.ts';
import {
  captureFilesIn,
  checkCapture,
  lineFindings,
  logCaptureProblems,
  notSearched,
  readCapture,
  SeededValues,
  SHORTEST_SEARCHED,
  type FindingKind,
} from '../helpers/log-check.ts';
import { captureRecord, tokensIn, type CaptureRecord, type ValueSource } from '../helpers/log-record.ts';
import {
  appsWithoutLogger,
  captureRuleBreaks,
  loadedBy,
  logCallsOf,
  unreadLogCallsOf,
  WRITTEN_BY_THE_LOGGER,
} from '../helpers/log-rules.ts';
import { spec, specOperations } from '../helpers/openapi.ts';

/**
 * The checking functions of the run's log capture, on made-up lines and in directories of their own: no line here
 * goes to the capture of this run, which the global teardown checks. This file imports nothing that loads the
 * capture (`log-capture.ts`): its last test shows that the capture is there all the same.
 */

const REQUEST_ID = '3d0c8f4e-7a55-4c1b-9e2f-6b1a0c9d8e7f';
const EVERY_LINE = { level: 'info', time: '2026-12-07T10:15:30.123Z', service: 'questline-api' };
const lineOf = (fields: Record<string, unknown>): string => `${JSON.stringify({ ...EVERY_LINE, ...fields })}\n`;
const requestLine = (fields: Record<string, unknown> = {}): string =>
  lineOf({
    request_id: REQUEST_ID,
    method: 'POST',
    route: '/v1/auth/login',
    status: 200,
    duration_ms: 12,
    msg: 'request completed',
    ...fields,
  });
const failedLine = (code: string): string =>
  lineOf({ level: 'error', request_id: REQUEST_ID, err: { name: 'PostgresError', code }, msg: 'request failed' });

const seeded = (source: ValueSource, ...values: string[]): SeededValues =>
  new SeededValues(new Map(values.map((value) => [value, new Set([source])])));
const NOTHING = seeded('test');
const kindsOf = (line: string, values: SeededValues = NOTHING): FindingKind[] =>
  lineFindings(line, values).map(({ kind }) => kind);
const whatOf = (line: string, values: SeededValues = NOTHING): string[] =>
  lineFindings(line, values).map(({ what }) => what);

const TOKEN = `ql_at_${'Ab3_'.repeat(10)}xyz`;

describe('the check of a captured log line [R-LOG-02, I-02]', () => {
  it('finds nothing in the lines that the API and the worker rightly write', () => {
    for (const line of [
      requestLine(),
      requestLine({ method: 'GET', route: '/v1/quests/:questId', status: 404 }),
      requestLine({ method: 'GET', route: '/__test/items/:id' }),
      requestLine({ method: 'GET', route: null, status: 404 }),
      failedLine('23505'),
      lineOf({ level: 'error', request_id: REQUEST_ID, err: { name: 'Error' }, msg: 'request failed' }),
      lineOf({ level: 'warn', request_id: REQUEST_ID, scope: 'email-login', msg: 'rate limited' }),
      lineOf({ service: 'questline-worker', job: 'purge_expired_sessions', processed: 3, msg: 'job finished' }),
      lineOf({ service: 'questline-worker', template: 'verify_email', msg: 'email sent' }),
      lineOf({
        service: 'questline-maintenance',
        command: 'preview-incident-notice',
        incident: '2026-12-mail-relay',
        recipients: { de: 3, fr: 0, it: 0, en: 1 },
        alreadyNotified: 0,
        msg: 'incident notice previewed',
      }),
    ]) {
      expect(lineFindings(line, NOTHING), line).toEqual([]);
    }
  });

  it('finds nothing in the one line that Fastify writes itself, and compares it with no log call of src/', () => {
    const [message = ''] = Object.keys(FASTIFY_MESSAGES);
    const closing = (fields: Record<string, unknown> = {}): string =>
      lineOf({ request_id: REQUEST_ID, res: { statusCode: 503 }, msg: message, ...fields });

    expect(message).toBe('request aborted - refusing to accept new requests as server is closing');
    expect(lineFindings(closing(), NOTHING)).toEqual([]);
    expect(Object.keys(LOG_MESSAGES)).not.toContain(message);

    expect(kindsOf(closing({ res: { statusCode: 500 } }))).toEqual(['a value outside its shape']);
    expect(kindsOf(closing({ level: 'error' }))).toEqual(['a value outside its shape']);
    expect(whatOf(closing({ req: { url: '/v1/quests?cursor=abc' } }))).toEqual(['req.url']);
    expect(whatOf(closing({ res: { statusCode: 503, headers: {} } }))).toEqual(['res.headers']);
  });

  it('(a) reports what is not one JSON object, and not a line that is one', () => {
    for (const written of [
      'Server listening at http://127.0.0.1:3000\n',
      '["request completed"]\n',
      '"request completed"\n',
      requestLine().slice(0, 40),
      `${requestLine()}${requestLine()}`,
    ]) {
      expect(kindsOf(written), written).toContain('not one JSON object');
    }

    expect(kindsOf(requestLine())).not.toContain('not one JSON object');
    expect(kindsOf(requestLine().trimEnd())).not.toContain('not one JSON object');
  });

  it('(b) reports a message that the catalogue does not list, and none that it lists', () => {
    expect(kindsOf(lineOf({ msg: 'user logged in' }))).toEqual(['a message outside the catalogue']);
    expect(kindsOf(lineOf({ msg: 'request completed for ada' }))).toEqual(['a message outside the catalogue']);
    expect(kindsOf(lineOf({ request_id: REQUEST_ID }))).toEqual(['a message outside the catalogue']);

    for (const [message, { level }] of Object.entries(LOG_MESSAGES)) {
      const kinds = kindsOf(lineOf({ level, msg: message }));
      expect(kinds, message).not.toContain('a message outside the catalogue');
    }
  });

  it('(b) reports a field that the catalogue does not list with the message, also inside an object', () => {
    expect(whatOf(requestLine({ user_id: REQUEST_ID }))).toEqual(['user_id']);
    expect(kindsOf(requestLine({ url: '/v1/quests' }))).toEqual(['a field outside the catalogue']);
    expect(whatOf(lineOf({ msg: 'stopped', processed: 1 }))).toEqual(['processed']);
    const withMessage = lineOf({
      level: 'error',
      request_id: REQUEST_ID,
      err: { name: 'Error', message: 'relation does not exist', stack: 'Error\n at x' },
      msg: 'request failed',
    });
    expect(whatOf(withMessage)).toEqual(['err.message', 'err.stack']);

    expect(kindsOf(requestLine())).toEqual([]);
  });

  it('(b) reports a value outside the shape of its field, and a level that is not the message’s', () => {
    for (const [fields, field] of [
      [{ route: '/v1/quests/7b0d6b7e' }, 'route'],
      [{ route: '/__test/items/ItemIdValue77' }, 'route'],
      [{ method: 'FETCH' }, 'method'],
      [{ status: '200' }, 'status'],
      [{ status: 700 }, 'status'],
      [{ duration_ms: 1.5 }, 'duration_ms'],
      [{ request_id: 'client-chosen-id' }, 'request_id'],
      [{ request_id: REQUEST_ID.toUpperCase() }, 'request_id'],
      [{ level: 'debug' }, 'level'],
      [{ time: 'yesterday' }, 'time'],
      [{ service: 'questline' }, 'service'],
    ] as const) {
      const findings = lineFindings(requestLine(fields), NOTHING);
      expect(findings, field).toMatchObject([{ kind: 'a value outside its shape', message: 'request completed' }]);
      expect(findings[0]?.what.startsWith(`${field}: `), findings[0]?.what).toBe(true);
    }
    // Free text is no shape: an error code is one word.
    expect(kindsOf(failedLine('duplicate key value'))).toEqual(['a value outside its shape']);
    expect(kindsOf(lineOf({ msg: 'email sent', template: 'welcome' }))).toEqual(['a value outside its shape']);

    expect(kindsOf(failedLine('ECONNREFUSED'))).toEqual([]);
  });

  it('(c) reports a token by its format, whatever the field, and none in a line without one', () => {
    // One word of letters, digits and underscores fits the shape of an error code: only the format tells.
    const wordToken = `ql_rt_${'a1B2'.repeat(10)}xyz`;
    expect(lineFindings(failedLine(wordToken), NOTHING)).toEqual([
      { kind: 'a token', message: 'request failed', what: wordToken },
    ]);
    expect(kindsOf(failedLine(wordToken.toUpperCase()))).toEqual(['a token']);
    expect(kindsOf(lineOf({ msg: `sent ${TOKEN}` }))).toContain('a token');
    expect(kindsOf(requestLine({ route: `/v1/x?token=${TOKEN}` }))).toContain('a token');
    // The start of a token is one too: the prefix and eight characters of the secret.
    expect(kindsOf(failedLine('ql_vt_abcdefgh'))).toEqual(['a token']);

    expect(kindsOf(failedLine('ql_vt_abc'))).toEqual([]);
    expect(kindsOf(requestLine())).not.toContain('a token');
  });

  it('(c) knows the format of every kind of token that src/ issues', () => {
    const kinds = Object.keys(TOKEN_KINDS) as TokenKind[];
    expect(kinds.length).toBeGreaterThanOrEqual(5);
    for (const kind of kinds) {
      const { token } = issueToken(kind);

      expect(kindsOf(lineOf({ msg: `sent ${token}` })), kind).toEqual(['a message outside the catalogue', 'a token']);
      expect(tokensIn(`Open https://app.example.test/verify?token=${token} within 30 minutes.`), kind).toEqual([token]);
    }
  });

  it('(d) reports an email address by its shape, and none in a line without one', () => {
    expect(kindsOf(lineOf({ msg: 'email sent', template: 'verify_email', to: 'ada@example.test' }))).toEqual([
      'a field outside the catalogue',
      'an email address',
    ]);
    expect(whatOf(requestLine({ route: '/users/Ada.Lovelace+q@example.test/secrets' }))).toContain(
      '/users/Ada.Lovelace+q@example.test/secrets',
    );
    expect(kindsOf(lineOf({ msg: 'email sent to <ada@localhost>' }))).toContain('an email address');
    expect(kindsOf('ada%40example.test\n')).toContain('an email address');
    expect(kindsOf('ada%2540example.test\n')).toContain('an email address');

    expect(kindsOf(requestLine())).not.toContain('an email address');
    expect(kindsOf(lineOf({ msg: 'email sent', template: 'verify_email' }))).toEqual([]);
  });

  it('(e) reports a registered value, and none where the value is not registered', () => {
    // A one-word value fits the shape of an error code: only the registry tells.
    const oneWord = 'Tr0ub4dor3xyz';
    expect(lineFindings(failedLine(oneWord), seeded('account', oneWord))).toEqual([
      { kind: 'a registered value', message: 'request failed', what: `"${oneWord}", known from: account` },
    ]);
    const title = 'Read twenty pages a day';
    expect(kindsOf(lineOf({ msg: `achievement created: ${title}` }), seeded('request', title))).toEqual([
      'a message outside the catalogue',
      'a registered value',
    ]);

    expect(kindsOf(failedLine(oneWord))).toEqual([]);
    expect(kindsOf(failedLine(oneWord), seeded('account', 'AnotherPassw0rd'))).toEqual([]);
  });

  it('(e) finds a value at the start and at the end of a line, and one of the shortest length', () => {
    const value = 'x'.repeat(SHORTEST_SEARCHED - 1);
    const shortest = `${value}y`;
    expect(shortest).toHaveLength(SHORTEST_SEARCHED);

    expect(kindsOf(shortest, seeded('test', shortest))).toContain('a registered value');
    expect(kindsOf(`${shortest} and more`, seeded('test', shortest))).toContain('a registered value');
    expect(kindsOf(`before ${shortest}`, seeded('test', shortest))).toContain('a registered value');
    expect(kindsOf(`before ${shortest}`, seeded('test', value))).not.toContain('a registered value');
  });

  it('(e) finds a value that is JSON-escaped, URL-encoded, in another case or in another Unicode form', () => {
    const title = 'Lies "Krieg und Frieden"\n\tBand 1 für Zoë';
    const values = seeded('request', title);
    const found = (text: string) => kindsOf(text, values).includes('a registered value');

    expect(found(lineOf({ msg: title }))).toBe(true);
    const umlauts = { ü: String.raw`\u00fc`, ë: String.raw`\u00EB` };
    expect(found(lineOf({ msg: title }).replaceAll(/[üë]/g, (letter) => umlauts[letter as 'ü' | 'ë']))).toBe(true);
    expect(found(lineOf({ msg: encodeURIComponent(title) }))).toBe(true);
    expect(found(lineOf({ msg: encodeURIComponent(title).toLowerCase() }))).toBe(true);
    expect(found(lineOf({ msg: new URLSearchParams({ title }).toString() }))).toBe(true);
    expect(found(lineOf({ msg: title.toUpperCase() }))).toBe(true);
    expect(found(lineOf({ msg: title.toLowerCase() }))).toBe(true);
    expect(found(lineOf({ msg: title.normalize('NFD') }))).toBe(true);
    expect(found(lineOf({ msg: `  ${title}  ` }))).toBe(true);

    expect(found(lineOf({ msg: title.replace('Krieg', 'Sieg') }))).toBe(false);
    expect(found(lineOf({ msg: title.slice(0, 12) }))).toBe(false);
  });

  it('(d) and (e) read a line that was percent-encoded more than once, up to four times', () => {
    const address = 'ada@example.test';
    const values = seeded('account', address);
    const encoded = (times: number): string =>
      Array.from({ length: times }).reduce<string>((text) => encodeURIComponent(text), address);

    expect(encoded(2)).toBe('ada%2540example.test');
    for (const times of [1, 2, 3, 4]) {
      expect(kindsOf(`${encoded(times)}\n`, values), encoded(times)).toEqual([
        'not one JSON object',
        'an email address',
        'a registered value',
      ]);
    }
    expect(kindsOf(`${encoded(5)}\n`, values)).toEqual(['not one JSON object']);
  });

  it('(e) reads a form-encoded value, with a plus for a space and an encoded plus', () => {
    const values = seeded('request', 'a+b cdef');
    const found = (text: string) => kindsOf(text, values).includes('a registered value');

    expect(new URLSearchParams({ note: 'a+b cdef' }).toString()).toBe('note=a%2Bb+cdef');
    expect(found('note=a%2Bb+cdef')).toBe(true);
    expect(found('note=a%2Bb%20cdef')).toBe(true);
    expect(found('note=a+b%20cdef')).toBe(true);
    expect(found('note=a+b cdef')).toBe(true);
    // The whole form-encoded text, percent-encoded once more.
    expect(encodeURIComponent('note=a%2Bb+cdef')).toBe('note%3Da%252Bb%2Bcdef');
    expect(found('note%3Da%252Bb%2Bcdef')).toBe(true);

    expect(found('note=a+b+cdef')).toBe(false);
    expect(found('note=a%2Bb+cdeg')).toBe(false);
  });

  it('(e) finds a value that is shown in groups without its hyphens and spaces, and says so', () => {
    const code = 'ABCD-EFGH-JKMN-PQRS';
    const values = seeded('response', code);
    const withoutThem = `"${code}" without its hyphens and spaces, known from: response`;

    expect(lineFindings(failedLine('ABCDEFGHJKMNPQRS'), values)).toEqual([
      { kind: 'a registered value', message: 'request failed', what: withoutThem },
    ]);
    expect(whatOf(failedLine('abcdefghjkmnpqrs'), values)).toEqual([withoutThem]);
    expect(whatOf(failedLine('ABCDEFGHJKMNPQRS'), seeded('response', 'ABCD EFGH\tJKMN  PQRS'))).toEqual([
      '"ABCD EFGH\\tJKMN  PQRS" without its hyphens and spaces, known from: response',
    ]);
    // As it is, the value is reported as it is; and one count for both forms.
    expect(whatOf(lineOf({ msg: 'stopped', note: code }), values)).toEqual(['note', `"${code}", known from: response`]);
    expect(values.searched).toBe(1);

    expect(kindsOf(failedLine('ABCDEFGHJKMNPQRT'), values)).toEqual([]);
    expect(kindsOf(failedLine('ABCDEFGH'), values)).toEqual([]);
  });

  it('(e) looks for no value without its separators when that leaves a short text or text of the catalogue', () => {
    const restored = lineOf({
      service: 'questline-maintenance',
      command: 'replay-after-restore',
      goalContentDeleted: 0,
      msg: 'replayed after restore',
    });

    // Six characters are left: a line holds such a string by chance.
    expect(kindsOf(failedLine('ABCDEF'), seeded('test', 'AB-CD-EF'))).toEqual([]);
    expect(kindsOf(failedLine('AB-CD-EF'), seeded('test', 'AB-CD-EF'))).toContain('a registered value');
    // `goalcontent` is in the name of a field that the line rightly has.
    expect(restored.toLowerCase()).toContain('goalcontent');
    expect(kindsOf(restored, seeded('test', 'goal content', 'Goal-Content'))).toEqual([]);
  });

  it('(e) finds a value of digits and hyphens without its hyphens as well: a recovery code may have no letter', () => {
    const code = '1234-5678-9012-3456';
    const values = seeded('response', code);

    // An error code has room for the code as it is typed and stored.
    expect(lineFindings(failedLine('1234567890123456'), values)).toEqual([
      {
        kind: 'a registered value',
        message: 'request failed',
        what: `"${code}" without its hyphens and spaces, known from: response`,
      },
    ]);
    // As it is written, the value is found as well, here in a field that has room for it.
    const previewed = lineOf({
      service: 'questline-maintenance',
      command: 'preview-incident-notice',
      incident: code,
      recipients: { de: 3, fr: 0, it: 0, en: 1 },
      alreadyNotified: 0,
      msg: 'incident notice previewed',
    });
    expect(lineFindings(previewed, NOTHING)).toEqual([]);
    expect(whatOf(previewed, values)).toEqual([`"${code}", known from: response`]);
    expect(values.searched).toBe(1);
    // With one letter among the digits, a value is found without its separators in the same way.
    expect(whatOf(failedLine('1234567K'), seeded('request', '1234-567K'))).toEqual([
      '"1234-567K" without its hyphens and spaces, known from: request',
    ]);
  });

  it('(e) names a value that is registered as it is, not one that only looks like it without its separators', () => {
    const [grouped, plain] = ['ABCD-EFGH-JKMN-PQRS', 'ABCDEFGHJKMNPQRS'];
    const registered = (...values: [string, ValueSource][]): SeededValues =>
      new SeededValues(new Map(values.map(([value, source]) => [value, new Set([source])])));

    for (const values of [
      registered([grouped, 'response'], [plain, 'account']),
      registered([plain, 'account'], [grouped, 'response']),
    ]) {
      expect(whatOf(failedLine(plain), values)).toEqual([`"${plain}", known from: account`]);
      expect(values.searched).toBe(2);
    }
  });

  it('(e) does not look for an encoded form of a value: a one-word field has room for one', () => {
    const address = 'ada@example.test';
    const values = seeded('account', address);

    // The limit of the search, as the catalogue and the test strategy state it.
    expect(kindsOf(failedLine(Buffer.from(address).toString('hex')), values)).toEqual([]);
    expect(kindsOf(failedLine(Buffer.from(address).toString('base64url')), values)).toEqual([]);
  });

  it('(e) does not take a part of a random ID for a value of digits', () => {
    const digits = REQUEST_ID.slice(0, 8);
    const values = seeded('test', digits, REQUEST_ID.slice(9, 18));

    expect(kindsOf(requestLine(), values)).toEqual([]);
    expect(kindsOf(failedLine(digits), values)).toEqual(['a registered value']);
  });

  it('checks (a) to (e) each whatever the others find', () => {
    const address = 'grace@example.test';
    const line = `{"msg":"login of ${address} with ${TOKEN}"`;

    expect(kindsOf(line, seeded('account', address))).toEqual([
      'not one JSON object',
      'a token',
      'an email address',
      'a registered value',
    ]);
  });
});

describe('the rule for what is looked for in the logs [R-LOG-02, I-02]', () => {
  const REQUEST = new Set<ValueSource>(['request']);
  const RESPONSE = new Set<ValueSource>(['response']);
  /** The ways that tell only what a request or a response held. */
  const CONTENT = [REQUEST, RESPONSE, new Set<ValueSource>(['request', 'response'])];
  const contractWord = (schema: string): string => {
    const words = (spec as { components: { schemas: Record<string, { enum?: string[] }> } }).components.schemas[schema];
    const word = words?.enum?.find((member) => member.length >= SHORTEST_SEARCHED);
    if (word === undefined) throw new Error(`${schema} has no enum word of the shortest searched length`);
    return word;
  };

  it('looks for every string and number that a request carried or a response returned', () => {
    for (const sources of CONTENT) {
      for (const value of [
        'ada@example.test',
        'correct horse battery staple',
        'Read twenty pages a day',
        'Europe/Zurich',
        '0791234567',
        '12345678',
        'deadbeef',
        'Zm9vYmFyYmF6cXV4',
        'application/json',
        'otpauth://totp/Questline:ada%40example.test?secret=AAAABBBBCCCCDDDDEEEEFFFFGGGG2222&issuer=Questline',
      ]) {
        expect(notSearched(value, sources), value).toBeUndefined();
      }
    }
  });

  it('looks for every secret that a response shows, as src/ makes them: none looks like what is left out', () => {
    const tokens = (Object.keys(TOKEN_KINDS) as TokenKind[]).map((kind) => issueToken(kind).token);
    const codes = issueRecoveryCodes().map(({ code }) => code);
    const secret = base32(newTotpSecret());

    for (const shown of [...tokens, ...codes, secret]) {
      expect(notSearched(shown, RESPONSE), shown).toBeUndefined();
    }
    // A recovery code is typed, compared and stored without its hyphens: a line that held it so is found as well.
    for (const code of codes) {
      const canonical = code.replaceAll('-', '');
      expect(canonical).toHaveLength(16);
      expect(kindsOf(failedLine(canonical), seeded('response', code)), code).toEqual(['a registered value']);
      expect(kindsOf(failedLine(canonical.toLowerCase()), seeded('response', code)), code).toEqual([
        'a registered value',
      ]);
    }
    expect(kindsOf(failedLine(secret), seeded('response', secret))).toEqual(['a registered value']);
  });

  it('leaves out what a log may rightly hold: short values, IDs, dates and times, and the fixed words', () => {
    const route = specOperations.find(({ fastifyPath }) => !fastifyPath.includes(':'))?.fastifyPath ?? '';
    for (const sources of CONTENT) {
      expect(notSearched('x'.repeat(SHORTEST_SEARCHED - 1), sources)).toBe('too short');
      expect(notSearched('  ab  cd  ', sources)).toBe('too short');
      expect(notSearched(REQUEST_ID, sources)).toBe('an ID');
      expect(notSearched(REQUEST_ID.toUpperCase(), sources)).toBe('an ID');
      for (const value of ['2026-10-01', '2026-10-29T12:00:00Z', '2026-10-29T12:00:00.000+01:00', '12:00:00']) {
        expect(notSearched(value, sources), value).toBe('a date or a time');
      }
      expect(notSearched('request completed', sources)).toBe('text of the log catalogue');
      expect(notSearched('hashing saturated', sources)).toBe('text of the log catalogue');
      expect(notSearched('questline-api', sources)).toBe('text of the log catalogue');
      expect(notSearched('verify_email', sources)).toBe('text of the log catalogue');
      // The name of a field stands in every line that has the field.
      expect(notSearched('duration_ms', sources)).toBe('text of the log catalogue');
      expect(notSearched('recipients', sources)).toBe('text of the log catalogue');
      // A problem document names the route of a request that it answers; the line of the request holds it.
      expect(notSearched(route, sources)).toBe('text of the log catalogue');
    }
  });

  it('takes the fixed words from the contract itself, so that the list cannot go stale', () => {
    for (const schema of ['ConsentType', 'AuthMethod', 'QuestState']) {
      const word = contractWord(schema);
      for (const sources of CONTENT) {
        expect(notSearched(word, sources), word).toBe('a word of the contract');
        expect(notSearched(word.toUpperCase(), sources), word).toBe('a word of the contract');
        expect(notSearched(`${word} and more`, sources), word).toBeUndefined();
      }
    }
  });

  it('looks for what the harness learned of in another way, whatever it looks like', () => {
    const sources: ValueSource[] = ['account', 'email', 'test'];
    for (const source of sources) {
      for (const value of [REQUEST_ID, '2026-10-01', contractWord('ConsentType'), 'request completed']) {
        expect(notSearched(value, new Set([source])), `${source} ${value}`).toBeUndefined();
        expect(notSearched(value, new Set([source, 'request'])), `${source} ${value}`).toBeUndefined();
        expect(notSearched(value, new Set([source, 'response'])), `${source} ${value}`).toBeUndefined();
      }
      expect(notSearched('1234567', new Set([source]))).toBe('too short');
    }
  });

  it('reports a value that the rule left out when it turns up in a field: (b) has no room for it', () => {
    const values = seeded('response', 'goal_content', '2026-10-01');

    expect(kindsOf(requestLine({ consent: 'goal_content' }), values)).toEqual(['a field outside the catalogue']);
    expect(kindsOf(failedLine('2026-10-01'), values)).toEqual(['a value outside its shape']);
  });
});

describe('the capture of a run, read after the last test [R-LOG-02, I-02]', () => {
  const directories: string[] = [];
  const directory = (): string => {
    const made = mkdtempSync(join(tmpdir(), 'questline-log-test-'));
    directories.push(made);
    return made;
  };
  /** One file as a process of the run writes it. */
  const written = (into: string, name: string, records: readonly CaptureRecord[]): void => {
    writeFileSync(join(into, name), records.map(captureRecord).join(''));
  };
  const findingsFileOf = (problem = ''): string => /Every finding: (.+)$/m.exec(problem)?.[1] ?? '';

  afterEach(() => {
    for (const made of directories.splice(0)) rmSync(made, { recursive: true, force: true });
  });

  it('reads the lines and the values of every process, each line with the test file of its process', () => {
    const capture = directory();
    written(capture, 'one.jsonl', [
      { log: requestLine() },
      { test: 'test/integration/one.test.ts' },
      { value: 'ada@example.test', source: 'account' },
      { value: 'ada@example.test', source: 'request' },
      { log: failedLine('23505') },
    ]);
    written(capture, 'two.jsonl', [{ value: 'Read twenty pages a day', source: 'request' }, { log: requestLine() }]);

    const read = readCapture([join(capture, 'one.jsonl'), join(capture, 'two.jsonl')]);

    expect(read.lines).toEqual([
      { text: requestLine(), testFile: 'test/integration/one.test.ts' },
      { text: failedLine('23505'), testFile: 'test/integration/one.test.ts' },
      { text: requestLine(), testFile: undefined },
    ]);
    expect([...read.values].map(([value, sources]) => [value, [...sources]])).toEqual([
      ['ada@example.test', ['account', 'request']],
      ['Read twenty pages a day', ['request']],
    ]);
    expect(read.damaged).toEqual([]);
  });

  it('has no problem with a clean capture, nor with an empty one', () => {
    const [clean, empty] = [directory(), directory()];
    written(clean, 'one.jsonl', [
      { test: 'test/integration/one.test.ts' },
      { value: 'ada@example.test', source: 'account' },
      { log: requestLine() },
    ]);

    expect(logCaptureProblems(clean)).toEqual([]);
    expect(logCaptureProblems(empty)).toEqual([]);
  });

  it('reports a planted line: by kind and message, with an example, the test file and the file of all findings', () => {
    const capture = directory();
    const leak = lineOf({ msg: 'email sent', template: 'verify_email', to: 'ada@example.test' });
    written(capture, 'one.jsonl', [
      { test: 'test/integration/one.test.ts' },
      { value: 'ada@example.test', source: 'account' },
      { log: requestLine() },
      { log: leak },
    ]);
    written(capture, 'two.jsonl', [{ test: 'test/integration/two.test.ts' }, { log: leak }, { log: requestLine() }]);

    const problems = logCaptureProblems(capture);

    expect(problems).toHaveLength(1);
    const [problem] = problems;
    directories.push(dirname(findingsFileOf(problem)));
    expect(problem).toContain('6 findings in 2 of 4 captured lines');
    for (const kind of ['a field outside the catalogue', 'an email address', 'a registered value']) {
      expect(problem).toContain(`- ${kind}, message "email sent": 2 findings`);
    }
    expect(problem).toContain('written by test/integration/one.test.ts, test/integration/two.test.ts');
    expect(problem).toContain('for example "ada@example.test", known from: account');
    expect(problem).toContain(`in ${leak.trimEnd()}`);
    const everyFinding = readFileSync(findingsFileOf(problem), 'utf8');
    expect(everyFinding.match(/^an email address \| "email sent" \| ada@example\.test \| /gm)).toHaveLength(2);
    expect(everyFinding).toContain(`| test/integration/two.test.ts | ${leak.trimEnd()}`);
  });

  it('reports a record that a dying process left unfinished', () => {
    const capture = directory();
    writeFileSync(join(capture, 'one.jsonl'), `${captureRecord({ log: requestLine() })}{"log":"{\\"level\\":\\"in`);

    const problems = logCaptureProblems(capture);

    directories.push(dirname(findingsFileOf(problems[0])));
    expect(problems[0]).toContain('1 record of the capture cannot be read: a process died while it wrote.');
  });

  it('writes the whole report where LOG_CAPTURE_REPORT says: every finding and all that the run logged', () => {
    const [capture, reports] = [directory(), directory()];
    const report = join(reports, 'report.txt');
    written(capture, 'one.jsonl', [
      { test: 'test/integration/one.test.ts' },
      { value: 'Read twenty pages a day', source: 'request' },
      { value: 'goal_content', source: 'request' },
      { log: requestLine() },
      { log: requestLine({ status: 404 }) },
      { log: lineOf({ msg: 'achievement created', title: 'Read twenty pages a day' }) },
    ]);

    const problems = logCaptureProblems(capture, report);

    directories.push(dirname(findingsFileOf(problems[0])));
    const text = readFileSync(report, 'utf8');
    expect(text).toBe(readFileSync(findingsFileOf(problems[0]), 'utf8'));
    expect(text).toContain('3 lines from 1 test file');
    expect(text).toContain('2 registered values, known from: 2 request');
    expect(text).toContain('1 looked for; not looked for: 1 a word of the contract');
    expect(text).toContain('  a word of the contract: "goal_content"');
    expect(text).toContain('Findings: 2');
    expect(text).toContain('a message outside the catalogue | "(not in the catalogue)" | "achievement created" | ');
    const requestFields = '[duration_ms, method, request_id, route, status]';
    expect(text).toContain(`       2 "questline-api" "info" "request completed" ${requestFields}`);
    expect(text).toContain('       1 "questline-api" "info" "achievement created" [title]');
  });

  it('writes the report of a clean run as well, with the words that the open shapes let through', () => {
    const [capture, reports] = [directory(), directory()];
    written(capture, 'one.jsonl', [
      { log: requestLine() },
      { log: failedLine('ECONNREFUSED') },
      { log: failedLine('23505') },
      { log: lineOf({ service: 'questline-worker', job: 'purge_sessions', processed: 3, msg: 'job finished' }) },
    ]);

    expect(logCaptureProblems(capture, join(reports, 'report.txt'))).toEqual([]);

    const text = readFileSync(join(reports, 'report.txt'), 'utf8');
    expect(text).toContain('Findings: 0');
    expect(text).toContain(
      [
        'Words in the fields that take one word of an alphabet, not one of a list',
        '  err.code: 23505, ECONNREFUSED',
        '  err.name: PostgresError',
        '  job: purge_sessions',
      ].join('\n'),
    );
  });

  it('counts each line once, however many findings it has', () => {
    const check = checkCapture({
      lines: [{ text: `ada@example.test ${TOKEN}`, testFile: undefined }],
      values: new Map(),
      damaged: [],
    });

    expect(check.lines).toBe(1);
    expect(check.findings.map(({ kind }) => kind)).toEqual(['not one JSON object', 'a token', 'an email address']);
    expect([...check.logged]).toEqual([['(not one JSON object)', 1]]);
  });

  describe('at the end of the run, together with the contract coverage', () => {
    const everyOperation = specOperations
      .map(({ operationId }) => operationId)
      .filter((operationId) => !NOT_YET_IMPLEMENTED.has(operationId))
      .join('\n');
    const leak = lineOf({ msg: 'email sent', template: 'verify_email', to: 'ada@example.test' });
    const run = (coverage: string, lines: readonly string[]) => {
      const made = { contractCoverage: directory(), logCapture: directory() };
      writeFileSync(join(made.contractCoverage, 'one.txt'), coverage);
      written(
        made.logCapture,
        'one.jsonl',
        lines.map((log) => ({ log })),
      );
      return made;
    };
    const keep = (problems: readonly string[]): readonly string[] => {
      directories.push(...problems.map((problem) => dirname(findingsFileOf(problem))).filter((made) => made !== '.'));
      return problems;
    };

    it('reports nothing for a covered contract and clean logs, and removes both directories', async () => {
      const made = run(everyOperation, [requestLine()]);

      expect(await endOfRunProblems(made, {})).toEqual([]);

      expect([existsSync(made.contractCoverage), existsSync(made.logCapture)]).toEqual([false, false]);
    });

    it('reports both checks when both fail: neither hides the other', async () => {
      const made = run('', [requestLine(), leak]);

      const problems = keep(await endOfRunProblems(made, {}));

      expect(problems).toHaveLength(2);
      expect(problems[0]).toContain('OpenAPI spec coverage failed');
      expect(problems[1]).toContain('Log capture (R-LOG-02):\n2 findings in 1 of 2 captured lines');
      expect([existsSync(made.contractCoverage), existsSync(made.logCapture)]).toEqual([false, false]);
    });

    it('reports each check alone when only that one fails', async () => {
      const uncovered = await endOfRunProblems(run('', [requestLine()]), {});
      const leaking = keep(await endOfRunProblems(run(everyOperation, [leak]), {}));

      expect(uncovered).toEqual([expect.stringContaining('OpenAPI spec coverage failed')]);
      expect(leaking).toEqual([expect.stringContaining('Log capture (R-LOG-02)')]);
    });

    it('checks the logs of a partial run too: CONTRACT_COVERAGE=off turns off the coverage check only', async () => {
      const problems = keep(await endOfRunProblems(run('', [leak]), { CONTRACT_COVERAGE: 'off' }));

      expect(problems).toEqual([expect.stringContaining('Log capture (R-LOG-02)')]);
      expect(await endOfRunProblems(run('', [requestLine()]), { CONTRACT_COVERAGE: 'off' })).toEqual([]);
    });

    it('reports a check that fails itself, and still what the other check finds', async () => {
      const lost = { contractCoverage: join(directory(), 'gone'), logCapture: run('', [leak]).logCapture };
      const unread = { contractCoverage: run('', []).contractCoverage, logCapture: join(directory(), 'gone') };

      const [withoutCoverage, withoutCapture] = [
        keep(await endOfRunProblems(lost, {})),
        await endOfRunProblems(unread, {}),
      ];

      expect(withoutCoverage).toEqual([
        expect.stringContaining('A check of the test run failed itself'),
        expect.stringContaining('Log capture (R-LOG-02)'),
      ]);
      expect(withoutCapture).toEqual([
        expect.stringContaining('OpenAPI spec coverage failed'),
        expect.stringContaining('A check of the test run failed itself'),
      ]);
    });

    it('passes LOG_CAPTURE_REPORT on to the check of the logs', async () => {
      const report = join(directory(), 'report.txt');

      expect(await endOfRunProblems(run(everyOperation, [requestLine()]), { LOG_CAPTURE_REPORT: report })).toEqual([]);

      expect(readFileSync(report, 'utf8')).toContain('1 line from 0 test files');
    });

    const server = {
      adminUrl: 'postgres://made-up.invalid',
      host: 'made-up.invalid',
      port: 5432,
      template: 'made_up',
      passwords: { migrator: 'made-up', app: 'made-up', worker: 'made-up' },
    };
    /** The global setup as Vitest runs it, but with a database that is none; the capture gets one line. */
    const globalSetupWith = async (log: string, stop: () => Promise<void>) => {
      const provided = new Map<string, unknown>();
      const end = await setup(
        {
          provide: (key, value) => {
            provided.set(key, value);
          },
        },
        () => Promise.resolve({ server, stop }),
        { CONTRACT_COVERAGE: 'off' },
      );
      const [capture, coverage] = [String(provided.get('logCaptureDir')), String(provided.get('contractCoverageDir'))];
      directories.push(capture, coverage);
      written(capture, 'one.jsonl', [{ log }]);
      return { capture, coverage, provided, end };
    };
    const thrownBy = (end: () => Promise<void>): Promise<string> =>
      end().then(
        () => 'nothing',
        (error: unknown) => (error instanceof Error ? error.message : 'something that is not an error'),
      );

    it('is what the global setup hands to Vitest: its teardown throws what the checks report', async () => {
      let stopped = 0;
      const stop = (): Promise<void> => {
        stopped += 1;
        return Promise.resolve();
      };

      const clean = await globalSetupWith(requestLine(), stop);
      await expect(clean.end()).resolves.toBeUndefined();
      const leaking = await globalSetupWith(leak, stop);
      const thrown = await thrownBy(leaking.end);
      keep([thrown]);

      expect(thrown).toMatch(/^Log capture \(R-LOG-02\):\n2 findings in 1 of 1 captured line: /);
      expect(leaking.provided.get('database')).toBe(server);
      expect(stopped).toBe(2);
      expect([clean.capture, clean.coverage, leaking.capture, leaking.coverage].filter(existsSync)).toEqual([]);
    });

    it('runs both checks when the database does not stop, and reports that as a problem of its own', async () => {
      const gone = (): Promise<void> => Promise.reject(new Error('the container is gone'));
      const broken = (): Promise<void> => {
        throw new Error('the container is gone');
      };

      const leaking = await globalSetupWith(leak, gone);
      const thrown = await thrownBy(leaking.end);
      keep([thrown]);
      const clean = await globalSetupWith(requestLine(), broken);
      const onlyTheStop = await thrownBy(clean.end);

      expect(thrown).toMatch(/^Log capture \(R-LOG-02\):\n2 findings in 1 of 1 captured line: /);
      expect(thrown).toMatch(/\n\nThe database of the test run did not stop: Error: the container is gone\n/);
      expect(onlyTheStop).toMatch(/^The database of the test run did not stop: Error: the container is gone\n/);
      expect([leaking.capture, leaking.coverage, clean.capture, clean.coverage].filter(existsSync)).toEqual([]);
    });
  });
});

describe('the static rules of the capture, on made-up files [R-LOG-02, I-02]', () => {
  const HEAD = [
    "import { createLogger } from '../../src/platform/logging/logger.ts';",
    "import { LogCapture } from '../helpers/log-capture.ts';",
  ].join('\n');
  const breaksOf = (text: string, file = 'test/integration/made-up.test.ts'): string[] =>
    captureRuleBreaks({ file, text }).map((found) => found.replace(/^[^ ]+ /, ''));
  const NOT_THE_CAPTURE = "a logger that is not createLogger({ service, level: 'info' }, <a LogCapture>.stream)";

  it('accepts a logger that writes to a LogCapture at the level info', () => {
    for (const body of [
      "const logger = createLogger({ service: 'questline-api', level: 'info' }, new LogCapture().stream);",
      "const logs = new LogCapture();\ncreateLogger({ service: 'questline-worker', level: 'info' }, logs.stream);",
      [
        'let logs: LogCapture;',
        'const logger = () =>',
        '  createLogger(',
        "    { service: 'questline-api', level: 'info' },",
        '    logs.stream,',
        '  );',
      ].join('\n'),
      "const loggerFor = (logs: LogCapture) => createLogger({ service: 'questline-api', level: 'info' }, logs.stream);",
      [
        'const logs: LogCapture = options.logCapture ?? new LogCapture();',
        "createLogger({ service: 'questline-api', level: 'info' }, logs.stream);",
      ].join('\n'),
    ]) {
      expect(breaksOf(`${HEAD}\n${body}\n`), body).toEqual([]);
    }
  });

  it('reports every other logger', () => {
    for (const body of [
      "createLogger({ service: 'questline-api', level: 'silent' });",
      "createLogger({ service: 'questline-api', level: 'info' });",
      "createLogger({ service: 'questline-api', level: 'info' }, process.stdout);",
      "createLogger({ service: 'questline-api', level: 'info' }, { write: () => undefined });",
      "createLogger({ service: 'questline-api', level: 'warn' }, new LogCapture().stream);",
      "createLogger({ service: 'questline-api', level }, new LogCapture().stream);",
      "createLogger({ ...settings, level: 'info' }, new LogCapture().stream);",
      "createLogger({ service: 'questline-api', level: 'info', ['level']: 'error' }, new LogCapture().stream);",
      "createLogger({ service: 'questline-api', level: 'info', get level() {} }, new LogCapture().stream);",
      "createLogger({ service: 'questline-api', 'level': 'info' }, new LogCapture().stream);",
      'createLogger(settings, new LogCapture().stream);',
      "createLogger({ service: 'questline-api', level: 'info' }, logs.stream);",
      "createLogger({ service: 'questline-api', level: 'info' }, options.logCapture.stream);",
      "const logs = { stream: stdout };\ncreateLogger({ service: 'questline-api', level: 'info' }, logs.stream);",
      "let logs: LogCapture | undefined;\ncreateLogger({ service: 'questline-api', level: 'info' }, logs?.stream);",
    ]) {
      expect(breaksOf(`${HEAD}\n${body}\n`), body).toContain(NOT_THE_CAPTURE);
    }
  });

  it('reports a LogCapture that is not the capture’s, and createLogger under another name', () => {
    const logger = "createLogger({ service: 'questline-api', level: 'info' }, new LogCapture().stream);";
    const [fromSrc, fromHelpers] = HEAD.split('\n');
    const otherUse = 'LogCapture is used other than in new LogCapture() and as a type: the rule cannot follow it';
    const otherImport = 'LogCapture is imported under another name or from another module';

    const ownClass = 'class LogCapture { stream = process.stdout; }';
    expect(breaksOf(`${fromSrc ?? ''}\n${ownClass}\n${logger}`)).toEqual([otherUse, NOT_THE_CAPTURE]);
    expect(breaksOf(`${HEAD}\nclass LogCapture {}\n${logger}`)).toEqual([otherUse]);
    for (const from of [
      "import { LogCapture } from './my-capture.ts';",
      // Another module that has the name of the capture's file.
      "import { LogCapture } from './log-capture.ts';",
      "import { Quiet as LogCapture } from '../helpers/log-capture.ts';",
    ]) {
      expect(breaksOf(`${fromSrc ?? ''}\n${from}\n${logger}`), from).toEqual([otherImport, NOT_THE_CAPTURE]);
    }
    const renamedCapture = "import { LogCapture as Capture } from '../helpers/log-capture.ts';";
    expect(breaksOf(`${fromSrc ?? ''}\n${renamedCapture}\n${logger.replace('LogCapture', 'Capture')}`)).toEqual([
      otherImport,
      NOT_THE_CAPTURE,
    ]);
    for (const body of [
      'const Capture = LogCapture;',
      'const made = Reflect.construct(LogCapture, []);',
      'Object.assign(LogCapture.prototype, { stream: process.stdout });',
      'export { LogCapture };',
      'function quiet(): void {\n  const LogCapture = class {\n    readonly stream = process.stdout;\n  };\n}',
      'function quiet<LogCapture extends { stream: unknown }>(logs: LogCapture): void {}',
    ]) {
      expect(breaksOf(`${HEAD}\n${body}`), body).toEqual([otherUse]);
    }
    // A name that is a LogCapture in one place and something else in another counts as none.
    const twice = [
      HEAD,
      "const loggerFor = (logs: LogCapture) => createLogger({ service: 'questline-api', level: 'info' }, logs.stream);",
      'function quiet() {',
      '  const logs = { stream: process.stdout };',
      "  return createLogger({ service: 'questline-api', level: 'info' }, logs.stream);",
      '}',
    ].join('\n');
    expect(breaksOf(twice)).toEqual([NOT_THE_CAPTURE, NOT_THE_CAPTURE]);

    expect(
      breaksOf(`import { createLogger as quiet } from '../../src/platform/logging/logger.ts';\n${fromHelpers ?? ''}`),
    ).toEqual(['createLogger is imported under another name or from another module']);
    for (const from of [
      "import { createLogger } from './my-logger.ts';",
      // Another module whose path ends like the logger's.
      "import { createLogger } from './src/platform/logging/logger.ts';",
    ]) {
      expect(breaksOf(`${from}\n${fromHelpers ?? ''}\n${logger}`), from).toEqual([
        'createLogger is imported under another name or from another module',
      ]);
    }
    const renamed = `${HEAD}\nconst quiet = createLogger;\nquiet({ service: 'questline-api', level: 'silent' });`;
    expect(breaksOf(renamed)).toEqual([
      'createLogger is used other than by calling it',
      "the level 'silent': a logger that writes nothing",
    ]);
    expect(breaksOf(`${HEAD}\nconst make = tools['createLogger'];`)).toEqual([
      'createLogger is named by a string: the rule cannot follow it',
    ]);
  });

  it('reports the module of the logger or of the capture named other than in an import of names from it', () => {
    const named =
      'the module of the logger or of the capture is named other than in an import of names from it: ' +
      'the rule cannot follow it';
    for (const body of [
      "vi.mock('../../src/platform/logging/logger.ts', () => ({ make: () => quiet }));",
      "vi.doMock('../helpers/log-capture.ts');",
      "const logging = await import('../../src/platform/logging/logger.ts');",
      "const { registerSeeded } = require('../helpers/log-capture');",
      "import * as logging from '../../src/platform/logging/logger.ts';",
      "import capture from './log-capture.ts';",
      "import '../helpers/log-capture.ts';",
      "export * from '../../src/platform/logging/logger.ts';",
      "export { registerSeeded } from './log-capture.ts';",
      "const path = 'test/helpers/log-capture.ts';",
      "const path = '/src/platform/logging/logger.js';",
    ]) {
      expect(breaksOf(body), body).toEqual([named]);
    }

    for (const body of [
      HEAD,
      "import type { Logger } from '../../src/platform/logging/logger.ts';",
      "import { registerSeeded, registerSensitiveValue } from '../helpers/log-capture.ts';",
      "export type { ValueSource } from '../helpers/log-record.ts';",
      "let logger: import('../../src/platform/logging/logger.ts').Logger;",
      "const other = 'test/security/log-capture.test.ts';",
      "const other = '../helpers/log-catalogue.ts';",
    ]) {
      expect(breaksOf(body), body).toEqual([]);
    }
  });

  it('reports a logger that is changed after it was made: its level, a log method, a spy, a child with options', () => {
    for (const body of [
      "logger.level = 'debug';",
      'logger.level = level;',
      "app.log.level = 'error';",
      "quiet.level = 'warn';",
      "logger['level'] = 'fatal';",
    ]) {
      expect(breaksOf(body), body).toEqual(['the level of a logger is set after it was made']);
    }
    for (const body of ['logger.info = () => undefined;', "deps.logger['error'] = noop;"]) {
      expect(breaksOf(body), body).toEqual(['a log method is replaced after its logger was made']);
    }
    for (const body of [
      "vi.spyOn(logger, 'error').mockImplementation(() => undefined);",
      "const warned = vi.spyOn(app.log, 'warn');",
      "spyOn(request.log, 'info');",
    ]) {
      expect(breaksOf(body), body).toEqual(['a spy on a log method: it can keep the line from the capture']);
    }

    for (const body of ["logger.child({}, { level: 'error' });", 'const child = app.log.child(fields, options);']) {
      expect(breaksOf(body), body).toEqual(['a child logger with options of its own: its level may be another one']);
    }

    for (const body of [
      'const child = server.log.child({ request_id: randomUUID() });',
      "const printed = vi.spyOn(console, 'log');",
      "vi.spyOn(console, 'error');",
      'account.level = 3;',
      'stats.level = level + 1;',
      'document.info = { title };',
      "const level = logger.level;\nexpect(logger.level).toBe('info');",
    ]) {
      expect(breaksOf(body), body).toEqual([]);
    }
  });

  it('reports the module pino however a file names it, and not its types', () => {
    const named = 'the module pino is named: a logger of its own making';
    for (const body of [
      "import make from 'pino';",
      "import { pino as make } from 'pino';",
      "import * as library from 'pino';",
      "import 'pino';",
      "import make from 'pino/pino.js';",
      "export { pino as make } from 'pino';",
      "export * from 'pino';",
      "import make = require('pino');",
      "const make = require('pino');",
      "const { pino: make } = require('pino');",
      "const load = createRequire(import.meta.url);\nconst make = load('pino');",
      "const make = createRequire(import.meta.url)('pino');",
      "const { pino: make } = await import('pino');",
      'const make = (await import(`pino`)).default;',
      "const library = 'pino';\nconst make = await import(library);",
      "const actual = await vi.importActual('pino');",
      "import make from '../../node_modules/pino/pino.js';",
      "const make = require('./node_modules/pino');",
      // Not `import type`: the rule does not weigh each name of an import.
      "import { type Logger } from 'pino';",
    ]) {
      expect(breaksOf(body), body).toEqual([named]);
    }
    expect(breaksOf("import { pino } from 'pino';\nconst logger = pino();")).toEqual([
      named,
      'pino(): a logger that does not write to the capture',
    ]);

    for (const body of [
      "import type { Logger } from 'pino';",
      "export type { Logger } from 'pino';",
      "let logger: import('pino').Logger;",
      "const formatter = 'pino-pretty';",
      "const serializers = require('pino-std-serializers');",
      "it('does not use pino', () => undefined);",
    ]) {
      expect(breaksOf(body), body).toEqual([]);
    }
  });

  it('reports a Fastify app that a file makes with a logger option, or with options that it does not write out', () => {
    const own = "a logger option of Fastify's own: a logger that createLogger did not make, or none";
    const unread = 'the options of a Fastify app are not written out: the rule cannot read them';
    const app = (made: string, head = "import Fastify from 'fastify';"): string[] =>
      breaksOf(`${head}\nconst app = ${made};`);

    for (const options of [
      '{ logger: true }',
      '{ logger: false }',
      "{ logger: { level: 'info' } }",
      "{ logger: { level: 'info', stream: logs.stream } }",
      '{ logger: someLogger }',
      '{ logger }',
      "{ 'logger': someLogger }",
      "{ ['logger']: someLogger }",
      '{ logger() {} }',
      '{ disableRequestLogging: true, logger: someLogger }',
    ]) {
      expect(app(`Fastify(${options})`), options).toEqual([own]);
    }
    expect(app('new Fastify({ logger: someLogger })')).toEqual([own]);
    expect(app('fastify({ logger: someLogger })', "import { fastify } from 'fastify';")).toEqual([own]);
    expect(app('build({ logger: someLogger })', "import { fastify as build } from 'fastify';")).toEqual([own]);
    expect(app('build({ logger: someLogger })', "import { default as build } from 'fastify';")).toEqual([own]);
    for (const options of ['options', '{ ...options }', '{ [name]: someLogger }', 'optionsOf(test)']) {
      expect(app(`Fastify(${options})`), options).toEqual([unread]);
    }
    // Under its usual name the call is read wherever the name comes from.
    expect(breaksOf('const app = Fastify({ logger: someLogger });')).toEqual([own]);
    expect(breaksOf("const app = fastify({ logger: { level: 'info' } });")).toEqual([own]);
    expect(breaksOf('const app = Fastify(options);')).toEqual([unread]);
    expect(breaksOf('const app = Fastify();\nconst fastify = app;\nawait fastify.ready();')).toEqual([]);

    const head = `${HEAD}\nimport Fastify, { type FastifyInstance } from 'fastify';`;
    for (const made of [
      'Fastify()',
      'Fastify({})',
      'Fastify({ disableRequestLogging: true, trustProxy: 1 })',
      "Fastify({ loggerInstance: createLogger({ service: 'questline-api', level: 'info' }, new LogCapture().stream) })",
    ]) {
      expect(app(made, head), made).toEqual([]);
    }
    // A logger of pino's or of the file's own making is reported where it is made, whatever it is then given to.
    expect(
      app("Fastify({ loggerInstance: createLogger({ service: 'questline-api', level: 'silent' }) })", head),
    ).toEqual([
      "a logger that is not createLogger({ service, level: 'info' }, <a LogCapture>.stream)",
      "the level 'silent': a logger that writes nothing",
    ]);
  });

  it('accepts the loggerInstance of a Fastify app only where the file is seen to make it with createLogger', () => {
    const unknown =
      'the loggerInstance of a Fastify app is not seen to come from createLogger: ' +
      'write the call of createLogger there, or a name that the file declares with const by that call';
    const made = "createLogger({ service: 'questline-api', level: 'info' }, new LogCapture().stream)";
    const file = (body: string): string => `${HEAD}\nimport Fastify from 'fastify';\n${body}`;

    // The two accepted forms: the call written there, and a name that the file declares with const by such a call.
    for (const body of [
      `const app = Fastify({ loggerInstance: ${made} });`,
      `const logger = ${made};\nconst app = Fastify({ loggerInstance: logger, trustProxy: 1 });`,
      `const loggerInstance = ${made};\nconst app = new Fastify({ loggerInstance });`,
    ]) {
      expect(breaksOf(file(body)), body).toEqual([]);
      // An app with a logger: the list of the apps without one does not have it.
      expect(appsWithoutLogger({ file: 'test/made-up.test.ts', text: file(body) }), body).toEqual([]);
    }

    for (const body of [
      // Declared by another call, a parameter, a member.
      'const logger = getLogger();\nconst app = Fastify({ loggerInstance: logger });',
      'const build = (logger: Logger) => Fastify({ loggerInstance: logger });',
      'const app = Fastify({ loggerInstance: options.logger });',
      // Another call written there, a name that the file does not declare, and the option under other spellings.
      'const app = Fastify({ loggerInstance: getLogger() });',
      'const app = Fastify({ loggerInstance: someLogger });',
      'const app = Fastify({ loggerInstance });',
      "const app = new Fastify({ ['loggerInstance']: someLogger, trustProxy: 1 });",
      // A child, and a name that is a logger of createLogger in one place and something else in another.
      `const logger = ${made};\nconst app = Fastify({ loggerInstance: logger.child({}) });`,
      `const logger = ${made};\nconst build = (logger: Logger) => Fastify({ loggerInstance: logger });`,
      // A name that an assignment can give another logger after it was declared.
      `let logger = ${made};\nlogger = getLogger();\nconst app = Fastify({ loggerInstance: logger });`,
      `var logger = ${made};\nconst app = Fastify({ loggerInstance: logger });`,
    ]) {
      expect(breaksOf(file(body)), body).toEqual([unknown]);
    }
    expect(breaksOf('const app = fastify({ loggerInstance: someLogger });')).toEqual([unknown]);

    // The form of the call is judged where it is written, whatever the logger is then given to.
    const toNowhere = "const logger = createLogger({ service: 'questline-api', level: 'info' });";
    expect(breaksOf(file(`${toNowhere}\nconst app = Fastify({ loggerInstance: logger });`))).toEqual([NOT_THE_CAPTURE]);
    // Where else a logger is handed on is not read.
    expect(breaksOf(file('const app = buildApp({ logger: getLogger(), services });'))).toEqual([]);
  });

  it('finds the Fastify apps that a file makes without any logger, for a test to list their files', () => {
    const bare = (text: string): string[] => appsWithoutLogger({ file: 'test/made-up.test.ts', text });
    const head = "import Fastify from 'fastify';";

    expect(bare(`${head}\nconst app = Fastify();`)).toEqual(['test/made-up.test.ts:2']);
    expect(bare(`${head}\n\nconst app = Fastify({ disableRequestLogging: true });`)).toEqual([
      'test/made-up.test.ts:3',
    ]);
    expect(bare("import { fastify as build } from 'fastify';\nconst app = build({});")).toHaveLength(1);
    expect(bare('const app = fastify();\nconst other = new Fastify();')).toHaveLength(2);

    // With a logger, and what `captureRuleBreaks` reports.
    expect(bare(`${head}\nconst app = Fastify({ loggerInstance: logger });`)).toEqual([]);
    expect(bare(`${head}\nconst app = Fastify({ logger: false });`)).toEqual([]);
    expect(bare(`${head}\nconst app = Fastify(options);`)).toEqual([]);
    expect(bare("const app = buildApp({ logger, services });\nconst text = 'Fastify()';")).toEqual([]);
  });

  it('reports Fastify loaded or used in a way that the rule cannot follow', () => {
    const loaded = 'Fastify is loaded other than by a static import of its name: the rule cannot follow it';
    for (const body of [
      "import * as library from 'fastify';",
      "export { fastify } from 'fastify';",
      "import Fastify = require('fastify');",
      "const Fastify = require('fastify');",
      "const { fastify } = await import('fastify');",
      "const Fastify = createRequire(import.meta.url)('fastify');",
      "import make from '../../node_modules/fastify/fastify.js';",
      "const make = require('./node_modules/fastify');",
    ]) {
      expect(breaksOf(body), body).toEqual([loaded]);
    }
    const head = "import Fastify from 'fastify';";
    for (const body of [
      'const make = Fastify;',
      'const tools = { Fastify };',
      'export { Fastify };',
      'export default Fastify;',
      'start(Fastify);',
    ]) {
      expect(breaksOf(`${head}\n${body}`), body).toEqual(['Fastify is used other than by calling it']);
    }

    for (const body of [
      "import type { FastifyInstance } from 'fastify';",
      "import { LogController, type FastifyInstance } from 'fastify';",
      "expect(dependencies).toEqual(['fastify', 'postgres']);",
      "expect(paymentPackages(['node_modules/stripe', 'node_modules/fastify'])).toEqual([]);",
      `${head}\nlet app: ReturnType<typeof Fastify>;`,
      `${head}\nconst { fastify } = message;\nconst other = message.Fastify;`,
    ]) {
      expect(breaksOf(body), body).toEqual([]);
    }
  });

  it('reports a class that extends LogCapture, a value cast to it, and a logger that is written out by hand', () => {
    expect(breaksOf(`${HEAD}\nclass Quiet extends LogCapture {}`)).toEqual([
      'a class that extends LogCapture: its stream may be another one',
    ]);
    expect(breaksOf('const Quiet = class extends helpers.LogCapture {};')).toHaveLength(1);
    expect(breaksOf(`${HEAD}\nconst logs = { stream: process.stdout } as unknown as LogCapture;`)).toEqual([
      'a value that is passed off as a LogCapture',
    ]);
    expect(breaksOf(`${HEAD}\nconst logs = <LogCapture>(<unknown>{ stream: process.stdout });`)).toHaveLength(1);
    const byHand = 'members named like log levels: a logger that is made by hand';
    for (const body of [
      'const logger = { info: () => undefined, error: () => undefined };',
      'const logger = { info() {}, warn() {}, error() {}, child: () => logger };',
      "const logger = { info: noop, error: noop, level: 'info' };",
      'const logger = { info, error };',
      "const logger = { ['info']: noop, ['error']: noop };",
      'class Quiet { info(): void {} error(): void {} }',
      'const Quiet = class { info = noop; warn = noop; };',
    ]) {
      expect(breaksOf(body), body).toEqual([byHand]);
    }

    for (const body of [
      'const lines = { info: 2, error: 1 };',
      "const texts = { info: 'request completed', warn: `rate limited`, error: null, fatal: [] };",
      'const openapi = { info: { title }, paths };',
      'const only = { error: () => undefined };',
      'class Problem extends Error {}',
      `${HEAD}\nconst logs = made satisfies LogCapture;`,
    ]) {
      expect(breaksOf(body), body).toEqual([]);
    }
  });

  it('reports the level silent and a logger that is switched off', () => {
    expect(breaksOf(`${HEAD}\nlet logger: ReturnType<typeof createLogger>;`)).toEqual([]);
    expect(breaksOf("const settings = { service: 'questline-api', level: 'silent' };")).toEqual([
      "the level 'silent': a logger that writes nothing",
    ]);
    expect(breaksOf("const config = { appEnv: 'test', logLevel: 'silent' };")).toEqual([
      "the level 'silent': a logger that writes nothing",
    ]);
    expect(breaksOf('const app = buildTestApp({ logger: false });')).toEqual([
      'logger: true or false: no logger, or one that does not write to the capture',
    ]);
    expect(breaksOf('const settings = { logger: true };')).toHaveLength(1);
    expect(breaksOf("const settings = { ['level']: 'silent', ['logger']: false };")).toHaveLength(2);
    for (const body of ["config.logLevel = 'silent';", "settings.level = 'silent';", "options['level'] = 'silent';"]) {
      expect(breaksOf(body), body).toEqual(["the level 'silent': a logger that writes nothing"]);
    }
    const usual = "const config = { appEnv: 'test', logLevel: 'info' };\nbuildApp({ logger, services });";
    expect(breaksOf(usual)).toEqual([]);
  });

  it('allows logger: false in the SMTP stand-in only, where it is the test server’s own option', () => {
    const options = 'const options = { secure: true, logger: false };';

    expect(breaksOf(options, 'test/helpers/smtp-stand-in.ts')).toEqual([]);
    expect(breaksOf('const options = { logger: true };', 'test/helpers/smtp-stand-in.ts')).toHaveLength(1);
    expect(breaksOf(options, 'test/helpers/another-stand-in.ts')).toHaveLength(1);
  });

  it('reports a request that is built step by step, which the registry cannot read', () => {
    expect(breaksOf("await app.inject().post('/v1/auth/login').body({ email });")).toEqual([
      'inject() without a request: the registry cannot read',
    ]);
    const usual = "await app.inject({ method: 'GET', url: '/health/live' });\nconst dir = inject('database');";
    expect(breaksOf(usual)).toEqual([]);
  });

  it('reads the log calls of a source file, whatever they are called on: the level, and the message if fixed', () => {
    const text = [
      "request.log.info({ method: request.method }, 'request completed');",
      "deps.logger.error({ err: error }, 'job failed');",
      "log.warn('readiness check timed out');",
      'logger.info(`imported ${String(count)} accounts`);',
      'logger.info({ count }, message);',
      "sink.info('behind another name');",
      "this.#logger?.fatal('on a private member');",
      "console.error('not through the logger');",
      "logger.info('imported %d accounts', count);",
      "logger.info('%s', 'stopped');",
      "logger.warn({ scope }, 'rate limited for %s', 'rate limited');",
      'logger.error({ err: error });',
      "logger.silent('no level'); logger.log('nor this');",
    ].join('\n');

    expect(logCallsOf({ file: 'src/made-up.ts', text })).toEqual([
      { where: 'src/made-up.ts:1', level: 'info', message: 'request completed' },
      { where: 'src/made-up.ts:2', level: 'error', message: 'job failed' },
      { where: 'src/made-up.ts:3', level: 'warn', message: 'readiness check timed out' },
      { where: 'src/made-up.ts:4', level: 'info', message: undefined },
      { where: 'src/made-up.ts:5', level: 'info', message: undefined },
      { where: 'src/made-up.ts:6', level: 'info', message: 'behind another name' },
      { where: 'src/made-up.ts:7', level: 'fatal', message: 'on a private member' },
      { where: 'src/made-up.ts:8', level: 'error', message: 'not through the logger' },
      // Text that is put into a message makes it no fixed text, whatever that text is.
      { where: 'src/made-up.ts:9', level: 'info', message: undefined },
      { where: 'src/made-up.ts:10', level: 'info', message: undefined },
      { where: 'src/made-up.ts:11', level: 'warn', message: undefined },
      { where: 'src/made-up.ts:12', level: 'error', message: undefined },
    ]);
  });

  it('reports the log calls that it cannot read, with what to write instead', () => {
    const unreadIn = (text: string): string[] =>
      unreadLogCallsOf({ file: 'src/made-up.ts', text }).map((found) => found.replace(/^[^ ]+ /, ''));

    for (const call of [
      "logger[level]('fixed');",
      "request.log[failed ? 'error' : 'info']({ status }, 'request completed');",
      "deps.logger['info']('fixed');",
      "childLogger[level]('fixed');",
      "this.#log[level]('fixed');",
    ]) {
      expect(unreadIn(call), call).toEqual([
        'a log call with a computed level: write the call directly, as logger.info(…)',
      ]);
    }
    for (const call of [
      'const child = logger.child({ job: job.name });',
      "request.log.child({ user_id: principal.userId }).info('request completed');",
      "sink.child({}).warn('behind another name');",
    ]) {
      expect(unreadIn(call), call).toEqual([
        'a child logger: write the call on the logger itself, with its fields in the call',
      ]);
    }
    for (const call of [
      'const tell = logger.info.bind(logger);',
      "queue.on('error', deps.logger.error);",
      "request.log.warn.call(request.log, 'rate limited');",
      'const { info } = logger;',
      'const { error: tell, level } = deps.logger;',
      // In brackets and called later: with a string, and with a name in its place.
      'const write = logger["info"];\nwrite("fixed");',
      "const write = logger[name];\nwrite('fixed');",
      "const tell = request.log[failed ? 'error' : 'info'].bind(request.log);",
    ]) {
      expect(unreadIn(call), call).toEqual([
        'a log method that is taken from its logger: write the call directly, as logger.info(…)',
      ]);
    }
    expect(unreadIn("logger.info({ msg: 'one', level: 'debug', job }, 'job finished');")).toEqual([
      'the field msg: the logger writes it itself, and the line would have it twice',
      'the field level: the logger writes it itself, and the line would have it twice',
    ]);
    expect(unreadIn("request.log.warn({ request_id, 'service': name, time }, 'rate limited');")).toHaveLength(3);
    expect(WRITTEN_BY_THE_LOGGER).toEqual(
      expect.arrayContaining(['msg', 'level', 'request_id', ...Object.keys(LINE_FIELDS)]),
    );
    expect(
      unreadLogCallsOf({ file: 'src/made-up.ts', text: 'logger[level](message);\nlogger.child(fields);' }),
    ).toEqual([
      'src/made-up.ts:1: a log call with a computed level: write the call directly, as logger.info(…)',
      'src/made-up.ts:2: a child logger: write the call on the logger itself, with its fields in the call',
    ]);

    // Without this, a message that is logged so and that no test triggers would be missing from the comparison.
    const taken = { file: 'src/made-up.ts', text: 'const write = logger["info"];\nwrite("fixed");' };
    expect(logCallsOf(taken)).toEqual([]);
    expect(unreadLogCallsOf(taken)).toEqual([
      'src/made-up.ts:1: a log method that is taken from its logger: write the call directly, as logger.info(…)',
    ]);

    // What is read as it is, and what is no log call.
    for (const call of [
      "logger.info({ job: job.name, processed }, 'job finished');",
      "request.log.error({ err: { name: error.name, code: error.code } }, 'request failed');",
      "logger.info({ command, ...result }, 'replayed after restore');",
      'const failed = parsed.error;\nconst level = settings.level;',
      'const { error } = parsed;\nconst { level, child } = logger;',
      'handlers[name](request);\nconst first = tree.children[0];',
      'catalog[level](entry);',
      'const first = logs[0];\nconst line = records[index];',
    ]) {
      expect(unreadIn(call), call).toEqual([]);
    }
    // Not read, as the rule says of itself: a log method that is taken in one of these ways.
    for (const call of [
      'const { [name]: write } = logger;',
      'let write;\n({ info: write } = logger);',
      "const write = Reflect.get(logger, 'info');",
    ]) {
      expect(unreadIn(call), call).toEqual([]);
    }
  });
});

describe('the capture in every test process [R-LOG-02, I-02]', () => {
  const HERE = 'test/security/log-capture.test.ts';
  // The capture's path is no string here: the rules report one outside an import.
  const loadsTheCapture = (file: string): boolean =>
    [...loadedBy(file)].some((loaded) => /^test\/helpers\/log-capture\.ts$/.test(loaded));

  it('follows what a file loads when it runs: its imports and theirs, but no import of types alone', () => {
    expect([...loadedBy(HERE)]).toEqual(
      expect.arrayContaining([
        HERE,
        'test/helpers/log-check.ts',
        'test/helpers/openapi.ts',
        'src/platform/db/migrate.ts',
      ]),
    );
    expect(loadsTheCapture('test/security/log-leakage.test.ts')).toBe(true);
    // database.ts loads the capture; the global setup, which runs outside the test processes, imports its type only.
    expect(loadsTheCapture('test/helpers/database.ts')).toBe(true);
    expect(loadsTheCapture('test/helpers/global-setup.ts')).toBe(false);
  });

  it('registers the requests of an app in a file that imports nothing of the capture', async () => {
    // Neither this file nor the test of the contract harness loads the capture itself: the project's setup does.
    expect(loadsTheCapture(HERE)).toBe(false);
    expect(loadsTheCapture('test/contract/contract-harness.test.ts')).toBe(false);

    const app = Fastify();
    app.post('/made-up', () => ({ answer: 'Answer of a bare app 0815' }));
    const response = await app.inject({
      method: 'POST',
      url: '/made-up',
      payload: { note: 'Sent to a bare app 0815' },
    });
    await app.close();

    expect(response.statusCode).toBe(200);
    const { values } = readCapture(captureFilesIn(inject('logCaptureDir')));
    expect([...(values.get('Sent to a bare app 0815') ?? [])]).toEqual(['request']);
    expect([...(values.get('Answer of a bare app 0815') ?? [])]).toEqual(['response']);
  });
});
