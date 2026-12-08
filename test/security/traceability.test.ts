import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { sourcesUnder, type Source } from '../helpers/log-rules.ts';

/**
 * Traceability (docs/test-strategy.md §1, principle 5): every security requirement (docs/requirements.md §3), every
 * privacy requirement (§4) and every threat (docs/security/threat-model.md §3) has a test whose title carries its ID
 * in square brackets, or stands in `WITHOUT_A_TEST` with the reason why it has none.
 *
 * The titles are read from the syntax of the test files, so what only looks like a test is not read: the `.test(…)` of
 * a pattern, a test's source kept as a string. What this file cannot show is that the test under a title proves what
 * the ID says: that is read by a person, when the ID is put there.
 *
 * No title of this file carries an ID: it would count as a proof like any other, and a test below holds it to that.
 */

/**
 * The IDs that need a test and have none, each with the reason. The list can only shrink: an entry whose ID a title
 * carries, or whose ID is not one that needs a test, fails the test below. The requirements among the entries are put
 * to the PM as open item O-26 (docs/requirements.md §7).
 */
const WITHOUT_A_TEST: readonly { readonly id: string; readonly reason: string }[] = [
  {
    id: 'R-ENC-04',
    reason:
      'A document, not behaviour: section 2 of the threat model states what the encryption protects against and ' +
      'evaluates end-to-end encryption for v2.',
  },
  {
    id: 'R-SUP-05',
    reason:
      'A rule for developers and CI, not behaviour of the code: synthetic data only, kept by process ' +
      '(docs/privacy/data-inventory.md §4); the repository holds no seed data.',
  },
  {
    id: 'R-PRIV-02',
    reason:
      'No test: none recognises an analytics, tracking, advertising or crash-reporting package the way the test of ' +
      'R-GMB-05 recognises a payment SDK; the allowlist test of R-SUP-01 only makes every runtime dependency a ' +
      'documented one.',
  },
  {
    id: 'R-PRIV-03',
    reason:
      'A rule of the process and a document, not behaviour: the PM approves each processor, and ' +
      'docs/privacy/processors.md lists them.',
  },
  {
    id: 'R-PRIV-09',
    reason: 'A document, not behaviour: the DPIA (docs/privacy/dpia.md), which assesses the gambles as its risk R-15.',
  },
  {
    id: 'R-03',
    reason:
      'A control of the infrastructure, outside this code base: the append-only log storage of the provider (the ' +
      'row says n/a).',
  },
  {
    id: 'I-20',
    reason:
      'Nothing to test in this code base: the server sends no push notification in v1, and the rest is guidance ' +
      'for the client (docs/client-security.md §3; the row says n/a).',
  },
  {
    id: 'I-21',
    reason:
      'Checked by a job of CI, not by a test: the Semgrep rule questline-non-constant-outbound-url ' +
      '(.semgrep/questline.yml, job semgrep), which that job also runs against its own examples.',
  },
  {
    id: 'D-12',
    reason: 'No test yet: open item O-20 (the row says none yet; measured by hand on 2026-11-25).',
  },
];

const REQUIREMENTS = 'docs/requirements.md';
const THREAT_MODEL = 'docs/security/threat-model.md';
const THIS_FILE = 'test/security/traceability.test.ts';

/** A requirement as its table defines it: `R-AUTH-04`. */
const REQUIREMENT = /^R-[A-Z]+-\d{2}$/;
/** A threat as its table defines it, by the letter of its kind (STRIDE): `S-03`, and `R-02` for repudiation. */
const THREAT = /^[DEIRST]-\d{2}$/;

const requirements = readFileSync(REQUIREMENTS, 'utf8');
const threatModel = readFileSync(THREAT_MODEL, 'utf8');

