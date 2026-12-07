import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript';

/**
 * Rules on the code that the run's log capture rests on (R-LOG-02, I-02), read from the syntax of the files, without
 * their types: what a test file may not do to get a logger (`captureRuleBreaks`), and how `src/` has to write its
 * log calls for the catalogue to list them (`logCallsOf`, `unreadLogCallsOf`). Each says what it reports and what
 * it does not see.
 */

export interface Source {
  /** From the repository's root, with `/`. */
  readonly file: string;
  readonly text: string;
}

const SCRIPT = /\.[cm]?[jt]s$/;

/** The script files under a directory of the repository, without those `skip` names. */
export function sourcesUnder(directory: string, skip: (file: string) => boolean = () => false): Source[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .map((path) => join(directory, path).replaceAll('\\', '/'))
    .filter((file) => SCRIPT.test(file) && !skip(file))
    .sort()
    .map((file) => ({ file, text: readFileSync(file, 'utf8') }));
}

function nodesOf(source: Source): ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(source.file, source.text, ts.ScriptTarget.Latest, true));
  return nodes;
}

const lineOf = (node: ts.Node): number => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
const textOf = (node: ts.Node | undefined): string | undefined =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
/** A name as it is written: plain, as a string, or as a string in brackets. */
function nameOf(node: ts.Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isComputedPropertyName(node)) return textOf(node.expression);
  return ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : undefined;
}
/** The property `name: value` of an object literal, if it has one written so. */
const propertyOf = (object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined =>
  object.properties.filter(ts.isPropertyAssignment).find((property) => nameOf(property.name) === name)?.initializer;
/** An import or a re-export of types alone loads nothing when the code runs. */
const typesOnly = (node: ts.ImportDeclaration | ts.ExportDeclaration): boolean =>
  ts.isExportDeclaration(node) ? node.isTypeOnly : node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
const isCalled = (node: ts.Node): boolean =>
  (ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent)) && node.parent.expression === node;

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
/** `createLogger`, as a name or as a string. */
const CREATE_LOGGER = /^createLogger$/;
/** The module of the logger and the module of the capture, each as a file of the repository. */
const LOGGER_FILE = /^src\/platform\/logging\/logger\.ts$/;
const CAPTURE_FILE = /^test\/helpers\/log-capture\.ts$/;
/** Either of the two by any path to it: the whole of a string. */
const LOGGER_OR_CAPTURE = /(?:^|\/)(?:platform\/logging\/logger|log-capture)(?:\.[cm]?[jt]s)?$/;
/** A name that says logger: `log`, `logger`, `request.log`, `deps.logger`, `childLogger`. */
const LIKE_A_LOGGER = /(?:^|[^a-z])log(?:ger)?(?![a-z])|Log(?:ger)?(?![a-z])/;
/** The module of the logger library, by its name or by a path to it or into it: the whole of a string. */
const LOGGER_LIBRARY = /^(?:\S*\/)?pino(?:\/\S*)?$/;
/** The module of Fastify, by its name or by a path. */
const FASTIFY = /^(?:\S*\/)?fastify(?:\/\S*)?$/;
/** The names that the function which makes an app has where a file gives it none of its own. */
const USUAL_MAKERS = ['Fastify', 'fastify'];
/** The SMTP test server library's own option, not one of our loggers. */
const NO_LOGGER_ALLOWED_IN = 'test/helpers/smtp-stand-in.ts';

/** What a rule found: the node, and what is wrong with it. */
type Break = readonly [node: ts.Node, what: string];

/** The file that a module specifier names in a file, from the repository's root; itself if it is no relative path. */
const fileOf = (source: Source, specifier: string | undefined): string =>
  specifier?.startsWith('.') === true ? posix.join(posix.dirname(source.file), specifier) : (specifier ?? '');
/** The module that an import specifier takes its name from, as a file. */
const moduleOf = (source: Source, specifier: ts.ImportSpecifier): string =>
  fileOf(source, textOf(specifier.parent.parent.parent.moduleSpecifier));

const isNewCapture = (node: ts.Node | undefined): boolean =>
  node !== undefined &&
  ts.isNewExpression(node) &&
  nameOf(node.expression) === 'LogCapture' &&
  (node.arguments ?? []).length === 0;
