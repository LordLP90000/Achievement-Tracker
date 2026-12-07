import { METHODS } from 'node:http';
import type { MaintenanceCommand } from '../../src/main/maintenance.ts';
import type { BACKOFFS, LIMITS } from '../../src/modules/rate-limit/limiter.ts';
import type { EmailTemplate } from '../../src/platform/email/outbox-repository.ts';
import type { ServiceName } from '../../src/platform/logging/logger.ts';
import { specOperations } from './openapi.ts';

/**
 * The log catalogue (R-LOG-02, I-02): every message the API, the worker and the commands log, with its level, the
 * fields it may carry and the shape of each field's value. The check of the run's capture (`log-check.ts`) reports a
 * line whose message is not listed here, a field its message is not listed with and a value outside its shape. So a
 * new message or field in `src/` has to be added here, where a reviewer sees it — and only when a log may hold it:
 * a shape is a closed list of words, a number, or one word of a fixed alphabet and length. Free text is not a shape.
 */

export interface Shape {
  /** What the value has to be, as a finding names it. */
  readonly is: string;
  readonly allows: (value: unknown) => boolean;
  /** The words of a closed list: text that a log line may hold. */
  readonly words?: readonly string[];
  /** One word of an alphabet instead of a list: the report of a run names the words that it had there. */
  readonly open?: true;
}

export type Level = 'info' | 'warn' | 'error';

export interface Message {
  readonly level: Level;
  /** By field; a field inside an object by its path (`err.name`). */
  readonly fields: Readonly<Record<string, Shape>>;
}

const oneOf = (words: readonly string[], is = `one of ${words.join(', ')}`): Shape => ({
  is,
  allows: (value) => typeof value === 'string' && words.includes(value),
  words,
});
const format = (is: string, pattern: RegExp): Shape => ({
  is,
  allows: (value) => typeof value === 'string' && pattern.test(value),
});
/**
 * One word: the catalogue cannot list the error classes of every library, nor the names an operator chooses. A word
 * has room for one piece of personal text without a space: checks (c) to (e) find a token, an address and a
 * registered value there as they are, in another case, percent-encoded or without their hyphens and spaces; a
 * registered value is not looked for without them where that leaves fewer than eight characters or text of the
 * catalogue. They do not find a value in an encoded form (hexadecimal, base64), nor one that was never registered
 * or is under eight characters. The report of a run names the words it had in these fields.
 */
const word = (is: string, pattern: RegExp): Shape => ({ ...format(is, pattern), open: true });
const integer = (is: string, lowest: number, highest: number): Shape => ({
  is,
  allows: (value) => typeof value === 'number' && Number.isInteger(value) && value >= lowest && value <= highest,
});
/** The members of a union that `src/` declares: the type check fails here when `src/` gains one. */
const namesOf = <Name extends string>(names: Readonly<Record<Name, true>>): string[] => Object.keys(names);

type RateLimitScope =
  (typeof LIMITS)[keyof typeof LIMITS]['scope'] | (typeof BACKOFFS)[keyof typeof BACKOFFS]['scope'] | 'export';

const CONTRACT_ROUTES: ReadonlySet<string> = new Set(specOperations.map((operation) => operation.fastifyPath));
/** Routes that only test apps have (`test/helpers/app.ts`, `accounts-app.ts`): fixed words and parameter names. */
const TEST_ROUTE = /^\/__test(?:\/(?::[a-z]+|[a-z\d]+))+$/;