/** Where the IDs that need a test are defined: in the tables under these headings, found by the heading alone. */
const IN_SCOPE = [
  { file: REQUIREMENTS, markdown: requirements, heading: '## 3. ', shape: REQUIREMENT },
  { file: REQUIREMENTS, markdown: requirements, heading: '## 4. ', shape: REQUIREMENT },
  { file: THREAT_MODEL, markdown: threatModel, heading: '## 3. ', shape: THREAT },
];

interface Line {
  readonly number: number;
  readonly text: string;
}

const linesOf = (markdown: string): Line[] =>
  markdown.split(/\r?\n/).map((text, index) => ({ number: index + 1, text }));

/** The lines under the heading that begins with `heading`, up to the next heading of its level. */
function sectionOf(markdown: string, heading: string): Line[] | undefined {
  const lines = linesOf(markdown);
  const level = heading.slice(0, heading.indexOf(' ') + 1);
  const start = lines.findIndex(({ text }) => text.startsWith(heading));
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(({ text }) => text.startsWith(level));
  return end === -1 ? rest : rest.slice(0, end);
}

interface Tables {
  /** Each table as its lines: the header, the line under it, the rows. */
  readonly tables: Line[][];
  /** The lines under a table that are neither a row of it nor the empty line that ends it. */
  readonly astray: Line[];
}

/**
 * The tables among the lines. A table is made of lines that begin with `|`, and it ends at an empty line or with the
 * lines. Any other line under it is astray: Markdown shows a row that lost its first `|` as a row all the same, and
 * read as the table's end it would go unread. The table goes on under such a line.
 */
function tablesAmong(lines: readonly Line[]): Tables {
  const tables: Line[][] = [];
  const astray: Line[] = [];
  let open: Line[] | undefined;
  for (const line of lines) {
    if (line.text.startsWith('|')) {
      if (open === undefined) {
        open = [line];
        tables.push(open);
      } else {
        open.push(line);
      }
    } else if (line.text.trim() === '') {
      open = undefined;
    } else if (open !== undefined) {
      astray.push(line);
    }
  }
  return { tables, astray };
}

const firstCellOf = (row: string): string => (row.split('|')[1] ?? '').trim();
const UNDER_THE_HEADER = /^:?-+:?$/;
/** `R-AUTH` of `R-AUTH-04`, `S` of `S-03`. */
const familyOf = (id: string): string => id.replace(/-\d+$/, '');

interface Definitions {
  /** The IDs of the rows, in the order of the document. */
  readonly ids: string[];
  /** The families of each table, in the order of the document. */
  readonly families: string[][];
  readonly problems: string[];
}

/**
 * The IDs that the tables under a heading define: the first cell of every row. Each table must be headed `ID` and
 * hold nothing but IDs of the shape, and nothing but an empty line may end it, so that neither a row written
 * differently, nor a row without its first `|`, nor a table cut in two by an empty line goes unread.
 */
function definitionsUnder(file: string, markdown: string, heading: string, shape: RegExp): Definitions {
  const ids: string[] = [];
  const families: string[][] = [];
  const problems: string[] = [];
  const section = sectionOf(markdown, heading);
  if (section === undefined) problems.push(`${file}: no heading that begins with ${JSON.stringify(heading)}`);
  const at = (line: Line): string => `${file}:${String(line.number)}`;
  const { tables, astray } = tablesAmong(section ?? []);
  for (const line of astray) {
    problems.push(`${at(line)}: under a table, and neither a row that begins with | nor the empty line that ends it`);
  }
  for (const [header, underHeader, ...rows] of tables) {
    if (header === undefined) continue;
    if (firstCellOf(header.text) !== 'ID') problems.push(`${at(header)}: a table whose first column is not ID`);
    if (underHeader === undefined || !UNDER_THE_HEADER.test(firstCellOf(underHeader.text))) {
      problems.push(`${at(header)}: a table without the line of dashes under its header`);
    }
    const found: string[] = [];
    for (const row of rows) {
      const id = firstCellOf(row.text);
      if (shape.test(id)) found.push(id);
      else problems.push(`${at(row)}: the first cell ${JSON.stringify(id)} is not an ID`);
    }
    ids.push(...found);
    families.push([...new Set(found.map(familyOf))]);
  }
  return { ids, families, problems };
}