const namesCapture = (type: ts.TypeNode | undefined): boolean =>
  type !== undefined && ts.isTypeReferenceNode(type) && nameOf(type.typeName) === 'LogCapture';
/** `LogCapture` under its own name, from the capture's module. */
const importsTheCapture = (source: Source, specifier: ts.ImportSpecifier): boolean =>
  specifier.name.text === 'LogCapture' &&
  specifier.propertyName === undefined &&
  CAPTURE_FILE.test(moduleOf(source, specifier));

/** The name that a node gives to a value of its file: a variable, a parameter, a function, a class, an import. */
function declaredName(node: ts.Node): string | undefined {
  if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) return nameOf(node.name);
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) return nameOf(node.name);
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return nameOf(node.name);
  if (ts.isImportClause(node) || ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) return nameOf(node.name);
  return ts.isImportEqualsDeclaration(node) ? nameOf(node.name) : undefined;
}

/**
 * The names that a file declares as a `LogCapture`, by their type or by `new LogCapture()`. A name that the file
 * also declares as something else, anywhere, is none of them: the rule does not tell one scope from another.
 */
function capturesOf(nodes: readonly ts.Node[]): ReadonlySet<string> {
  const captures = new Set<string>();
  const others = new Set<string>();
  for (const node of nodes) {
    const name = declaredName(node);
    if (name === undefined) continue;
    const typed = ts.isVariableDeclaration(node) || ts.isParameter(node) ? node : undefined;
    const capture = typed !== undefined && (namesCapture(typed.type) || isNewCapture(typed.initializer));
    (capture ? captures : others).add(name);
  }
  return new Set([...captures].filter((name) => !others.has(name)));
}

/** `createLogger({ …, level: 'info' }, capture.stream)`: the level production runs at, into a `LogCapture`. */
function writesToTheCapture(call: ts.CallExpression, captures: ReadonlySet<string>): boolean {
  const [settings, destination] = call.arguments;
  if (call.arguments.length !== 2 || settings === undefined || destination === undefined) return false;
  if (!ts.isObjectLiteralExpression(settings)) return false;
  // Every setting under its plain name, so that none is spread in or given a second time.
  const plain = settings.properties.every(
    (property) =>
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
      ts.isIdentifier(property.name),
  );
  const levels = settings.properties.filter((property) => nameOf(property.name) === 'level');
  if (!plain || levels.length !== 1 || textOf(propertyOf(settings, 'level')) !== 'info') return false;
  if (!ts.isPropertyAccessExpression(destination) || destination.name.text !== 'stream') return false;
  if (destination.questionDotToken !== undefined) return false;
  const capture = destination.expression;
  return isNewCapture(capture) || (ts.isIdentifier(capture) && captures.has(capture.text));
}

/** `createLogger` in any form but the one that writes to the capture. */
function loggerBreaks(source: Source, nodes: readonly ts.Node[]): Break[] {
  const captures = capturesOf(nodes);
  const importsCapture = nodes.filter(ts.isImportSpecifier).some((specifier) => importsTheCapture(source, specifier));
  return nodes.flatMap((node): Break[] => {
    if (CREATE_LOGGER.test(textOf(node) ?? '')) {
      return [[node, 'createLogger is named by a string: the rule cannot follow it']];
    }
    if (!ts.isIdentifier(node) || !CREATE_LOGGER.test(node.text)) return [];
    const { parent } = node;
    const callee = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
    const call = callee.parent;
    if (ts.isImportSpecifier(parent)) {
      const renamed = parent.propertyName !== undefined || !LOGGER_FILE.test(moduleOf(source, parent));
      return renamed ? [[node, 'createLogger is imported under another name or from another module']] : [];
    }
    // `typeof createLogger` names the type of a logger; it makes none.
    if (ts.isTypeQueryNode(parent)) return [];
    if (!ts.isCallExpression(call) || call.expression !== callee) {
      return [[node, 'createLogger is used other than by calling it']];
    }
    if (writesToTheCapture(call, captures) && importsCapture) return [];
    return [[node, "a logger that is not createLogger({ service, level: 'info' }, <a LogCapture>.stream)"]];
  });
}

