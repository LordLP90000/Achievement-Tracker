import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CATALOGUE, LINE_FIELDS, LOG_VOCABULARY } from './log-catalogue.ts';
import { VALUE_SOURCES, type CaptureRecord, type ValueSource } from './log-record.ts';
import { spec } from './openapi.ts';

/**
 * The check of the run's log capture (R-LOG-02, I-02). While the tests of the integration project run, the loggers
 * they hand to the code under test write their lines to a file of the run (`log-rules.ts` keeps it so, as far as a
 * rule on the source can see), and the harness registers there what the run seeded (`log-capture.ts`). After the
 * last test the global teardown reads all of it and fails the run when a line
 *
 * (a) is not one JSON object,
 * (b) has a message, a field or a value that the catalogue does not allow (`log-catalogue.ts`),
 * (c) holds a token, by its format,
 * (d) holds an email address, by its shape, or
 * (e) holds a registered value.
 *
 * (c), (d) and (e) read a line as it was written, with its JSON escapes resolved, percent-decoded (as often as it was
 * encoded, up to four times) and with `+` for a space, and compare without regard to case or to the Unicode form;
 * (e) also looks for a value without its hyphens and spaces, where `squeezedOf` has such a form for it. Another
 * encoded form of a value — hexadecimal, base64 — is not looked for.
 */

type Json = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const plural = (count: number, one: string, many = `${one}s`): string => `${String(count)} ${count === 1 ? one : many}`;

export interface CapturedLine {
  readonly text: string;
  /** The test file whose process wrote the line, if the process named it. */
  readonly testFile: string | undefined;
}

export interface Capture {
  readonly lines: readonly CapturedLine[];
  /** Every registered value with the ways the harness learned of it. */
  readonly values: ReadonlyMap<string, ReadonlySet<ValueSource>>;
  /** Records that are not the capture's own: a process died while it wrote one. */
  readonly damaged: readonly string[];
}

function recordOf(line: string): CaptureRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObject(parsed)) return undefined;
  const { log, value, source, test } = parsed;
  if (typeof log === 'string') return { log };
  if (typeof test === 'string') return { test };
  if (typeof value === 'string' && typeof source === 'string' && VALUE_SOURCES.includes(source)) {
    return { value, source: source as ValueSource };
  }
  return undefined;
}

export const captureFilesIn = (directory: string): string[] =>
  readdirSync(directory)
    .sort()
    .map((file) => join(directory, file));

/** Reads the files of a capture, one per process. */
export function readCapture(files: readonly string[]): Capture {
  const lines: CapturedLine[] = [];
  const values = new Map<string, Set<ValueSource>>();
  const damaged: string[] = [];
  for (const file of files) {
    const written = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    const records = written.map(recordOf);
    // A process names its test file with its first record after the file began: what it wrote before is that file's.
    let testFile = records.flatMap((record) => (record !== undefined && 'test' in record ? record.test : []))[0];
    for (const [index, record] of records.entries()) {
      if (record === undefined) damaged.push(written[index] ?? '');
      else if ('test' in record) testFile = record.test;
      else if ('log' in record) lines.push({ text: record.log, testFile });
      else values.set(record.value, (values.get(record.value) ?? new Set<ValueSource>()).add(record.source));
    }
  }
  return { lines, values, damaged };
}

const normalized = (text: string): string => text.normalize('NFKC');
/** The form in which lines and values are compared: NFKC and lower case. */
const compared = (text: string): string => normalized(text).toLowerCase();