/** The first cell of every table row of a document, wherever it stands: every ID that the document defines. */
const firstCellsOf = (markdown: string): string[] =>
  linesOf(markdown)
    .filter(({ text }) => text.startsWith('|'))
    .map(({ text }) => firstCellOf(text));

/** An ID as a title carries it: a requirement, a threat or a residual risk (`RR-3`), whatever its number. */
const CARRIED = /^(?:R-[A-Z]+|RR|[DEIRST])-\d+$/;
/** What looks like one, in letters of either case, wherever it stands but directly after a letter or a digit. */
const LIKE_AN_ID = /(?<![a-z\d])(?:R-[a-z]+|RR|[DEIRST])-\d/i;
const NUMBER = /^\d+$/;
const LONGEST_RANGE = 100;
const IN_BRACKETS = /\[([^[\]]*)\]/g;

/** `R-QST-` of `R-QST-01`: an ID without its number. */
const beforeTheNumberOf = (id: string): string => id.slice(0, id.lastIndexOf('-') + 1);

/** A range written out, `R-QST-01…06` or with the family again, `S-01…S-05`: from its first ID and what follows `…`. */
function rangeOf(first: string, ends: readonly string[]): string[] | undefined {
  const family = beforeTheNumberOf(first);
  const from = first.slice(family.length);
  const [end = ''] = ends;
  const to = end.startsWith(family) ? end.slice(family.length) : end;
  const count = NUMBER.test(to) ? Number(to) - Number(from) + 1 : 0;
  if (ends.length > 1 || count < 2 || count > LONGEST_RANGE) return undefined;
  return Array.from({ length: count }, (_, index) => family + String(Number(from) + index).padStart(from.length, '0'));
}

/** A list with slashes written out, `R-ACH-01/02/08`: its first ID, and the family with each number after a slash. */
function listOf(first: string, numbers: readonly string[]): string[] | undefined {
  const family = beforeTheNumberOf(first);
  const digits = first.length - family.length;
  if (!numbers.every((number) => NUMBER.test(number) && number.length === digits)) return undefined;
  return [first, ...numbers.map((number) => family + number)];
}

/**
 * The IDs that one part of a bracket names: an ID, a range of them or a list with slashes, written out. Any other
 * part that holds what looks like an ID is given as it stands, which no document defines, so that it is found and not
 * passed over: a range or a list that cannot be written out (backwards, of one, too long, into another family, a
 * number of other length), an ID with anything attached to it or in small letters, an ID among other words.
 */
function idsOf(part: string): string[] {
  if (CARRIED.test(part)) return [part];
  const [first = '', ...ends] = part.split('…');
  if (ends.length > 0 && CARRIED.test(first)) return rangeOf(first, ends) ?? [part];
  const [head = '', ...numbers] = part.split('/');
  if (numbers.length > 0 && CARRIED.test(head)) return listOf(head, numbers) ?? [part];
  return LIKE_AN_ID.test(part) ? [part] : [];
}

/**
 * What a title carries: the parts of its square brackets, apart by commas, that name IDs or look as if they did.
 * Other families (`A-18`, `Q-31`, `ADR-0007`) and other text are left.
 */
function idsIn(title: string): string[] {
  return [...title.matchAll(IN_BRACKETS)].flatMap(([, group = '']) =>
    group.split(',').flatMap((part) => idsOf(part.trim())),
  );
}

interface Title {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  /** False for a test that is not run — `.skip`, `.todo`, or inside such a block —, which proves nothing. */
  readonly run: boolean;
}

const TESTS = new Set(['describe', 'it', 'test']);
const NOT_RUN = new Set(['skip', 'todo']);
/** What takes a table or a condition and gives back the function that takes the title: `it.each(table)`. */
const TAKES_NO_TITLE = new Set(['each', 'for', 'runIf', 'skipIf']);
/** What stands where a template literal has a substitution: no part of an ID, a bracket or a comma. */
const SUBSTITUTION = '${}';

