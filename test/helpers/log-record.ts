/**
 * The records of the run's log capture (R-LOG-02, I-02): what a test process writes to its file (`log-capture.ts`)
 * and the global teardown reads (`log-check.ts`). Apart from both, so that every test process can load the capture
 * without the contract and the catalogue that the check needs.
 */

/**
 * How the harness learned of a value: from an account that a helper made or signs in with (a user's address and
 * password, the secret of its authenticator app, the password of a database role or of the mail relay), from an email
 * that a helper read or a sender got, from a request or a response of the run, or from a test that put it into the
 * system past the API. What is known from requests and responses alone is content, of which `log-check.ts` leaves
 * out a few kinds; what is known in another way is looked for whatever it looks like.
 */
export type ValueSource = 'account' | 'email' | 'request' | 'response' | 'test';

export const VALUE_SOURCES: readonly string[] = [
  'account',
  'email',
  'request',
  'response',
  'test',
] satisfies ValueSource[];

/** One line of a process's file: a log line as the logger wrote it, a value, or the test file of the process. */
export type CaptureRecord =
  { readonly log: string } | { readonly value: string; readonly source: ValueSource } | { readonly test: string };

export const captureRecord = (record: CaptureRecord): string => `${JSON.stringify(record)}\n`;

/** `ql_<kind>_` and 43 characters (`src/platform/crypto/tokens.ts`). */
const TOKEN = /ql_[a-z]{2}_[\w-]{43}/g;

/** The tokens a text carries: a response, an email. */
export const tokensIn = (text: string): string[] => text.match(TOKEN) ?? [];