/** The `extends` clause of a class. */
const isExtendsClause = (node: ts.Node): boolean =>
  ts.isHeritageClause(node) && [ts.SyntaxKind.ExtendsKeyword].includes(node.token);

/**
 * `LogCapture` wherever a file names it: only as what it imports from the capture's module, in `new LogCapture()`
 * and as a type. Declared anew, extended or passed on, the name would stand for another class, and a value that is
 * cast to the type for another object.
 */
function captureNameBreaks(source: Source, nodes: readonly ts.Node[]): Break[] {
  // The capture's module is where the class is declared.
  if (CAPTURE_FILE.test(source.file)) return [];
  return nodes.flatMap((node): Break[] => {
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && namesCapture(node.type)) {
      return [[node, 'a value that is passed off as a LogCapture']];
    }
    if (!ts.isIdentifier(node) || node.text !== 'LogCapture') return [];
    const { parent } = node;
    if (ts.isImportSpecifier(parent)) {
      const own = importsTheCapture(source, parent);
      return own ? [] : [[node, 'LogCapture is imported under another name or from another module']];
    }
    const made = ts.isNewExpression(parent) && parent.expression === node;
    const type = (ts.isTypeReferenceNode(parent) && parent.typeName === node) || ts.isTypeQueryNode(parent);
    if (made || type) return [];
    const extended = ts.findAncestor(node, isExtendsClause) !== undefined;
    return extended
      ? [[node, 'a class that extends LogCapture: its stream may be another one']]
      : [[node, 'LogCapture is used other than in new LogCapture() and as a type: the rule cannot follow it']];
  });
}

const MODULE_NAMED =
  'the module of the logger or of the capture is named other than in an import of names from it: ' +
  'the rule cannot follow it';

/**
 * The module of the logger or of the capture, by any path to it, as a string anywhere but in an import of names
 * from it or of its types: replaced with `vi.mock`, loaded with `import()` or `require`, imported as a whole or
 * re-exported, the names that the other rules read would stand for something else.
 */
function moduleBreaks(nodes: readonly ts.Node[]): Break[] {
  return nodes.flatMap((node): Break[] => {
    if (!LOGGER_OR_CAPTURE.test(textOf(node) ?? '')) return [];
    const { parent } = node;
    if (ts.isLiteralTypeNode(parent) || (ts.isExportDeclaration(parent) && typesOnly(parent))) return [];
    if (ts.isImportDeclaration(parent)) {
      const { name, namedBindings } = parent.importClause ?? {};
      const names = name === undefined && namedBindings !== undefined && ts.isNamedImports(namedBindings);
      if (typesOnly(parent) || names) return [];
    }
    return [[node, MODULE_NAMED]];
  });
}

/** The settings that name the level of a logger, and what is wrong with the level that writes nothing. */
const LEVEL_SETTINGS = ['level', 'logLevel'];
const SILENT = "the level 'silent': a logger that writes nothing";

/** The `=` of an assignment, as the kind of an operator. */
const ASSIGNMENT = ts.SyntaxKind.EqualsToken;

/** The receiver and the name of a member that is written `receiver.name` or `receiver['name']`. */
function memberOf(node: ts.Node): readonly [receiver: string, name: string] | undefined {
  if (ts.isPropertyAccessExpression(node)) return [node.expression.getText(), node.name.text];
  const name = ts.isElementAccessExpression(node) ? textOf(node.argumentExpression) : undefined;
  return ts.isElementAccessExpression(node) && name !== undefined ? [node.expression.getText(), name] : undefined;
}

/**
 * A logger that a file changes after it was made, in the ways that are written as such: its level set, a log method
 * replaced, a log method spied on. The receiver has to say logger by its name; a level is also seen by its word,
 * and the level `silent` under either of its settings. And a child logger that gets options, whatever it is made
 * from: a child's level can be another one than its logger's.
 */