/** The name a call begins with and what follows it: `it` and `skip`, `each` of `it.skip.each(table)(title, …)`. */
function calleeOf(expression: ts.Expression): { name: string; modifiers: string[] } | undefined {
  const modifiers: string[] = [];
  let current = expression;
  for (;;) {
    if (ts.isIdentifier(current)) return { name: current.text, modifiers };
    if (ts.isPropertyAccessExpression(current)) {
      modifiers.unshift(current.name.text);
      current = current.expression;
    } else if (ts.isElementAccessExpression(current) && ts.isStringLiteralLike(current.argumentExpression)) {
      modifiers.unshift(current.argumentExpression.text);
      current = current.expression;
    } else if (ts.isCallExpression(current)) {
      current = current.expression;
    } else if (ts.isTaggedTemplateExpression(current)) {
      current = current.tag;
    } else {
      return undefined;
    }
  }
}

/** What a call's own callee ends in: `each` of `it.each(table)`, nothing of `it.each(table)(title, …)`. */
function lastNameOf(expression: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) {
    return expression.argumentExpression.text;
  }
  return undefined;
}

/**
 * Whether a call takes no title, whatever its first argument: it is called itself, as `it.each(table)` of
 * `it.each(table)(title, …)` is, or it is such a call of `each` and the like, which registers no test wherever it
 * stands — as a value, `expect(it.each('[S-03]'))`, it would otherwise pass for a title.
 */
function takesNoTitle(call: ts.CallExpression): boolean {
  if (ts.isCallExpression(call.parent) && call.parent.expression === call) return true;
  return TAKES_NO_TITLE.has(lastNameOf(call.expression) ?? '');
}

/** A title written as a string or as a template literal: of a template with substitutions, its literal parts. */
function writtenTitleOf(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return undefined;
  return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(SUBSTITUTION);
}

/**
 * The titles of the calls of `describe`, `it` and `test` in a file, in whatever form: `it(title, …)`,
 * `it.each(table)(title, …)`, `describe.runIf(condition)(title, …)`. The title is the first argument of the last
 * call of such a chain; `table` and `condition` are none.
 */
function titlesOf({ file, text }: Source): Title[] {
  const titles: Title[] = [];
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node, run: boolean): void => {
    let runWithin = run;
    if (ts.isCallExpression(node) && !takesNoTitle(node)) {
      const callee = calleeOf(node.expression);
      const title = writtenTitleOf(node.arguments[0]);
      if (callee !== undefined && TESTS.has(callee.name) && title !== undefined) {
        runWithin = run && !callee.modifiers.some((modifier) => NOT_RUN.has(modifier));
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        titles.push({ file, line, text: title, run: runWithin });
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child, runWithin);
    });
  };
  visit(sourceFile, true);
  return titles;
}

const inScope = IN_SCOPE.map(({ file, markdown, heading, shape }) => ({
  file,
  heading,
  ...definitionsUnder(file, markdown, heading, shape),
}));
/** Every security requirement, privacy requirement and threat. */
const needATest = inScope.flatMap(({ ids }) => ids);
const definedTwice = needATest.filter((id, index) => needATest.indexOf(id) !== index);
/** Every ID that the two documents define, in any of their sections. */
const defined = new Set([requirements, threatModel].flatMap(firstCellsOf));

const isTestFile = (file: string): boolean => file.endsWith('.test.ts');
const testFiles = [...sourcesUnder('src'), ...sourcesUnder('test')].filter(({ file }) => isTestFile(file));
const titles = testFiles.flatMap(titlesOf);
/** ID → where a title of a test that is run carries it. */
const carriedAt = new Map<string, string[]>();
for (const title of titles.filter(({ run }) => run)) {
  for (const id of idsIn(title.text)) {
    carriedAt.set(id, [...(carriedAt.get(id) ?? []), `${title.file}:${String(title.line)}`]);
  }
}

