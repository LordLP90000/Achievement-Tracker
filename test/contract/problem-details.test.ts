import { isDeepStrictEqual } from 'node:util';
import fc from 'fast-check';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BODY_LIMIT_BYTES } from '../../src/app.ts';
import { startAccountsApp, type AccountsApp } from '../helpers/accounts-app.ts';
import { buildTestApp, LEAKY_ERROR_MESSAGE, UUID_V4 } from '../helpers/app.ts';
import { assertMatchesContract, type ContractRequest } from '../helpers/contract.ts';
// Sets the fixed seed of the property tests (test strategy §1), as the setup file of the unit project does.
import '../helpers/fast-check-setup.ts';
import { bearer, goalUser, type GoalUser } from '../helpers/goals.ts';
import { describeErrors, resolveRef, specOperations, validatorFor, type SpecOperation } from '../helpers/openapi.ts';
import { NOT_YET_IMPLEMENTED } from './not-yet-implemented.ts';

const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8';
const json = { 'content-type': 'application/json' };
const invalidBodyErrors = [{ pointer: '', message: 'The request body is not valid JSON.' }];

/** `{"a":"…"}` of exactly `bytes` bytes, filled with a character of `width` bytes. */
function bodyOf(bytes: number, character = 'x'): string {
  const width = Buffer.byteLength(character);
  return `{"a":"${character.repeat((bytes - Buffer.byteLength('{"a":""}')) / width)}"}`;
}