function changeBreaks(nodes: readonly ts.Node[]): Break[] {
  return nodes.flatMap((node): Break[] => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ASSIGNMENT) {
      const [receiver, name] = memberOf(node.left) ?? ['', ''];
      const ofLogger = LIKE_A_LOGGER.test(receiver);
      if (LEVEL_SETTINGS.includes(name) && textOf(node.right) === 'silent') return [[node, SILENT]];
      if (name === 'level' && (ofLogger || LEVELS.includes(textOf(node.right) ?? ''))) {
        return [[node, 'the level of a logger is set after it was made']];
      }
      return ofLogger && LEVELS.includes(name) ? [[node, 'a log method is replaced after its logger was made']] : [];
    }
    if (!ts.isCallExpression(node)) return [];
    if (/(?:^|\.)spyOn$/.test(node.expression.getText())) {
      const [target, method] = node.arguments;
      const ofLogger = target !== undefined && LIKE_A_LOGGER.test(target.getText());
      return ofLogger && LEVELS.includes(textOf(method) ?? '')
        ? [[node, 'a spy on a log method: it can keep the line from the capture']]
        : [];
    }
    const [, name] = memberOf(node.expression) ?? ['', ''];
    return name === 'child' && node.arguments.length > 1
      ? [[node, 'a child logger with options of its own: its level may be another one']]
      : [];
  });
}

type Member = ts.ObjectLiteralElementLike | ts.ClassElement;
const PLAIN_VALUES: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword,
  ts.SyntaxKind.NullKeyword,
  ts.SyntaxKind.PrefixUnaryExpression,
  ts.SyntaxKind.TemplateExpression,
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.ObjectLiteralExpression,
]);

/** A member with a plain value is a count or a text by level, not a method. */
function mayBeAMethod(member: Member): boolean {
  const value = ts.isPropertyAssignment(member) || ts.isPropertyDeclaration(member) ? member.initializer : undefined;
  return value === undefined || !(ts.isLiteralExpression(value) || PLAIN_VALUES.has(value.kind));
}

/** The logger library itself, however the file names it, and a logger that is written out by hand. */
function ownLoggerBreaks(nodes: readonly ts.Node[]): Break[] {
  return nodes.flatMap((node): Break[] => {
    if (LOGGER_LIBRARY.test(textOf(node) ?? '')) {
      const { parent } = node;
      const types =
        ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && typesOnly(parent)) ||
        ts.isLiteralTypeNode(parent);
      return types ? [] : [[node, 'the module pino is named: a logger of its own making']];
    }
    if (ts.isCallExpression(node) && LOGGER_LIBRARY.test(nameOf(node.expression) ?? '')) {
      return [[node, 'pino(): a logger that does not write to the capture']];
    }
    if (ts.isObjectLiteralExpression(node) || ts.isClassLike(node)) {
      const members: readonly Member[] = ts.isClassLike(node) ? node.members : node.properties;
      const methods = members.filter((member) => LEVELS.includes(nameOf(member.name) ?? '') && mayBeAMethod(member));
      return methods.length >= 2 ? [[node, 'members named like log levels: a logger that is made by hand']] : [];
    }
    return [];
  });
}

const FASTIFY_LOADED = 'Fastify is loaded other than by a static import of its name: the rule cannot follow it';

/** How a file loads Fastify: the names under which it imports the function that makes an app, and other ways. */
function fastifyLoads(nodes: readonly ts.Node[]): { makers: ReadonlySet<string>; breaks: Break[] } {
  const makers = new Set<string>();
  const breaks: Break[] = [];
  for (const node of nodes) {
    const module = textOf(node) ?? '';
    if (!FASTIFY.test(module)) continue;
    const { parent } = node;
    const imported = ts.isImportDeclaration(parent) && !typesOnly(parent);
    if (imported && module === 'fastify') {
      const { name, namedBindings } = parent.importClause ?? {};
      if (name !== undefined) makers.add(name.text);
      if (namedBindings !== undefined && ts.isNamespaceImport(namedBindings)) breaks.push([parent, FASTIFY_LOADED]);
      const named = namedBindings !== undefined && ts.isNamedImports(namedBindings) ? namedBindings.elements : [];
      for (const element of named) {
        const original = (element.propertyName ?? element.name).text;
        if (!element.isTypeOnly && ['fastify', 'default'].includes(original)) makers.add(element.name.text);
      }
    }
    const byPath = imported && module !== 'fastify';
    const reExported = ts.isExportDeclaration(parent) && !typesOnly(parent);
    const required =
      ts.isExternalModuleReference(parent) || (ts.isCallExpression(parent) && parent.expression !== node);
    if (byPath || reExported || required) breaks.push([node, FASTIFY_LOADED]);
  }
  return { makers, breaks };
}