describe('traceability from the requirements and the threat model to the tests', () => {
  it('reads every table under their headings as a table of IDs: headed ID, each row an ID of its kind, none twice', () => {
    expect([
      ...inScope.flatMap(({ problems }) => problems),
      ...definedTwice.map((id) => `${id}: defined a second time`),
    ]).toEqual([]);
  });

  // A heading or a table written differently must not empty the search unseen: what is found is pinned by its
  // families, table by table, and not by a number of rows.
  it('finds the IDs that need a test there, each family in its table and no table without one', () => {
    expect(inScope.map(({ file, heading, families }) => ({ file, heading, families }))).toEqual([
      {
        file: REQUIREMENTS,
        heading: '## 3. ',
        families: [['R-AUTH'], ['R-AUTHZ'], ['R-IN', 'R-OUT', 'R-TLS'], ['R-ENC'], ['R-LOG'], ['R-SUP']],
      },
      { file: REQUIREMENTS, heading: '## 4. ', families: [['R-PRIV']] },
      { file: THREAT_MODEL, heading: '## 3. ', families: [['S'], ['T'], ['R'], ['I'], ['D'], ['E']] },
    ]);
  });

  it('reads the unit tests, the integration tests, the end-to-end test and this file', () => {
    expect(testFiles.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        'src/platform/crypto/tokens.test.ts',
        'test/integration/refresh.test.ts',
        'test/e2e/smoke.test.ts',
        THIS_FILE,
      ]),
    );
  });

  // A title of this file is read like any other: with an ID in it, it would count as a proof of that ID.
  it('carries no ID in a title of its own, nor anything that it would report as one', () => {
    const own = titles.filter(({ file }) => file === THIS_FILE);

    expect(own).not.toEqual([]);
    expect(
      own.filter(({ text }) => idsIn(text).length > 0).map(({ line, text }) => `${String(line)}: ${text}`),
    ).toEqual([]);
  });

  it('finds a test title for every one of them, or its reason in the list of those without a test', () => {
    const listed = new Set(WITHOUT_A_TEST.map(({ id }) => id));

    expect(
      needATest.filter((id) => !carriedAt.has(id) && !listed.has(id)),
      'IDs that no test title carries in square brackets and that WITHOUT_A_TEST does not list',
    ).toEqual([]);
  });

  it('lists as without a test only IDs that need one and have none, each once and with its reason', () => {
    const listed = WITHOUT_A_TEST.map(({ id }) => id);
    const problems = WITHOUT_A_TEST.flatMap(({ id, reason }, index) => [
      ...(needATest.includes(id) ? [] : [`${id}: not an ID that needs a test`]),
      ...(carriedAt.has(id)
        ? [`${id}: has a test, take it off the list (${(carriedAt.get(id) ?? []).join(', ')})`]
        : []),
      ...(listed.indexOf(id) === index ? [] : [`${id}: listed twice`]),
      ...(reason.trim() === '' ? [`${id}: no reason`] : []),
    ]);

    expect(problems).toEqual([]);
  });

  it('finds in the brackets of the titles no ID that the two documents do not define, nor what only looks like one', () => {
    const unknown = titles.flatMap(({ file, line, text }) =>
      idsIn(text)
        .filter((id) => !defined.has(id))
        .map((id) => `${file}:${String(line)}: ${id}`),
    );

    expect(unknown).toEqual([]);
  });
});