describe('problem details [ADR-0007, R-OUT-01, I-03]', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers a body that fails validation with a ValidationProblem as documented, echoing nothing [R-IN-01]', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/__test/validate',
      headers: json,
      payload: JSON.stringify({ email: 'Secret-Value-4711', 'Secret-Key-4711': 1 }),
    });
    const validate = validatorFor({ $ref: '#/components/schemas/ValidationProblem' });

    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toBe(PROBLEM_CONTENT_TYPE);
    expect(validate(response.json()), describeErrors(validate)).toBe(true);
    expect(response.json()).toMatchObject({
      type: 'urn:questline:problem:validation',
      errors: [
        { pointer: '/email', message: 'has an invalid format' },
        { pointer: '', message: 'has a property that is not allowed' },
      ],
    });
    expect(response.body).not.toContain('Secret');
  });

  it('answers unknown routes with a 404 problem whose instance omits the query string', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/does-not-exist?token=QuerySecret123' });

    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toBe(PROBLEM_CONTENT_TYPE);
    expect(response.json()).toEqual({
      type: 'urn:questline:problem:not-found',
      title: 'Not Found',
      status: 404,
      instance: '/v1/does-not-exist',
      request_id: expect.stringMatching(UUID_V4) as unknown,
    });
    expect(response.body).not.toContain('QuerySecret123');
  });

  it('truncates the instance to 300 characters', async () => {
    const response = await app.inject({ method: 'GET', url: `/${'a'.repeat(500)}` });

    expect(response.json<{ instance: string }>().instance).toHaveLength(300);
  });

  it('hides every internal detail of unexpected errors [I-03]', async () => {
    const response = await app.inject({ method: 'GET', url: '/__test/boom' });

    expect(response.statusCode).toBe(500);
    expect(response.headers['content-type']).toBe(PROBLEM_CONTENT_TYPE);
    expect(response.json()).toEqual({
      type: 'urn:questline:problem:internal',
      title: 'Internal Server Error',
      status: 500,
      instance: '/__test/boom',
      request_id: expect.stringMatching(UUID_V4) as unknown,
    });
    for (const fragment of [LEAKY_ERROR_MESSAGE, 'SELECT', '/srv/', 'secret.ts', 'stack']) {
      expect(response.body).not.toContain(fragment);
    }
  });

  it('rejects bodies over 64 KiB with a 413 problem [R-IN-01, D-02]', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/__test/echo',
      headers: json,
      payload: JSON.stringify({ a: 'x'.repeat(64 * 1024) }),
    });

    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ type: 'urn:questline:problem:payload-too-large', status: 413 });
  });

  it('accepts a body just under the limit', async () => {
    const payload = JSON.stringify({ a: 'x'.repeat(64 * 1024 - 100) });
    const response = await app.inject({ method: 'POST', url: '/__test/echo', headers: json, payload });

    expect(response.statusCode).toBe(200);
  });

  it('accepts a body of exactly 64 KiB and refuses one byte more with the 413 problem [R-IN-01, D-02]', async () => {
    const [atLimit, over] = [bodyOf(BODY_LIMIT_BYTES), bodyOf(BODY_LIMIT_BYTES + 1)];
    expect(Buffer.byteLength(atLimit)).toBe(BODY_LIMIT_BYTES);
    expect(Buffer.byteLength(over)).toBe(BODY_LIMIT_BYTES + 1);

    const accepted = await app.inject({ method: 'POST', url: '/__test/echo', headers: json, payload: atLimit });
    const refused = await app.inject({ method: 'POST', url: '/__test/echo', headers: json, payload: over });
    const validate = validatorFor({ $ref: '#/components/schemas/Problem' });

    expect(accepted.statusCode).toBe(200);
    expect(refused.statusCode).toBe(413);
    expect(refused.headers['content-type']).toBe(PROBLEM_CONTENT_TYPE);
    expect(validate(refused.json()), describeErrors(validate)).toBe(true);
    expect(refused.json()).toEqual({
      type: 'urn:questline:problem:payload-too-large',
      title: 'Payload Too Large',
      status: 413,
      instance: '/__test/echo',
      request_id: expect.stringMatching(UUID_V4) as unknown,
    });
  });

  it('counts the bytes of a body, not its characters [R-IN-01, D-02]', async () => {
    const payload = bodyOf(BODY_LIMIT_BYTES + 2, 'é');
    expect(payload.length).toBeLessThan(BODY_LIMIT_BYTES);
    expect(Buffer.byteLength(payload)).toBe(BODY_LIMIT_BYTES + 2);

    const response = await app.inject({ method: 'POST', url: '/__test/echo', headers: json, payload });

    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ type: 'urn:questline:problem:payload-too-large', status: 413 });
  });

  it.each(['text/plain', 'application/xml', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x'])(
    'accepts JSON only and rejects %s with a 415 problem [D-02]',
    async (contentType) => {
      const response = await app.inject({
        method: 'POST',
        url: '/__test/echo',
        headers: { 'content-type': contentType },
        payload: 'a=1',
      });

      expect(response.statusCode).toBe(415);
      expect(response.json()).toMatchObject({ type: 'urn:questline:problem:unsupported-media-type', status: 415 });
    },
  );

  it.each([
    ['malformed JSON', '{"password":"Hunter2Secret",'],
    ['an empty JSON body', ''],
    ['a __proto__ key [T-04]', '{"__proto__":{"isAdmin":true},"note":"Hunter2Secret"}'],
    ['a constructor.prototype key [T-04]', '{"constructor":{"prototype":{"isAdmin":true}},"note":"Hunter2Secret"}'],
  ])('rejects %s with a 400 validation problem that echoes nothing [I-22]', async (_label, payload) => {
    const response = await app.inject({ method: 'POST', url: '/__test/echo', headers: json, payload });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      type: 'urn:questline:problem:validation',
      title: 'Request validation failed',
      status: 400,
      instance: '/__test/echo',
      request_id: expect.stringMatching(UUID_V4) as unknown,
      errors: invalidBodyErrors,
    });
    expect(response.body).not.toContain('Hunter2Secret');
  });

  it('still parses valid JSON', async () => {
    const response = await app.inject({ method: 'POST', url: '/__test/echo', headers: json, payload: '{"a":1}' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: { a: 1 } });
  });
});