const OWN_LOGGER = "a logger option of Fastify's own: a logger that createLogger did not make, or none";
const UNREAD_OPTIONS = 'the options of a Fastify app are not written out: the rule cannot read them';
const UNKNOWN_INSTANCE =
  'the loggerInstance of a Fastify app is not seen to come from createLogger: ' +
  'write the call of createLogger there, or a name that the file declares with const by that call';

/** A call of `createLogger` by its name; `loggerBreaks` judges its form. */
const makesLogger = (node: ts.Node | undefined): boolean =>
  node !== undefined &&
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  CREATE_LOGGER.test(node.expression.text);

/** Declared with `const`: no assignment gives the name another value after that. */
function isConst(node: ts.VariableDeclaration): boolean {
  if (!ts.isVariableDeclarationList(node.parent)) return false;
  const { flags } = node.parent;
  return (flags & ts.NodeFlags.Const) !== 0 && (flags & ts.NodeFlags.Using) === 0;
}

/**
 * The names that a file declares with `const` by a call of `createLogger`. As in `capturesOf`, a name that the file
 * also declares in another way, anywhere, is none of them.
 */
function loggersOf(nodes: readonly ts.Node[]): ReadonlySet<string> {
  const loggers = new Set<string>();
  const others = new Set<string>();
  for (const node of nodes) {
    const name = declaredName(node);
    if (name === undefined) continue;
    const made = ts.isVariableDeclaration(node) && isConst(node) && makesLogger(node.initializer);
    (made ? loggers : others).add(name);
  }
  return new Set([...loggers].filter((name) => !others.has(name)));
}

/** What an option is given as: its value, the name that a shorthand stands for, or the member itself. */
function givenAs(option: ts.ObjectLiteralElementLike): ts.Node {
  if (ts.isPropertyAssignment(option)) return option.initializer;
  return ts.isShorthandPropertyAssignment(option) ? option.name : option;
}

/** Whether every `loggerInstance` among the options of a Fastify app is seen to come from `createLogger`. */
function instanceIsMadeHere(made: ts.Node, loggers: ReadonlySet<string>): boolean {
  const [options] = (made as ts.CallExpression | ts.NewExpression).arguments ?? [];
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return true;
  return options.properties
    .filter((option) => nameOf(option.name) === 'loggerInstance')
    .map(givenAs)
    .every((given) => makesLogger(given) || (ts.isIdentifier(given) && loggers.has(given.text)));
}

/** The names of the options that a Fastify app is made with; undefined for a name that is not written out. */
function optionsOf(made: ts.Node): (string | undefined)[] {
  const [options] = (made as ts.CallExpression | ts.NewExpression).arguments ?? [];
  if (options === undefined) return [];
  return ts.isObjectLiteralExpression(options)
    ? options.properties.map((property) => nameOf(property.name))
    : [undefined];
}

/** What is wrong with the options that a Fastify app is made with; undefined when nothing is. */
function unfitOptions(made: ts.Node, loggers: ReadonlySet<string>): string | undefined {
  const names = optionsOf(made);
  if (names.includes('logger')) return OWN_LOGGER;
  if (names.includes(undefined)) return UNREAD_OPTIONS;
  return instanceIsMadeHere(made, loggers) ? undefined : UNKNOWN_INSTANCE;
}

/**
 * A Fastify app that a test file makes itself: by a call of what it imports from `fastify` for that, or of
 * `Fastify` or `fastify` wherever the name comes from. With a `logger` option Fastify would make a logger of its
 * own, which is not the one of `src/` and does not write to the capture. `false` is no exception: it says nothing
 * that leaving the option out does not say, so an app without a logger is written in one way only. A
 * `loggerInstance` has to be seen to come from `createLogger`: a call of it written there, or a name that the file
 * declares with `const` by such a call. Where else a logger is handed on — to `buildApp`, to a helper — is not read.
 */
