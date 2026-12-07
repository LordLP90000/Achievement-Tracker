import { randomUUID } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { openSync, writeSync } from 'node:fs';
import { join, relative } from 'node:path';
import type {
  FastifyInstance,
  InjectOptions,
  LightMyRequestCallback,
  LightMyRequestChain,
  LightMyRequestResponse,
} from 'fastify';
import { expect, inject } from 'vitest';
import { captureRecord, tokensIn, type CaptureRecord, type ValueSource } from './log-record.ts';

/**
 * The log capture of the test run (R-LOG-02, I-02). A logger that a test hands to the code under test writes to a
 * `LogCapture` (`log-rules.ts` reports the ways round it that the syntax of a test file shows), and a `LogCapture`
 * passes each line on to this process's file in the run's directory. The same file takes what the run seeded, so
 * that the lines of all processes can be searched for it after the last test (`log-check.ts`, called by the global
 * teardown): what an account or an email helper made or read, what each request sent with `inject` to a Fastify app
 * carried and its response returned, and what a test registers itself. A request that a test sends over a socket is
 * not read.
 *
 * The integration project loads this module in every test process before the test file (`setupFiles` in
 * `vitest.config.ts`), so that the requests of a file that imports none of this are registered as well.
 */

declare module 'vitest' {
  export interface ProvidedContext {
    logCaptureDir: string;
  }
}

function runDirectory(): string {
  // Nothing is provided where the global setup did not run.
  const directory = inject('logCaptureDir') as string | undefined;
  if (directory === undefined) {
    throw new Error('The log capture needs the global setup of the integration project (global-setup.ts).');
  }
  return directory;
}

/** This process's file of the run's capture. */
export const captureFile = join(runDirectory(), `${randomUUID()}.jsonl`);

const ROOT = process.cwd();
let descriptor: number | undefined;
let namedTestFile: string | undefined;

/** Written at once and in full, so that nothing is lost when the process ends. */
function write(record: CaptureRecord): void {
  descriptor ??= openSync(captureFile, 'a');
  const { testPath } = expect.getState();
  if (testPath !== undefined && testPath !== namedTestFile) {
    namedTestFile = testPath;
    writeSync(descriptor, captureRecord({ test: relative(ROOT, testPath) }));
  }
  writeSync(descriptor, captureRecord(record));
}

/**
 * Collects every log line written by a logger so tests can assert on exactly what would be logged, and passes each
 * line on to the capture of the run.
 */
export class LogCapture {
  readonly #lines: string[] = [];

  readonly stream = {
    write: (line: string): void => {
      this.#lines.push(line);
      write({ log: line });
    },
  };

  get text(): string {
    return this.#lines.join('');
  }

  records(): Record<string, unknown>[] {
    return this.#lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

const registered = new Set<string>();

function register(source: ValueSource, values: readonly string[]): void {
  for (const value of values) {
    const key = `${source}\n${value}`;
    if (value === '' || registered.has(key)) continue;
    registered.add(key);
    write({ value, source });
  }
}

/** For the helpers: registers values of the run with the way the harness learned of them. */
export function registerSeeded(source: ValueSource, ...values: readonly string[]): void {
  register(source, values);
}

/**
 * Registers secret or personal values that a test puts into the system past the API — a row it inserts, an email it
 * queues — so that the run's logs are searched for them. What goes through a request or a helper is registered
 * without this. A value under eight characters is not looked for.
 */
export function registerSensitiveValue(...values: readonly string[]): void {
  register('test', values);
}

type Request = InjectOptions | string;

/** The strings and numbers of a JSON value, however deep; not the names of its properties, which the contract fixes. */
function leavesOf(root: unknown): string[] {
  const leaves: string[] = [];
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node === 'string') leaves.push(node);
    else if (typeof node === 'number') leaves.push(String(node));
    else if (typeof node === 'object' && node !== null) pending.push(...(Object.values(node) as unknown[]));
  }
  return leaves;
}

function textValues(text: string): string[] {
  try {
    return leavesOf(JSON.parse(text));
  } catch {
    // Not JSON: the text as a whole, and the pieces that its double quotes cut it into.
    return [...new Set([text, ...text.split('"')])];
  }
}

function bodyValues(body: unknown): string[] {
  if (typeof body === 'string') return textValues(body);
  if (Buffer.isBuffer(body)) return textValues(body.toString('utf8'));
  // A stream cannot be read here without taking it from the request.
  if (typeof body !== 'object' || body === null || 'pipe' in body) return [];
  return leavesOf(body);
}

function queryValues(query: unknown): string[] {
  if (typeof query === 'string') return [...new URLSearchParams(query).values()];
  return typeof query === 'object' && query !== null ? leavesOf(query) : [];
}

function urlValues(url: InjectOptions['url']): string[] {
  if (typeof url !== 'string') return queryValues(url?.query);
  const from = url.indexOf('?');
  return from === -1 ? [] : queryValues(url.slice(from + 1).split('#', 1)[0]);
}