const JSON_ESCAPE = /\\(?:(["\\/bfnrt])|u([\da-f]{4}))/gi;
const ESCAPED: Readonly<Record<string, string>> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const PERCENT_ENCODED = /(?:%[\da-f]{2})+/gi;

const withoutJsonEscapes = (text: string): string =>
  text.replace(JSON_ESCAPE, (_escape, character?: string, code?: string) =>
    character === undefined ? String.fromCharCode(Number.parseInt(code ?? '', 16)) : (ESCAPED[character] ?? character),
  );
const percentDecoded = (text: string): string =>
  text.replace(PERCENT_ENCODED, (bytes) => Buffer.from(bytes.replaceAll('%', ''), 'hex').toString('utf8'));

/** A text may be percent-encoded more than once: this many layers are taken off, each a reading of its own. */
const ENCODINGS_UNDONE = 4;

/** The text itself and what each further round of percent-decoding makes of it, until a round changes nothing. */
function decodings(text: string): string[] {
  const stages = [text];
  let current = text;
  while (stages.length <= ENCODINGS_UNDONE && current.includes('%')) {
    const decoded = percentDecoded(current);
    if (decoded === current) break;
    stages.push(decoded);
    current = decoded;
  }
  return stages;
}

/**
 * A line as (c), (d) and (e) read it: as written, with its JSON escapes resolved, percent-decoded, and with `+` for a
 * space. A form-encoded text has `+` for a space and `%2B` for a plus: at whichever layer a text has a `+`, the
 * spaces are set there before the layers under it are taken off.
 */
export function readings(line: string): string[] {
  const unescaped = line.includes('\\') ? withoutJsonEscapes(line) : line;
  const decoded = decodings(unescaped);
  const spaced = decoded.flatMap((text) => (text.includes('+') ? decodings(text.replaceAll('+', ' ')) : []));
  return [...new Set([line, ...decoded, ...spaced].map(normalized))];
}

/**
 * In a log line, the start of a token (`ql_<kind>_` and 43 characters) is a finding too, in any case: the prefix and
 * eight characters of the secret.
 */
const TOKEN_START = /ql_[a-z]{2}_[\w-]{8,}/gi;
/** What ends an address on either side of its `@`. */
const AROUND_ADDRESS = /[\s"'<>(){}[\]\\,;:@]/;

/** Something, `@`, something: no catalogued line holds an `@`. Read outwards from each `@`, in one pass. */
function addressesIn(text: string): string[] {
  const found: string[] = [];
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let [start, end] = [at, at + 1];
    while (start > 0 && !AROUND_ADDRESS.test(text.charAt(start - 1))) start -= 1;
    while (end < text.length && !AROUND_ADDRESS.test(text.charAt(end))) end += 1;
    if (start < at && end > at + 1) found.push(text.slice(start, end));
  }
  return found;
}

/** A value under this length is not looked for: a line holds such a string by chance. */
export const SHORTEST_SEARCHED = 8;

export type NotSearched =
  'too short' | 'an ID' | 'a date or a time' | 'a word of the contract' | 'text of the log catalogue';

const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
/** A time of day, as a needle has it (in lower case): with or without seconds, fractions and an offset. */
const TIME_OF_DAY = /^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:\d{2})?$/;
/** A date, alone or with a time of day after a `t`. */
const DATE = /^\d{4}-\d{2}-\d{2}(?:t\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:\d{2})?)?$/;
/** In a line, an ID wherever it stands; and a value that could be a part of one by chance. */
const ID_IN_A_LINE = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/g;
const LIKE_A_PART_OF_AN_ID = /^[\da-f-]+$/;

/** Every `enum` member and `const` of the contract: the words a client picks from a closed list. */
function contractWords(): ReadonlySet<string> {
  const words = new Set<string>();
  const pending: unknown[] = [spec];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node !== 'object' || node === null) continue;
    if (isObject(node)) {
      for (const member of [...listOf(node['enum']), node['const']]) {
        if (typeof member === 'string') words.add(compared(member));
      }
    }
    pending.push(...(Object.values(node) as unknown[]));
  }
  return words;
}

const CONTRACT_WORDS = contractWords();
const CATALOGUE_TEXT = LOG_VOCABULARY.map(compared);