function fastifyBreaks(nodes: readonly ts.Node[]): Break[] {
  const { makers, breaks } = fastifyLoads(nodes);
  const loggers = loggersOf(nodes);
  const used = nodes.flatMap((node): Break[] => {
    if (!ts.isIdentifier(node)) return [];
    const imported = makers.has(node.text);
    if (!imported && !USUAL_MAKERS.includes(node.text)) return [];
    const { parent } = node;
    if (isCalled(node)) {
      const what = unfitOptions(parent, loggers);
      return what === undefined ? [] : [[parent, what]];
    }
    // Under its usual name without an import, only a call is read: the name may be another thing's.
    if (!imported) return [];
    const passedOn = ts.isShorthandPropertyAssignment(parent) || ts.isExportSpecifier(parent);
    // The import itself, the name of a member or of a declaration, and `typeof`: none of them makes an app.
    const named = 'name' in parent && parent.name === node;
    const mentioned = ts.isImportClause(parent) || ts.isImportSpecifier(parent) || ts.isTypeQueryNode(parent);
    return !passedOn && (named || mentioned) ? [] : [[node, 'Fastify is used other than by calling it']];
  });
  return [...breaks, ...used];
}

/**
 * Where a file makes a Fastify app without a logger of any kind: nothing that runs on such an app can log, so code of
 * `src/` on it would log to nowhere. The syntax does not show what a test puts on an app; a test therefore lists the
 * files that have such an app, and a new one has to be added there, where a reviewer sees it.
 */
export function appsWithoutLogger(source: Source): string[] {
  const nodes = nodesOf(source);
  const { makers } = fastifyLoads(nodes);
  return nodes.flatMap((node) => {
    if (!ts.isIdentifier(node) || !isCalled(node)) return [];
    if (!makers.has(node.text) && !USUAL_MAKERS.includes(node.text)) return [];
    const names = optionsOf(node.parent);
    // Options that are not written out, and a `logger` option, are breaks of the rules above.
    const logger = names.some((name) => name === undefined || name === 'logger' || name === 'loggerInstance');
    return logger ? [] : [`${source.file}:${String(lineOf(node))}`];
  });
}

/** Settings that switch a logger off, and a request that the registry cannot read. */
function settingBreaks(source: Source, nodes: readonly ts.Node[], ofFastify: ReadonlySet<ts.Node>): Break[] {
  return nodes.flatMap((node): Break[] => {
    if (ts.isPropertyAssignment(node) && LEVEL_SETTINGS.includes(nameOf(node.name) ?? '')) {
      return textOf(node.initializer) === 'silent' ? [[node, SILENT]] : [];
    }
    if (ts.isPropertyAssignment(node) && nameOf(node.name) === 'logger') {
      const { kind } = node.initializer;
      const off = kind === ts.SyntaxKind.FalseKeyword;
      const allowed = off && source.file === NO_LOGGER_ALLOWED_IN;
      // An option of a Fastify app is reported as that.
      const reported = ofFastify.has(node.parent.parent);
      return (off || kind === ts.SyntaxKind.TrueKeyword) && !allowed && !reported
        ? [[node, 'logger: true or false: no logger, or one that does not write to the capture']]
        : [];
    }
    if (ts.isCallExpression(node) && node.arguments.length === 0 && ts.isPropertyAccessExpression(node.expression)) {
      return node.expression.name.text === 'inject'
        ? [[node, 'inject() without a request: the registry cannot read']]
        : [];
    }
    return [];
  });
}