type Headers = InjectOptions['headers'] | LightMyRequestResponse['headers'];

/** The credentials without their scheme, each cookie's value, and any other header as it is. */
function headerValues(headers: Headers): string[] {
  return Object.entries(headers ?? {}).flatMap(([name, value]) => {
    const texts = [value].flat().flatMap((text) => (text === undefined ? [] : String(text)));
    if (name.toLowerCase() === 'authorization') return texts.map((text) => text.slice(text.indexOf(' ') + 1));
    if (name.toLowerCase() === 'cookie') {
      return texts.flatMap((text) => text.split(';').map((cookie) => cookie.slice(cookie.indexOf('=') + 1).trim()));
    }
    return texts;
  });
}

/** A cookie of the `cookies` option is its value, or an object with its value. */
const cookieValues = (cookies: InjectOptions['cookies']): string[] =>
  Object.values(cookies ?? {}).flatMap((cookie) => (typeof cookie === 'string' ? cookie : leavesOf(cookie['value'])));

/**
 * What a request carries besides its method and its path: the values of its headers, its cookies and its query
 * string, and every string and number of its body. All of it counts as personal content (R-LOG-02 keeps request
 * bodies out of the logs altogether); `notSearched` in `log-check.ts` names the few values that are then not looked
 * for, because a log may rightly hold them.
 */
export function requestValues(request: Request): string[] {
  if (typeof request === 'string') return urlValues(request);
  return [
    ...urlValues(request.url ?? request.path),
    ...queryValues(request.query),
    ...headerValues(request.headers),
    ...cookieValues(request.cookies),
    ...bodyValues(request.payload ?? request.body),
  ];
}

/** The path of a request as it was sent, without its query string. */
function pathOf(request: Request): string {
  const url = typeof request === 'string' ? request : (request.url ?? request.path ?? '');
  return typeof url === 'string' ? (url.split(/[?#]/, 1)[0] ?? '') : url.pathname;
}

/**
 * What a response carries besides its status: the values of its headers, the cookies it sets, and every string and
 * number of its body — a secret that the API shows once (a TOTP secret, a recovery code) comes in a response and
 * nowhere else. A token inside a longer text (a link) is taken by its format. The request's own path is left out
 * where the response repeats it (the `instance` of a problem document): the path of a request is not registered
 * either, and a log line holds it rightly when it is the route's pattern.
 */
export function responseValues(response: LightMyRequestResponse, request: Request): string[] {
  const path = pathOf(request);
  return [
    ...headerValues(response.headers),
    ...response.cookies.map(({ value }) => value),
    ...bodyValues(response.payload),
    ...tokensIn(response.payload),
    ...tokensIn(JSON.stringify(response.headers)),
  ].filter((value) => value !== path);
}

async function answered(sent: Promise<LightMyRequestResponse>, request: Request): Promise<LightMyRequestResponse> {
  const response = await sent;
  register('response', responseValues(response, request));
  return response;
}

type Answered = (this: FastifyInstance, request: Request) => Promise<LightMyRequestResponse>;
type CalledBack = (this: FastifyInstance, request: Request, callback: LightMyRequestCallback) => void;
type Chained = (this: FastifyInstance) => LightMyRequestChain;

/** `inject` in one of its three forms, to be called on the instance the test called it on. */
const injectOf = <Form>(app: { readonly inject: Form }): Form => app.inject;

/**
 * Puts the registry in front of an app's `inject`, by which the tests send their requests: `contractInject`, the
 * helpers of `AccountsApp` and a direct `app.inject` all end here. The request is registered before it is sent, the
 * response when it arrives; the test gets what it always got. `inject()` without a request builds one step by step,
 * which is not read here: the static rules in `log-rules.ts` keep the tests from it.
 */
function registerInjections(app: FastifyInstance): void {
  const sendAnswered = injectOf<Answered>(app);
  const sendCalledBack = injectOf<CalledBack>(app);
  const sendChained = injectOf<Chained>(app);

  function injectRegistered(this: FastifyInstance, request: Request, callback: LightMyRequestCallback): void;
  function injectRegistered(this: FastifyInstance, request: Request): Promise<LightMyRequestResponse>;
  function injectRegistered(this: FastifyInstance): LightMyRequestChain;
  function injectRegistered(
    this: FastifyInstance,
    request?: Request,
    callback?: LightMyRequestCallback,
  ): LightMyRequestChain | Promise<LightMyRequestResponse> | undefined {
    if (request === undefined) return sendChained.call(this);
    register('request', requestValues(request));
    if (callback === undefined) return answered(sendAnswered.call(this, request), request);
    sendCalledBack.call(this, request, (error, response) => {
      // A failed request has no response: undefined by its type, null from Fastify.
      if (response) register('response', responseValues(response, request));
      callback(error, response);
    });
    return undefined;
  }
  app.inject = injectRegistered;
}

// Fastify announces every instance it creates, whoever creates it and with whatever logger.
subscribe('fastify.initialization', (message) => {
  registerInjections((message as { readonly fastify: FastifyInstance }).fastify);
});