/** A value as it is looked for. */
const needleOf = (value: string): string => compared(value).trim();
const isCatalogueText = (needle: string): boolean => CATALOGUE_TEXT.some((text) => text.includes(needle));
/** The ways that tell only what a request or a response held, not that it is secret or personal. */
const CONTENT: ReadonlySet<ValueSource> = new Set<ValueSource>(['request', 'response']);

/**
 * Why a registered value is not looked for in the lines; undefined when it is.
 *
 * The rule: everything that a request of the run carried besides its method and its path counts as personal content
 * — the values of its headers, its cookies and its query string, and every string and number of its body (R-LOG-02
 * keeps request bodies out of the logs altogether). So does everything that a response carried besides its status
 * and the request's own path — a secret that the API shows once comes in a response and nowhere else — and every
 * value registered in another way. Left out is only what cannot be told from what a log may rightly hold: a value
 * under eight characters, and of the values known from requests and responses alone an ID (a UUID), a date or a
 * time, a word of the contract's closed lists and text that is part of the catalogue's own messages, field names
 * and words. Check (b) still covers all of these: no field of the catalogue has room for them.
 */
export function notSearched(value: string, sources: ReadonlySet<ValueSource>): NotSearched | undefined {
  const needle = needleOf(value);
  if (needle.length < SHORTEST_SEARCHED) return 'too short';
  if ([...sources].some((source) => !CONTENT.has(source))) return undefined;
  if (ID.test(needle)) return 'an ID';
  if (DATE.test(needle) || TIME_OF_DAY.test(needle)) return 'a date or a time';
  if (CONTRACT_WORDS.has(needle)) return 'a word of the contract';
  if (isCatalogueText(needle)) return 'text of the log catalogue';
  return undefined;
}

export interface Registered {
  readonly value: string;
  readonly sources: ReadonlySet<ValueSource>;
}

/** A registered value that a line holds: as it is, or without its hyphens and spaces. */
export interface Held extends Registered {
  readonly squeezed: boolean;
}

/**
 * A value without its hyphens and spaces: a code that is shown in groups (a recovery code) is typed, compared and
 * stored without them, and a line that held it so would not hold the text that was registered. Not looked for when
 * that leaves fewer than eight characters or text of the catalogue (`goal content` would be found in a field name).
 */
function squeezedOf(needle: string): string | undefined {
  const squeezed = needle.replaceAll(/[\s-]+/g, '');
  return squeezed === needle || squeezed.length < SHORTEST_SEARCHED || isCatalogueText(squeezed) ? undefined : squeezed;
}

function added<Key, Item>(lists: Map<Key, Item[]>, key: Key, item: Item): void {
  const list = lists.get(key);
  if (list === undefined) lists.set(key, [item]);
  else list.push(item);
}

const FACTOR = 0x9e3779b1;
/** What the first character of a window weighs in its sum: `FACTOR` to the power of the window's length less one. */
const FIRST_WEIGHT = new Array<number>(SHORTEST_SEARCHED - 1)
  .fill(FACTOR)
  .reduce((weight, factor) => Math.imul(weight, factor), 1);
const SLOTS = 1 << 24;

/** A number for the `SHORTEST_SEARCHED` characters of a text from `start`: equal texts give equal numbers. */
function windowSum(text: string, start: number): number {
  let sum = 0;
  for (let index = start; index < start + SHORTEST_SEARCHED; index += 1) {
    sum = (Math.imul(sum, FACTOR) + text.charCodeAt(index)) | 0;
  }
  return sum;
}

/** The registered values of a run: which are looked for, and which of them a line holds, in one pass over it. */
export class SeededValues {
  readonly registered: number;
  /**
   * What is looked for, with the value it stands for: each value as it is and, where `squeezedOf` has such a form
   * for it, without its hyphens and spaces.
   */
  readonly #needles = new Map<string, Held>();
  /** The needles by the sum of their first characters, and one bit for each sum that a needle has. */
  readonly #byStart = new Map<number, string[]>();
  readonly #starts = new Uint8Array(SLOTS >>> 3);
  readonly #left = new Map<NotSearched, string[]>();
  readonly #learned = new Map<ValueSource, number>();
  #searched = 0;