/**
 * Where a test file gets round the capture of the run. The rule reads the names in the syntax of one file, without
 * its types, and reports this and nothing else, each by the way the file writes it:
 *
 * - `createLogger` in any form but `createLogger({ …, level: 'info' }, <a LogCapture>.stream)`: imported under
 *   another name or from another module, named by a string, or used other than by calling it. `<a LogCapture>` is
 *   `new LogCapture()` or a name that the file declares as one, and as nothing else anywhere;
 * - `LogCapture` other than as the file imports it from the capture's module, in `new LogCapture()` and as a type:
 *   declared anew, extended, passed on; and a value that is cast to it;
 * - the module of the logger or of the capture, by any path to it, as a string anywhere but in an import of names
 *   from it or of its types: in `vi.mock`, `import()` or `require`, in an import of the whole module or of no name,
 *   in a re-export;
 * - the module `pino`, by its name or by a path to it, as a string anywhere in the file: in an import or a re-export
 *   that is not `import type` or `export type`, in `require`, `createRequire(…)(…)` or `import()`, in a variable;
 *   and a call of `pino()`;
 * - an object or a class with two or more members that are named like log levels and are not plain values: a logger
 *   that is written out by hand;
 * - a Fastify app that the file makes — by a call of what it imports from `fastify` for that, or of `Fastify` or
 *   `fastify` wherever the name comes from — with a `logger` option, with a `loggerInstance` that is neither a call
 *   of `createLogger` written there nor a name that the file declares with `const` by such a call and in no other
 *   way, or with options that are not written out; and Fastify loaded other than by a static import of its name, or
 *   passed on instead of called;
 * - `level` or `logLevel` set to `'silent'`, in an object or by an assignment, and `logger` set to `true` or
 *   `false` in an object (the SMTP stand-in's own option is the one exception);
 * - a logger that is changed after it was made, where its name says logger: its level set (`logger.level = …`;
 *   under any name when the value is the word of a level), a log method replaced (`logger.info = …`) or spied on
 *   (`spyOn(logger, 'info')`); and a child logger that is made with options (`.child(fields, options)`);
 * - `inject()` without a request, which is then built step by step and which the registry cannot read.
 *
 * Not seen, among what is left: a name that is put together when the code runs (of a module, a member, an option);
 * a logger that comes from a module outside `test/` other than the two above; a logger that is made by hand in
 * another way than written out; a logger or a `LogCapture` that is changed after it was made in another way than
 * those above (`Object.assign`, the stream of a capture); a value of another kind behind a name that is declared
 * as a `LogCapture` (the compiler and the lint rules against `any` keep that out, not this rule); and what a test
 * puts on a Fastify app that it made without any logger (`appsWithoutLogger` finds those apps, for a test to list
 * their files).
 */
export function captureRuleBreaks(source: Source): string[] {
  const nodes = nodesOf(source);
  const ofFastify = fastifyBreaks(nodes);
  const settings = settingBreaks(source, nodes, new Set(ofFastify.map(([node]) => node)));
  const ofNames = [...loggerBreaks(source, nodes), ...captureNameBreaks(source, nodes), ...moduleBreaks(nodes)];
  return [...ofNames, ...ownLoggerBreaks(nodes), ...ofFastify, ...settings, ...changeBreaks(nodes)]
    .map(([node, what]) => ({ from: node.getStart(), found: `${source.file}:${String(lineOf(node))}: ${what}` }))
    .sort((one, other) => one.from - other.from)
    .map(({ found }) => found);
}

/** The path that an import, a re-export or an `import()` loads when the code runs; undefined for types alone. */
function loadedPath(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return typesOnly(node) ? undefined : textOf(node.moduleSpecifier);
  }
  const dynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
  return dynamic ? textOf(node.arguments[0]) : undefined;
}

/**
 * The files of the repository that a file loads when it runs, itself included: what it imports, re-exports and
 * loads with `import()` by a relative path, and what those load in turn. Types alone load nothing.
 */
export function loadedBy(file: string): ReadonlySet<string> {
  const loaded = new Set<string>();
  const pending = [file];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (loaded.has(current)) continue;
    loaded.add(current);
    for (const node of nodesOf({ file: current, text: readFileSync(current, 'utf8') })) {
      const path = loadedPath(node);
      if (path?.startsWith('.') === true && SCRIPT.test(path)) pending.push(posix.join(posix.dirname(current), path));
    }
  }
  return loaded;
}

/** What a line has without any log call naming it: pino's three, the service, and the ID of the request. */
export const WRITTEN_BY_THE_LOGGER: readonly string[] = ['level', 'time', 'msg', 'service', 'request_id'];