const MARKER = 'Fuzzed';
/** A generated number is `<n>.4711`: under eight characters, so that the log capture does not look for it. */
const NUMBER_MARK = '.4711';
const CONTROLS = ['\u0000', '\u0007', '\b', '\t', '\n', '\r', '\u001b', '\u007f', '\u2028'];
/** One of these between two tokens of a JSON text ends its being JSON. */
const STRAYS = ['}', ']', ',', ':', ';', '=', "'", 'x', '\u0000'];
// How this stack shows an internal error: Node's stack frames and paths, an error's class name, the messages of V8's
// TypeErrors, of Fastify's body parser and of Zod, and the SQL in the message of a failed query.
const INTERNALS = [
  / {4}at /,
  /node_modules|file:\/\/|\/src\/|\.[cm]?[jt]s:\d/,
  /Error\b/,
  /Cannot (?:read|convert|destructure)|is not (?:a function|iterable|defined)/,
  /content-type is set/,
  /Invalid |Too (?:big|small):|Unrecognized key/,
  /\b(?:select|insert|update|delete)\b[^"]+\b(?:from|into|set)\b/i,
];

const word = fc.stringMatching(/^[a-z0-9_]{0,6}$/).map((rest) => `${MARKER}${rest}`);
const text = fc.string({ unit: 'grapheme', maxLength: 12 }).map((rest) => `${MARKER}${rest}`);
const controlText = fc
  .array(fc.constantFrom(...CONTROLS), { minLength: 1, maxLength: 3 })
  .map((controls) => `${MARKER}${controls.join('')}${MARKER}`);
const number = fc.nat({ max: 99 }).map((whole) => Number(`${String(whole)}${NUMBER_MARK}`));
const leaf: fc.Arbitrary<unknown> = fc.oneof(text, controlText, number, fc.boolean(), fc.constant(null));
const list = fc.array(leaf, { maxLength: 3 });
const record = fc.dictionary(word, leaf, { maxKeys: 3 });
const anyValue = fc.oneof(leaf, list, record);

const parses = (candidate: string): boolean => {
  try {
    JSON.parse(candidate);
    return true;
  } catch {
    return false;
  }
};

/**
 * The tokens of a JSON object whose every text has the marker. Between two of its double quotes stands a text with
 * the marker or fewer than eight characters, also once it is cut off or has a stray character: the log capture
 * looks for each such piece, and none can be text of a log line by chance.
 */
const documentTokens = fc
  .array(
    fc.tuple(
      word,
      fc.oneof(
        word.map((value) => JSON.stringify(value)),
        fc.nat({ max: 99 }).map(String),
        word.map((value) => JSON.stringify([value])),
        fc.tuple(word, word).map(([key, value]) => JSON.stringify({ [key]: value })),
      ),
    ),
    { minLength: 1, maxLength: 4 },
  )
  .map((entries) => [
    '{',
    ...entries.flatMap(([key, value], index) => [...(index === 0 ? [] : [',']), JSON.stringify(key), ':', value]),
    '}',
  ]);
const cutOff = fc.tuple(documentTokens, fc.nat()).map(([tokens, at]) => {
  const whole = tokens.join('');
  return whole.slice(0, 1 + (at % (whole.length - 1)));
});
const withStray = fc
  .tuple(documentTokens, fc.nat(), fc.constantFrom(...STRAYS))
  .map(([tokens, at, stray]) => tokens.toSpliced(at % (tokens.length + 1), 0, stray).join(''));
const freeText = fc.string({ unit: 'grapheme', maxLength: 16 }).map((free) => free.replaceAll('"', "'"));
const marked = fc.tuple(freeText, freeText).map(([before, after]) => `${before}${MARKER}${after}`);

/** Text that is not JSON: valid JSON cut off, JSON with a stray character, arbitrary text around the marker. */
const notJson = fc.oneof(cutOff, withStray, marked).filter((candidate) => !parses(candidate));

/** The JSON types that a schema of the contract allows; none where it names none. */
function typesOf(schema: unknown): string[] {
  const node = resolveRef(schema);
  const branches = [node['oneOf'], node['anyOf'], node['allOf']].flatMap((branch) => (branch ?? []) as unknown[]);
  return [[node['type'] ?? []].flat() as string[], ...branches.map(typesOf)].flat();
}

const VALUES: readonly (readonly [type: string, value: fc.Arbitrary<unknown>])[] = [
  ['string', text],
  ['number', number],
  ['boolean', fc.boolean()],
  ['null', fc.constant(null)],
  ['array', list],
  ['object', record],
];

type Entry = [key: string, value: unknown];

/**
 * JSON that no request body of the contract is: a value that is no object, or an object with at least one property
 * that the operation must refuse — unknown, `__proto__` or `constructor`, or one of its own with a value of a type
 * its schema does not allow — among others like it and its own strings with control characters.
 */
function wrongShape(operation: SpecOperation): fc.Arbitrary<string> {
  const properties = Object.entries((operation.requestBodySchema?.['properties'] ?? {}) as Record<string, unknown>);
  const own = properties.map(([name, schema]) => [name, typesOf(schema)] as const);
  const mistyped = own.flatMap(([name, types]) =>
    VALUES.filter(([type]) => types.length > 0 && !types.includes(type)).map(([, value]) =>
      fc.tuple(fc.constant(name), value),
    ),
  );
  const controlled = own
    .filter(([, types]) => types.includes('string'))
    .map(([name]) => fc.tuple(fc.constant(name), controlText));
  const refused: fc.Arbitrary<Entry> = fc.oneof(
    fc.tuple(fc.oneof(word, controlText), anyValue),
    fc.tuple(fc.constantFrom('__proto__', 'constructor'), fc.oneof(anyValue, fc.record({ prototype: anyValue }))),
    ...(mistyped.length === 0 ? [] : [fc.oneof(...mistyped), fc.oneof(...mistyped)]),
  );
  const other: fc.Arbitrary<Entry> = fc.oneof(refused, ...(controlled.length === 0 ? [] : [fc.oneof(...controlled)]));
  const object = fc
    .tuple(fc.array(other, { maxLength: 3 }), refused, fc.array(other, { maxLength: 2 }))
    .map(([before, sure, after]) => {
      // A later property of the same name would replace the refused one.
      const others = (entries: Entry[]) => entries.filter(([key]) => key !== sure[0]);
      const entries = [...others(before), sure, ...others(after)];
      return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(',')}}`;
    });
  const noObject = fc.oneof(leaf, list).map((value) => JSON.stringify(value));
  return fc.oneof({ weight: 1, arbitrary: noObject }, { weight: 3, arbitrary: object });
}

// Answers with the validation library's own text that are let through until the PM decides the open item O-25: the
// refinement of a quest's prerequisite has no message of this code base. Each must be met, so the list only shrinks.
const KNOWN_EXCEPTIONS = [
  { operationId: 'createQuest', pointer: '/prerequisite_quest_id', message: 'Invalid input' },
  { operationId: 'updateQuest', pointer: '/prerequisite_quest_id', message: 'Invalid input' },
];
const metExceptions = new Set<object>();

/** What is wrong with the answer to a malformed body, nothing when it is as it must be; notes the exceptions it met. */
function defectsOf(
  { operationId }: SpecOperation,
  request: ContractRequest,
  response: LightMyRequestResponse,
  isJson: boolean,
): string[] {
  const defects: string[] = [];
  const headers = JSON.stringify(response.headers);
  const sent = `${headers}\n${response.body}`;
  const isProblem = response.headers['content-type'] === PROBLEM_CONTENT_TYPE;
  const problem = isProblem ? response.json<Record<string, unknown>>() : {};
  const errors = Array.isArray(problem['errors']) ? (problem['errors'] as unknown[]) : [];
  const exceptionOf = (entry: unknown) =>
    KNOWN_EXCEPTIONS.find((known) => isDeepStrictEqual({ operationId, ...(entry as object) }, known));
  const excepted = errors.flatMap((entry) => exceptionOf(entry) ?? []);
  excepted.forEach((known) => metExceptions.add(known));
  // Internal fragments are looked for in all of the answer but the entries of `errors` that are known exceptions.
  const rest = errors.filter((entry) => exceptionOf(entry) === undefined);
  const searched = excepted.length === 0 ? sent : `${headers}\n${JSON.stringify({ ...problem, errors: rest })}`;

  try {
    assertMatchesContract(request, response);
  } catch (error) {
    defects.push(String(error));
  }
  if (!isProblem) defects.push('not a problem');
  if (!isDeepStrictEqual([response.statusCode, problem['type']], [400, 'urn:questline:problem:validation']))
    defects.push(`answered ${String(response.statusCode)}, not the 400 validation problem`);
  if (!isJson && !isDeepStrictEqual(problem['errors'], invalidBodyErrors))
    defects.push('not the errors of a body that is not JSON');
  if (sent.toLowerCase().includes(MARKER.toLowerCase())) defects.push('holds the marker');
  if (sent.includes(NUMBER_MARK)) defects.push('holds a generated number');
  if (searched.includes(process.cwd())) defects.push('holds the path of the repository');
  defects.push(
    ...INTERNALS.filter((internal) => internal.test(searched)).map((internal) => `holds ${String(internal)}`),
  );
  return defects;
}

const IF_MATCH = '#/components/parameters/IfMatch';
const IDEMPOTENCY_KEY = '#/components/parameters/IdempotencyKey';
/** Generated bodies per operation and kind of body. */
const RUNS = 20;

/**
 * Generated malformed bodies on every operation with a body, as a logged-in user with the goal-content consent where
 * the operation requires one, and with every documented precondition header, so that the body is what the request is
 * judged by.
 */
describe('generated malformed bodies across the contract [I-03, I-22, T-04, ADR-0007]', () => {
  let ctx: AccountsApp;
  let user: GoalUser;
  const operations = specOperations.filter(
    (operation) => operation.hasRequestBody && !NOT_YET_IMPLEMENTED.has(operation.operationId),
  );
  const cases = operations.map((operation) => [operation.operationId, operation] as const);

  beforeAll(async () => {
    ctx = await startAccountsApp();
    user = await goalUser(ctx);
  });

  afterAll(async () => {
    await ctx.close();
  });

  const answersWithoutDefect = (operation: SpecOperation, bodies: fc.Arbitrary<string>, isJson: boolean) =>
    fc.assert(
      fc.asyncProperty(bodies, fc.uuid({ version: 4 }), fc.uuid({ version: 4 }), async (payload, id, key) => {
        const request: ContractRequest = {
          method: operation.method as 'POST',
          url: operation.path.replace(/\{[^}]+\}/g, id),
          headers: {
            ...json,
            ...(operation.requiresAuth ? bearer(user.token) : {}),
            ...(operation.parameters.includes(IF_MATCH) ? { 'if-match': '"1"' } : {}),
            ...(operation.parameters.includes(IDEMPOTENCY_KEY) ? { 'idempotency-key': key } : {}),
          },
          payload,
        };

        expect(defectsOf(operation, request, await ctx.app.inject(request), isJson)).toEqual([]);
      }),
      { numRuns: RUNS },
    );

  it('covers every operation with a body', () => {
    expect(operations.length).toBeGreaterThanOrEqual(23);
  });

  it.each(cases)(
    '%s answers generated text that is not JSON with the 400 problem, echoing and revealing nothing',
    async (_id, operation) => {
      await answersWithoutDefect(operation, notJson, false);
    },
  );

  it.each(cases)(
    '%s answers generated JSON of the wrong shape with the 400 problem, echoing and revealing nothing',
    async (id, operation) => {
      await answersWithoutDefect(operation, wrongShape(operation), true);

      const unmet = KNOWN_EXCEPTIONS.filter((known) => known.operationId === id && !metExceptions.has(known));
      expect(unmet).toEqual([]);
    },
  );
});