  constructor(values: ReadonlyMap<string, ReadonlySet<ValueSource>>) {
    this.registered = values.size;
    for (const [value, sources] of values) {
      for (const source of sources) this.#learned.set(source, (this.#learned.get(source) ?? 0) + 1);
      const reason = notSearched(value, sources);
      if (reason !== undefined) {
        added(this.#left, reason, value);
        continue;
      }
      const needle = needleOf(value);
      const known = this.#needles.get(needle);
      // Two values that are looked for alike count once, with the ways of both.
      const asItIs = known !== undefined && !known.squeezed ? [...known.sources] : [];
      if (asItIs.length === 0) this.#searched += 1;
      this.#lookFor(needle, { value, sources: new Set([...asItIs, ...sources]), squeezed: false });
      const squeezed = squeezedOf(needle);
      // A value that is registered as it is tells more than one that only looks like it without its separators.
      if (squeezed !== undefined && !this.#needles.has(squeezed)) {
        this.#lookFor(squeezed, { value, sources, squeezed: true });
      }
    }
  }

  #lookFor(needle: string, held: Held): void {
    const fresh = !this.#needles.has(needle);
    this.#needles.set(needle, held);
    if (!fresh) return;
    const sum = windowSum(needle, 0);
    const slot = sum >>> 8;
    added(this.#byStart, sum, needle);
    this.#starts[slot >>> 3] = (this.#starts[slot >>> 3] ?? 0) | (1 << (slot & 7));
  }

  /** How many values are looked for; two that differ only in case, Unicode form or outer spaces count once. */
  get searched(): number {
    return this.#searched;
  }

  /** The values that are not looked for, by the reason. */
  get left(): ReadonlyMap<NotSearched, readonly string[]> {
    return this.#left;
  }

  /** How many values the harness learned of in each way. */
  get learned(): ReadonlyMap<ValueSource, number> {
    return this.#learned;
  }

  /**
   * The values that one of the readings of a line holds; the readings are in lower case, as the needles are. At each
   * position the sum of the next characters is carried on from the position before; where a needle starts with that
   * sum, the needles that do are compared in full. A value of hexadecimal digits and hyphens only is not found
   * inside an ID: a random request ID holds such a string by chance.
   */
  in(texts: readonly string[]): Held[] {
    const found = new Set<string>();
    for (const text of texts) {
      const last = text.length - SHORTEST_SEARCHED;
      if (last < 0) continue;
      let sum = windowSum(text, 0);
      for (let index = 0; ; index += 1) {
        const slot = sum >>> 8;
        if (((this.#starts[slot >>> 3] ?? 0) & (1 << (slot & 7))) !== 0) {
          for (const needle of this.#byStart.get(sum) ?? []) if (text.startsWith(needle, index)) found.add(needle);
        }
        if (index >= last) break;
        const leaving = Math.imul(text.charCodeAt(index), FIRST_WEIGHT);
        sum = (Math.imul(sum - leaving, FACTOR) + text.charCodeAt(index + SHORTEST_SEARCHED)) | 0;
      }
    }
    const outsideIds = (needle: string): boolean =>
      texts.some((text) => text.replace(ID_IN_A_LINE, ' ').includes(needle));
    return [...found]
      .filter((needle) => !LIKE_A_PART_OF_AN_ID.test(needle) || outsideIds(needle))
      .flatMap((needle) => this.#needles.get(needle) ?? []);
  }
}

export type FindingKind =
  | 'not one JSON object'
  | 'a message outside the catalogue'
  | 'a field outside the catalogue'
  | 'a value outside its shape'
  | 'a token'
  | 'an email address'
  | 'a registered value';

export interface Finding {
  readonly kind: FindingKind;
  /** The line's message, if the catalogue lists it. */
  readonly message: string;
  /** The message, the field and its value, or what the line holds. */
  readonly what: string;
}

const UNLISTED = '(not in the catalogue)';
const shown = (value: unknown): string => (value === undefined ? 'nothing' : JSON.stringify(value)).slice(0, 80);
const own = <Value>(record: Readonly<Record<string, Value>>, key: string): Value | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** One line (a line end may follow it) that is a JSON object. */
function objectOf(line: string): Json | undefined {
  const text = line.endsWith('\n') ? line.slice(0, -1) : line;
  if (text.includes('\n')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The fields of a line by path: an object's fields under its name (`err.name`), any other value as it is. */
function fieldsOf(value: Json, prefix = '', depth = 0): [string, unknown][] {
  return Object.entries(value).flatMap(([key, field]): [string, unknown][] =>
    isObject(field) && Object.keys(field).length > 0 && depth < 4
      ? fieldsOf(field, `${prefix}${key}.`, depth + 1)
      : [[`${prefix}${key}`, field]],
  );
}

/**
 * Check (b): the line's message, its level, and every field with its value. Of two fields with one name `JSON.parse`
 * keeps the last, so (b) reads that one alone. A line has a name twice only when a child logger or a log call gives
 * a field a name that the logger writes itself: `log-rules.ts` reports a child logger in `src/`, and such a name
 * where a log call writes it out.
 */
function catalogueFindings(line: Json): Finding[] {
  const { msg, level, ...fields } = line;
  const listed = typeof msg === 'string' ? own(CATALOGUE, msg) : undefined;
  if (typeof msg !== 'string' || listed === undefined) {
    const what = msg === undefined ? '(no message)' : shown(msg);
    return [{ kind: 'a message outside the catalogue', message: UNLISTED, what }];
  }
  const outside = (field: string, value: unknown, is: string): Finding => ({
    kind: 'a value outside its shape',
    message: msg,
    what: `${field}: ${shown(value)} is not ${is}`,
  });
  return [
    ...(level === listed.level ? [] : [outside('level', level, listed.level)]),
    ...fieldsOf(fields).flatMap(([field, value]): Finding[] => {
      const shape = own(LINE_FIELDS, field) ?? own(listed.fields, field);
      if (shape === undefined) return [{ kind: 'a field outside the catalogue', message: msg, what: field }];
      return shape.allows(value) ? [] : [outside(field, value, shape.is)];
    }),
  ];
}

const distinct = (found: readonly string[]): string[] => [...new Set(found)];

interface Examined {
  readonly object: Json | undefined;
  readonly findings: Finding[];
  /** The line's words in fields whose shape is one word of an alphabet: the field and the word. */
  readonly words: (readonly [string, string])[];
}

function openWordsOf(line: Json): (readonly [string, string])[] {
  const { msg } = line;
  const listed = typeof msg === 'string' ? own(CATALOGUE, msg) : undefined;
  if (listed === undefined) return [];
  return fieldsOf(line).flatMap(([field, value]) =>
    typeof value === 'string' && own(listed.fields, field)?.open === true ? [[field, value] as const] : [],
  );
}

function examined(line: string, values: SeededValues): Examined {
  const object = objectOf(line);
  const structure: Finding[] =
    object === undefined
      ? [{ kind: 'not one JSON object', message: UNLISTED, what: shown(line) }]
      : catalogueFindings(object);
  const msg = object?.['msg'];
  const message = typeof msg === 'string' && own(CATALOGUE, msg) !== undefined ? msg : UNLISTED;
  const texts = readings(line);
  const held = (kind: FindingKind, found: readonly string[]): Finding[] =>
    found.map((what) => ({ kind, message, what }));
  const registered = values
    .in(distinct(texts.map((text) => text.toLowerCase())))
    .map(({ value, sources, squeezed }) => {
      const form = squeezed ? ' without its hyphens and spaces' : '';
      return `${shown(value)}${form}, known from: ${[...sources].sort().join(', ')}`;
    });
  return {
    object,
    words: object === undefined ? [] : openWordsOf(object),
    findings: [
      ...structure,
      ...held('a token', distinct(texts.flatMap((text) => text.match(TOKEN_START) ?? []))),
      ...held('an email address', distinct(texts.flatMap(addressesIn))),
      ...held('a registered value', registered),
    ],
  };
}

/** What is wrong with one captured line: checks (a) to (e), each whatever the others find. */
export const lineFindings = (line: string, values: SeededValues): Finding[] => examined(line, values).findings;

export interface LineFinding extends Finding, CapturedLine {}

export interface CaptureCheck {
  readonly lines: number;
  /** The lines with a finding. */
  readonly reported: number;
  /** The test files whose processes wrote lines. */
  readonly testFiles: readonly string[];
  readonly findings: readonly LineFinding[];
  /** Every distinct service, level, message and set of fields that the run logged, with the number of its lines. */
  readonly logged: ReadonlyMap<string, number>;
  /** By field, the words that the run had where the catalogue takes one word of an alphabet instead of a list. */
  readonly words: ReadonlyMap<string, ReadonlySet<string>>;
  readonly values: SeededValues;
  readonly damaged: readonly string[];
}

const EVERY_LINE = ['msg', 'level', 'service', 'time'];

function describedAs(object: Json | undefined): string {
  if (object === undefined) return '(not one JSON object)';
  const fields = fieldsOf(object)
    .map(([field]) => field)
    .filter((field) => !EVERY_LINE.includes(field))
    .sort();
  return `${shown(object['service'])} ${shown(object['level'])} ${shown(object['msg'])} [${fields.join(', ')}]`;
}

/** Checks every line of a capture against the catalogue and against everything the run registered. */
export function checkCapture(capture: Capture): CaptureCheck {
  const values = new SeededValues(capture.values);
  const logged = new Map<string, number>();
  const words = new Map<string, Set<string>>();
  const findings: LineFinding[] = [];
  let reported = 0;
  for (const line of capture.lines) {
    const { object, findings: found, words: open } = examined(line.text, values);
    const described = describedAs(object);
    logged.set(described, (logged.get(described) ?? 0) + 1);
    for (const [field, word] of open) words.set(field, (words.get(field) ?? new Set<string>()).add(word));
    for (const finding of found) findings.push({ ...finding, ...line });
    if (found.length > 0) reported += 1;
  }
  const testFiles = [...new Set(capture.lines.flatMap(({ testFile }) => testFile ?? []))].sort();
  const { length: lines } = capture.lines;
  return { lines, reported, testFiles, findings, logged, words, values, damaged: capture.damaged };
}

/** The summary names this many groups; the file has every finding. */
const SUMMARY_GROUPS = 25;
/** The report names this many words of a field. */
const WORDS_OF_A_FIELD = 100;

const writtenBy = (testFile: string | undefined): string => testFile ?? 'a process that named no test file';

/** The findings by kind and message, each with one example and the test files whose processes wrote the lines. */
export function findingsSummary(check: CaptureCheck): string {
  const groups = new Map<string, LineFinding[]>();
  for (const finding of check.findings) added(groups, `${finding.kind}\n${finding.message}`, finding);
  const described = [...groups.values()].slice(0, SUMMARY_GROUPS).flatMap((group) => {
    const [example] = group;
    if (example === undefined) return [];
    const files = distinct(group.map(({ testFile }) => writtenBy(testFile))).sort();
    const more = files.length > 3 ? ` and ${String(files.length - 3)} more` : '';
    return [
      `- ${example.kind}, message ${shown(example.message)}: ${plural(group.length, 'finding')}`,
      `    written by ${files.slice(0, 3).join(', ')}${more}`,
      `    for example ${example.what}`,
      `    in ${example.text.trimEnd()}`,
    ];
  });
  const [findings, lines] = [plural(check.findings.length, 'finding'), plural(check.lines, 'captured line')];
  const found = [
    `${findings} in ${String(check.reported)} of ${lines}: a line holds what a log must not hold.`,
    'Fix what logs it. test/helpers/log-catalogue.ts takes a new message or field only if a log may hold it.',
    ...described,
    ...(groups.size > SUMMARY_GROUPS ? [`… and ${plural(groups.size - SUMMARY_GROUPS, 'more group')}`] : []),
  ];
  const damaged = plural(check.damaged.length, 'record');
  const unread = `${damaged} of the capture cannot be read: a process died while it wrote.`;
  return [
    'Log capture (R-LOG-02):',
    ...(check.findings.length === 0 ? [] : found),
    ...(check.damaged.length === 0 ? [] : [unread]),
  ].join('\n');
}

/** Everything about a run's capture: its size, what was registered, every finding, and what was logged. */
export function captureReport(check: CaptureCheck): string {
  const { values } = check;
  const counted = (counts: ReadonlyMap<string, number | readonly string[]>): string =>
    [...counts]
      .sort(([one], [other]) => one.localeCompare(other))
      .map(([name, count]) => `${String(typeof count === 'number' ? count : count.length)} ${name}`)
      .join(', ');
  const leftAs = (reason: NotSearched): string[] =>
    (values.left.get(reason) ?? []).map((value) => `  ${reason}: ${shown(value)}`).sort();
  return [
    'Log capture of the test run (R-LOG-02)',
    '',
    `${plural(check.lines, 'line')} from ${plural(check.testFiles.length, 'test file')}`,
    `${plural(values.registered, 'registered value')}, known from: ${counted(values.learned)}`,
    `${String(values.searched)} looked for; not looked for: ${counted(values.left)}`,
    ...leftAs('a word of the contract'),
    ...leftAs('text of the log catalogue'),
    '',
    `Findings: ${String(check.findings.length)}`,
    ...check.findings.map(
      ({ kind, message, what, testFile, text }) =>
        `${kind} | ${shown(message)} | ${what} | ${writtenBy(testFile)} | ${text.trimEnd()}`,
    ),
    ...check.damaged.map((record) => `an unreadable record of the capture | ${shown(record)}`),
    '',
    'Logged: lines, service, level, message [fields]',
    ...[...check.logged]
      .sort(([one], [other]) => one.localeCompare(other))
      .map(([described, count]) => `${String(count).padStart(8)} ${described}`),
    '',
    'Words in the fields that take one word of an alphabet, not one of a list',
    ...[...check.words]
      .sort(([one], [other]) => one.localeCompare(other))
      .map(([field, words]) => {
        const listed = [...words].sort().slice(0, WORDS_OF_A_FIELD);
        const more = words.size > listed.length ? ` … and ${String(words.size - listed.length)} more` : '';
        return `  ${field}: ${listed.join(', ')}${more}`;
      }),
    '',
  ].join('\n');
}

/**
 * The problems of a run's capture, for the global teardown. The whole report goes to `reportPath` if one is given
 * (`LOG_CAPTURE_REPORT`) and, when the capture has findings, to a file that the problem names.
 */
export function logCaptureProblems(directory: string, reportPath?: string): string[] {
  const check = checkCapture(readCapture(captureFilesIn(directory)));
  const report = captureReport(check);
  if (reportPath !== undefined && reportPath !== '') writeFileSync(reportPath, report);
  if (check.findings.length === 0 && check.damaged.length === 0) return [];
  const listed = join(mkdtempSync(join(tmpdir(), 'questline-log-findings-')), 'findings.txt');
  writeFileSync(listed, report);
  return [`${findingsSummary(check)}\nEvery finding: ${listed}`];
}