const COUNT = integer('a count', 0, Number.MAX_SAFE_INTEGER);
/** `request_id`: made for each request by the API (`src/app.ts`), never taken from the client. An ID, not personal. */
const REQUEST_ID = format('a UUID v4', /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
const METHOD = oneOf(METHODS, 'an HTTP method');
/** The route's pattern (`/v1/quests/:questId`), never the URL; null for a request that matched no route. */
const ROUTE: Shape = {
  is: 'null, a route of the contract or a test-only route under /__test',
  allows: (value) =>
    value === null || (typeof value === 'string' && (CONTRACT_ROUTES.has(value) || TEST_ROUTE.test(value))),
  words: [...CONTRACT_ROUTES],
};
const STATUS = integer('an HTTP status', 100, 599);
const SCOPE = oneOf(
  namesOf<RateLimitScope>({
    'ip-auth': true,
    'email-mail': true,
    'user-mail': true,
    user: true,
    'email-login': true,
    'user-password': true,
    export: true,
  }),
);
/** `err` as the logger serializes it (`src/platform/logging/logger.ts`): the error's class and code, each one word. */
const FAILURE = {
  'err.name': word('one word, the name of an error class', /^[a-z]\w{0,63}$/i),
  'err.code': word('one word, an error code', /^\w{1,64}$/),
};
/** Lower case, digits and underscores: a job's name is its lock name, and an error class fits `last_error_code`. */
const JOB = word('a job name', /^[a-z][a-z\d_]{0,62}$/);
const ERROR_CLASS = word('an error class', /^[a-z\d_]{1,40}$/);
const TEMPLATE = oneOf(
  namesOf<EmailTemplate>({
    verify_email: true,
    registration_notice: true,
    password_reset: true,
    password_changed_notice: true,
    email_change_verify: true,
    email_change_notice: true,
    account_deleted_notice: true,
    sign_in_methods_changed_notice: true,
    incident_notice: true,
  }),
);
const COMMAND = oneOf(
  namesOf<MaintenanceCommand>({
    'replay-after-restore': true,
    'rewrap-data-keys': true,
    'reindex-email-blind-index': true,
    'preview-incident-notice': true,
    'send-incident-notice': true,
  }),
);
/** The operator's name for an incident, with the alphabet `src/modules/privacy/incident-notice.ts` allows it. */
const INCIDENT = word('an incident name', /^[a-z\d][a-z\d-]{1,62}[a-z\d]$/);
const RUNNING_PROCESSES = ['questline-api', 'questline-worker'];

const REQUEST = { request_id: REQUEST_ID };

const info = (fields: Readonly<Record<string, Shape>> = {}): Message => ({ level: 'info', fields });
const warn = (fields: Readonly<Record<string, Shape>> = {}): Message => ({ level: 'warn', fields });
const error = (fields: Readonly<Record<string, Shape>> = {}): Message => ({ level: 'error', fields });

/** The messages that `src/` logs: a test compares them with the log calls it reads there. */
export const LOG_MESSAGES: Readonly<Record<string, Message>> = {
  // The API, about a request (src/platform/http, src/modules/rate-limit, src/modules/privacy/routes.ts).
  'request completed': info({ ...REQUEST, method: METHOD, route: ROUTE, status: STATUS, duration_ms: COUNT }),
  'request failed': error({ ...REQUEST, ...FAILURE }),
  'password hashing saturated': warn(REQUEST),
  'rate limited': warn({ ...REQUEST, scope: SCOPE }),
  'export interrupted': error({ ...REQUEST, ...FAILURE }),

  // The API, about itself (src/modules/health/routes.ts, src/main/api.ts).
  'readiness check timed out': warn(),
  'readiness check reported not ready': warn(),
  'readiness check failed': warn(FAILURE),
  'rate limits scaled: development and test only (Q-60)': warn({
    rateLimitScale: { is: 'a positive number', allows: (value) => typeof value === 'number' && value > 0 },
  }),
  'api listening': info({ port: integer('a port', 1, 65_535) }),

  // The API and the worker, stopping (src/main/shutdown.ts).
  'shutting down': info({ signal: oneOf(['SIGTERM', 'SIGINT']) }),
  stopped: info(),
  'shutdown timed out': error(),
  'shutdown failed': error(FAILURE),

  // The worker (src/main/worker.ts, src/platform/jobs/scheduler.ts, src/modules/goals/daily-evaluation.ts).
  'worker ready': info({ email_delivery: oneOf(['on', 'off']) }),
  'email delivery off: no SMTP settings, emails stay queued': warn(),
  'scheduled jobs failed': error(FAILURE),
  'email delivery round failed': error(FAILURE),
  'job finished': info({ job: JOB, processed: COUNT }),
  'job failed': error({ job: JOB, ...FAILURE }),
  'goal evaluation failed': error({ job: JOB, error_code: ERROR_CLASS }),

  // The worker's email delivery (src/platform/email/delivery.ts): the template, never the recipient.
  'email sent': info({ template: TEMPLATE }),
  'email dropped: its link no longer works': info({ template: TEMPLATE }),
  'email withheld: the account is pending deletion': info({ template: TEMPLATE }),
  'email delivery failed, will retry': warn({ template: TEMPLATE, attempt: COUNT, error_code: ERROR_CLASS }),
  'email dead-lettered': error({ template: TEMPLATE, attempt: COUNT, error_code: ERROR_CLASS }),
  'email delivery paused: the relay failed': warn({ pause_ms: COUNT }),

  // The one-off commands (src/main/database.ts, src/main/maintenance.ts): counts only.
  'migrations applied': info(),
  'database bootstrapped': info({ database: word('a PostgreSQL identifier', /^[a-z_][a-z\d_]{0,62}$/) }),
  'maintenance refused': error({
    command: COMMAND,
    connected: {
      is: `a list of ${RUNNING_PROCESSES.join(' and ')}`,
      allows: (value) =>
        Array.isArray(value) &&
        (value as readonly unknown[]).every((name) => typeof name === 'string' && RUNNING_PROCESSES.includes(name)),
      words: RUNNING_PROCESSES,
    },
  }),
  'replayed after restore': info({
    command: COMMAND,
    imported: COUNT,
    deleted: COUNT,
    deletionStates: COUNT,
    passwords: COUNT,
    verifications: COUNT,
    addresses: COUNT,
    addressConflicts: COUNT,
    unverifiedDeleted: COUNT,
    signInMethods: COUNT,
    consents: COUNT,
    goalContentDeleted: COUNT,
    sessions: COUNT,
  }),
  'data keys re-wrapped': info({ command: COMMAND, current: COUNT, rewrapped: COUNT, unknown: COUNT }),
  'blind indexes re-indexed': info({ command: COMMAND, current: COUNT, reindexed: COUNT, unknown: COUNT }),
  'incident notice previewed': info({
    command: COMMAND,
    incident: INCIDENT,
    'recipients.de': COUNT,
    'recipients.fr': COUNT,
    'recipients.it': COUNT,
    'recipients.en': COUNT,
    alreadyNotified: COUNT,
  }),
  'incident notice queued': info({
    command: COMMAND,
    incident: INCIDENT,
    queued: COUNT,
    alreadyNotified: COUNT,
    unreadable: COUNT,
  }),
};

/**
 * What Fastify logs itself on the logger of `src/`, whatever `disableRequestLogging` says: the line of a request that
 * arrives while the app closes and is answered with 503 before any route runs (fastify 5.12.7,
 * `lib/log-controller.js:164-166`, called from `lib/route.js:504`). It is written on the request's logger, so it
 * carries the request's ID, and nothing of the request itself. Fastify's other lines of its own tell of a fault in
 * the code and are not listed: a run that has one fails.
 */
export const FASTIFY_MESSAGES: Readonly<Record<string, Message>> = {
  'request aborted - refusing to accept new requests as server is closing': info({
    ...REQUEST,
    'res.statusCode': integer('503', 503, 503),
  }),
};

/** Every message a line of the run may have. */
export const CATALOGUE: Readonly<Record<string, Message>> = { ...LOG_MESSAGES, ...FASTIFY_MESSAGES };

/** What every line carries besides its message and level (`createLogger`). */
export const LINE_FIELDS: Readonly<Record<string, Shape>> = {
  time: format('an instant in UTC with milliseconds', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  service: oneOf(
    namesOf<ServiceName>({
      'questline-api': true,
      'questline-worker': true,
      'questline-migrate': true,
      'questline-db-init': true,
      'questline-maintenance': true,
    }),
  ),
};

/**
 * Every fixed text a catalogued line can hold: the messages, the levels, the names of the fields and the words of the
 * closed lists.
 */
export const LOG_VOCABULARY: readonly string[] = [
  ...new Set([
    'msg',
    'level',
    ...Object.keys(LINE_FIELDS),
    ...Object.keys(CATALOGUE),
    ...Object.values(CATALOGUE).flatMap(({ level, fields }) => [
      level,
      ...Object.keys(fields).flatMap((path) => path.split('.')),
      ...Object.values(fields).flatMap((shape) => shape.words ?? []),
    ]),
    ...Object.values(LINE_FIELDS).flatMap((shape) => shape.words ?? []),
  ]),
];