/** The reader, on made-up titles and sources. Their IDs are of no document, so that one read from here would show. */
describe('the reader of test titles', () => {
  const read = (...lines: string[]): { text: string; run: boolean }[] =>
    titlesOf({ file: 'made-up.test.ts', text: lines.join('\n') }).map(({ text, run }) => ({ text, run }));

  it('takes the IDs between square brackets, apart by commas, and leaves other families and other words', () => {
    expect(idsIn('refuses a stale token [R-ZZZ-91, A-18, Q-31, ADR-0007, RR-91 , T-92, RLS, architecture §3]')).toEqual(
      ['R-ZZZ-91', 'RR-91', 'T-92'],
    );
    expect(idsIn('marks the operations with `security: []` as public')).toEqual([]);
    expect(idsIn('no brackets at all')).toEqual([]);
  });

  it('counts no ID outside square brackets, in whatever form', () => {
    expect(idsIn('S-91 is refused (T-92), as R-ZZZ-91/92 and s-93b say, and T-94…96')).toEqual([]);
  });

  it('leaves other families and other words, also what would look like an ID but for the letter or digit before it', () => {
    expect(
      idsIn('refuses it [A-18, Q-31, ADR-0007, O-22, X-91, RFC 6238 §5.2, AES-256, HS-256, 2S-91, D-, T-x, R-ZZZ-]'),
    ).toEqual([]);
  });

  it('writes out a list with slashes: the ID, and its family with each number after a slash', () => {
    expect(idsIn('edits it [R-ZZZ-91/92/96, Q-34, RR-98/99]')).toEqual([
      'R-ZZZ-91',
      'R-ZZZ-92',
      'R-ZZZ-96',
      'RR-98',
      'RR-99',
    ]);
    expect(idsIn('edits it [S-91/92]')).toEqual(['S-91', 'S-92']);
  });

  it('gives a list that cannot be written out as it stands, to be found as undefined', () => {
    const parts = [
      'R-ZZZ-91/2',
      'S-91/092',
      'S-91/T-92',
      'S-91/',
      'S-91//92',
      'S-91/92b',
      'S-91/92 and more',
      'S-91 / 92',
      'R-ZZZ-91/92…94',
    ];

    expect(idsIn(`edits it [${parts.join(', ')}]`)).toEqual(parts);
  });

  it('gives whatever else holds what looks like an ID as it stands, in letters of either case', () => {
    const parts = [
      'S-91b',
      'see T-92',
      'r-zzz-91',
      'R-ZZZ-91 (lifetime)',
      '(E-91)',
      's-93',
      'rr-91',
      'R-zzz-91x',
      'the-I-91',
      '…S-91',
      'S-91b…93',
    ];

    expect(idsIn(`refuses it [${parts.join(', ')}]`)).toEqual(parts);
  });

  it('writes out a range, with or without the family at its end', () => {
    expect(idsIn('checks in [R-ZZZ-91…93, Q-34]')).toEqual(['R-ZZZ-91', 'R-ZZZ-92', 'R-ZZZ-93']);
    expect(idsIn('checks in [S-98…S-101]')).toEqual(['S-98', 'S-99', 'S-100', 'S-101']);
    expect(idsIn('checks in [RR-98…100]')).toEqual(['RR-98', 'RR-99', 'RR-100']);
  });

  it('gives a range that cannot be written out as it stands, to be found as undefined', () => {
    expect(idsIn('checks in [R-ZZZ-93…91, S-91…91, T-91…999, S-91…T-93, S-91…93…95, S-91…]')).toEqual([
      'R-ZZZ-93…91',
      'S-91…91',
      'T-91…999',
      'S-91…T-93',
      'S-91…93…95',
      'S-91…',
    ]);
    expect(idsIn('checks in [Q-05c…f, A-01…03]')).toEqual([]);
  });

  it('takes an ID whatever its number, so that a mistyped one is found as undefined', () => {
    expect(idsIn('refuses it [S-9, R-ZZZ-4, T-123]')).toEqual(['S-9', 'R-ZZZ-4', 'T-123']);
  });

  it('reads the titles of describe, it and test, nested or not', () => {
    expect(
      read(
        "describe('a block [S-91]', () => {",
        "  it('a test [T-92]', () => {});",
        "  test('another', async () => {});",
        '});',
      ),
    ).toEqual([
      { text: 'a block [S-91]', run: true },
      { text: 'a test [T-92]', run: true },
      { text: 'another', run: true },
    ]);
  });

  it('reads the title after each, runIf and the like, and takes neither the table nor the condition for one', () => {
    expect(
      read(
        "it.each(['[S-91]', '[S-92]'])('refuses %s [T-91]', () => {});",
        "it.each('[S-93]')('a table that is a string [T-92]', () => {});",
        "describe.each(cases)('with %s [T-93]', () => {});",
        "describe.runIf(process.platform === 'linux')('on Linux [T-94]', () => {});",
        "it.skipIf('[S-94]')('unless [T-95]', () => {});",
        "it.concurrent.each(cases)('at once [T-96]', () => {});",
        "it.each`\n  a | b\n  ${1} | ${'[S-95]'}\n`('from a tagged table [T-97]', () => {});",
      ),
    ).toEqual([
      { text: 'refuses %s [T-91]', run: true },
      { text: 'a table that is a string [T-92]', run: true },
      { text: 'with %s [T-93]', run: true },
      { text: 'on Linux [T-94]', run: true },
      { text: 'unless [T-95]', run: true },
      { text: 'at once [T-96]', run: true },
      { text: 'from a tagged table [T-97]', run: true },
    ]);
  });

  it('takes no call of each, for, runIf or skipIf for a title, wherever it stands: it makes what takes the title', () => {
    expect(
      read(
        "expect(it.each('[S-91]')).toBeTypeOf('function');",
        "const forEvery = it.for('[S-92]');",
        "const onLinux = describe.runIf('[S-93]');",
        'export const unless = test.skipIf(`[S-94]`);',
        "void [describe.each('[S-95]'), it.skip.each('[S-96]'), it['each']('[S-97]')];",
        "it.each(table)('with a table [T-91]', () => {});",
        "describe.runIf(condition)('on a condition [T-92]', () => {});",
        "it.for(table)('for every row [T-93]', () => {});",
        "onLinux('through a name, which is not followed [S-98]', () => {});",
      ),
    ).toEqual([
      { text: 'with a table [T-91]', run: true },
      { text: 'on a condition [T-92]', run: true },
      { text: 'for every row [T-93]', run: true },
    ]);
  });

  it('reads a template literal: all of it without a substitution, its written parts with one', () => {
    const [plain, substituted, split] = read(
      'it(`a plain template [S-91]`, () => {});',
      "it(`takes ${String(count)} tries [T-92, ${'S-92'}]`, () => {});",
      'it(`an ID in two parts [S-9${digit}, R-${family}-91, T-93${suffix}]`, () => {});',
    );

    expect(plain).toEqual({ text: 'a plain template [S-91]', run: true });
    expect(idsIn(substituted?.text ?? '')).toEqual(['T-92']);
    // An ID in two parts is not written out, so the title cannot say which ID it carries: found as undefined.
    expect(idsIn(split?.text ?? '')).toEqual([`S-9${SUBSTITUTION}`, `T-93${SUBSTITUTION}`]);
  });

  it('reads no title that is not written out: a name, a sum of strings, a call', () => {
    expect(
      read(
        "const title = 'held in a name [S-91]';",
        'it(title, () => {});',
        "it('a sum ' + 'of strings [S-92]', () => {});",
        "it(titleOf('[S-93]'), () => {});",
      ),
    ).toEqual([]);
  });

  it('counts no title of a test that is not run: skip, todo, or inside a block that is skipped', () => {
    expect(
      read(
        "it.skip('skipped [S-91]', () => {});",
        "it.todo('to do [S-92]');",
        "it.skip.each(cases)('skipped each [S-93]', () => {});",
        "it['skip']('skipped by a string [S-94]', () => {});",
        "describe.skip('a skipped block [S-95]', () => {",
        "  it('inside it [S-96]', () => {});",
        "  describe('deeper [S-97]', () => {",
        "    it.each(cases)('still inside [S-98]', () => {});",
        '  });',
        '});',
        "it('run [T-91]', () => {});",
      ),
    ).toEqual([
      { text: 'skipped [S-91]', run: false },
      { text: 'to do [S-92]', run: false },
      { text: 'skipped each [S-93]', run: false },
      { text: 'skipped by a string [S-94]', run: false },
      { text: 'a skipped block [S-95]', run: false },
      { text: 'inside it [S-96]', run: false },
      { text: 'deeper [S-97]', run: false },
      { text: 'still inside [S-98]', run: false },
      { text: 'run [T-91]', run: true },
    ]);
  });

  it('reads no call that only looks like one: in a string, in a comment, of a pattern, of another function', () => {
    expect(
      read(
        'const source = "it(\'in a string [S-91]\', () => {});";',
        "const other = `describe('in a template [S-92]', () => {\n  it('and inside it [S-93]', () => {});\n});`;",
        "// it('in a comment [S-94]', () => {});",
        "/* test('in another comment [S-95]', () => {}); */",
        "const found = /\\[S-96\\]/.test('[S-96]');",
        "pattern.test('of a pattern [S-97]');",
        "audit('of another function [S-98]', () => {});",
        "suite.it('of a property [S-99]', () => {});",
        "it('a real one [T-91]', () => {});",
      ),
    ).toEqual([{ text: 'a real one [T-91]', run: true }]);
  });
});