export interface LogCall {
  readonly where: string;
  readonly level: string;
  /** The message; undefined when it is not a fixed text. */
  readonly message: string | undefined;
}

/** The message of a log call, if it is a fixed text with nothing put into it: `(message)` or `(fields, message)`. */
function messageOf(call: ts.CallExpression): string | undefined {
  const [first, second, ...more] = call.arguments;
  if (more.length > 0) return undefined;
  if (second === undefined) return textOf(first);
  return textOf(first) === undefined ? textOf(second) : undefined;
}

/**
 * The log calls of a source file: every call of a method that is named like a log level, whatever it is called on —
 * `log.info(…)`, `request.log.warn(…)`, `deps.logger.error(…)`.
 */
export function logCallsOf(source: Source): LogCall[] {
  return nodesOf(source).flatMap((node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return [];
    const { name } = node.expression;
    if (!LEVELS.includes(name.text)) return [];
    const where = `${source.file}:${String(lineOf(node))}`;
    return [{ where, level: name.text, message: messageOf(node) }];
  });
}

/**
 * Where a source file logs in a form that `logCallsOf` cannot read, so that the catalogue would not learn of a
 * message or of a field:
 *
 * - a member of a logger that is named in brackets, whatever stands in them: called, it is a level that is computed
 *   (`logger[level](…)`); not called, a log method that is taken from its logger (`const write = logger['info']`),
 * - a child logger (`.child(…)`): its fields are on every line that it writes,
 * - a log method that is taken from its logger by its name instead of called on it (`logger.info.bind(logger)`,
 *   `const { info } = logger`),
 * - a field that a call names like one that the logger writes itself: the line would have it twice, and the check of
 *   the run reads the last of two.
 *
 * Not seen, because it takes the types to tell: a function that stands in for the logger, or a logger behind a name
 * that does not say so, when the level is computed or the method is taken from it; and the fields of a call that
 * does not write them out (`{ ...result }`). Not read either: a log method that is taken from its logger under a
 * computed name in a binding (`const { [name]: write } = logger`), by an assignment (`({ info: write } = logger)`)
 * or by a call (`Reflect.get(logger, 'info')`). The check of the run sees the fields of every line that a test makes
 * the code write.
 */
export function unreadLogCallsOf(source: Source): string[] {
  return nodesOf(source).flatMap((node) => {
    const unread = (what: string): string => `${source.file}:${String(lineOf(node))}: ${what}`;
    const taken = 'a log method that is taken from its logger: write the call directly, as logger.info(…)';
    if (ts.isPropertyAccessExpression(node) && LEVELS.includes(node.name.text) && !isCalled(node)) {
      return LIKE_A_LOGGER.test(node.expression.getText()) ? [unread(taken)] : [];
    }
    if (ts.isElementAccessExpression(node) && LIKE_A_LOGGER.test(node.expression.getText())) {
      const computed = 'a log call with a computed level: write the call directly, as logger.info(…)';
      return [unread(isCalled(node) ? computed : taken)];
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer !== undefined) {
      const methods = node.name.elements.map((element) => nameOf(element.propertyName ?? element.name) ?? '');
      const fromLogger = LIKE_A_LOGGER.test(node.initializer.getText());
      return fromLogger && methods.some((method) => LEVELS.includes(method)) ? [unread(taken)] : [];
    }
    if (!ts.isCallExpression(node)) return [];
    const { expression: callee } = node;
    if (!ts.isPropertyAccessExpression(callee)) return [];
    if (callee.name.text === 'child') {
      return [unread('a child logger: write the call on the logger itself, with its fields in the call')];
    }
    const [fields] = node.arguments;
    if (!LEVELS.includes(callee.name.text) || fields === undefined || !ts.isObjectLiteralExpression(fields)) return [];
    return fields.properties
      .flatMap((property) => nameOf(property.name) ?? [])
      .filter((name) => WRITTEN_BY_THE_LOGGER.includes(name))
      .map((name) => unread(`the field ${name}: the logger writes it itself, and the line would have it twice`));
  });
}