/** The reader of the documents, on made-up Markdown: its IDs are of no document either. */
describe('the reader of the tables', () => {
  const HEAD = ['# A made-up document', '', '## 9. Made-up threats', ''];
  const TABLE = ['| ID | Threat |', '|----|--------|', '| S-91 | the first row |', '| S-92 | the last row |'];
  /** What is found under the made-up heading when these lines follow the table, whose last row is line 8. */
  const under = (...lines: string[]): Definitions =>
    definitionsUnder('made-up.md', [...HEAD, ...TABLE, ...lines].join('\n'), '## 9. ', THREAT);
  const astray = (line: number): string =>
    `made-up.md:${String(line)}: under a table, and neither a row that begins with | nor the empty line that ends it`;

  it('reads the rows of every table under the heading, up to the next heading of its level', () => {
    expect(
      under(
        '',
        'Words between two tables, with a | in them.',
        '',
        '### 9.2 Another kind',
        '',
        '| ID | Threat |',
        '|----|--------|',
        '| T-91 | the only row |',
        '',
        '## 10. The next section',
        '',
        '| ID | Threat |',
        '|----|--------|',
        '| E-91 | not under the heading |',
      ),
    ).toEqual({ ids: ['S-91', 'S-92', 'T-91'], families: [['S'], ['T']], problems: [] });
  });

  it('ends a table at an empty line, also one of blanks, and with the section', () => {
    expect(under('', 'Words after an empty line.').problems).toEqual([]);
    expect(under('   ', 'Words after a line of blanks.').problems).toEqual([]);
    expect(under().problems).toEqual([]);
    expect(under('## 10. The next section', 'Its words.').problems).toEqual([]);
  });

  it('takes any other line under a table for a problem: a row without its first bar would be shown and not read', () => {
    expect(under(' E-91 | a row without its first bar | none |', '', 'Words.')).toEqual({
      ids: ['S-91', 'S-92'],
      families: [['S']],
      problems: [astray(9)],
    });
    expect(under('  | S-93 | a row moved to the right |').problems).toEqual([astray(9)]);
    expect(under('Words under the last row.', 'And more of them.', '', 'Words.').problems).toEqual([
      astray(9),
      astray(10),
    ]);
    expect(under('### 9.2 A heading without an empty line above it').problems).toEqual([astray(9)]);
  });

  it('goes on with the table after such a line, so that the rows under it are read as its rows', () => {
    expect(
      under('S-93 | a row without its first bar |', '| S-94 | the row under it |', '| T-91 | and one more |'),
    ).toEqual({ ids: ['S-91', 'S-92', 'S-94', 'T-91'], families: [['S', 'T']], problems: [astray(9)] });
  });
});
