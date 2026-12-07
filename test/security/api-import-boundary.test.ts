import { cruise, type ICruiseResult, type IForbiddenRuleType } from 'dependency-cruiser';
import extractDepcruiseOptions from 'dependency-cruiser/config-utl/extract-depcruise-options';
import extractTSConfig from 'dependency-cruiser/config-utl/extract-ts-config';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * The API stays away from the code of the worker and of the one-off commands — maintenance, migration, database
 * bootstrap — which works across users, as other database roles or with the mail relay (threat E-09). A
 * dependency-cruiser rule forbids the API's entry point to reach a list of files, by any chain of imports. The rule
 * is only as good as its list, so this test works the list out again from the import graph, which dependency-cruiser
 * reads here with the project's configuration as it does in the gate, and fails when the rule's list is anything
 * else: a new file of the worker or of a command has to be added to it, and a file comes off it only in the
 * configuration, where a reviewer sees it.
 */

const CONFIGURATION = './.dependency-cruiser.mjs';
const RULE = 'api-not-to-worker-or-command-code';
const API_ENTRY_POINT = 'src/server.ts';

/** A process starts from a file directly in src/ (architecture §6) that no other source file imports. */
const DIRECTLY_IN_SRC = /^src\/[^/]+\.ts$/u;

const isSourceFile = (file: string): boolean => file.startsWith('src/') && !file.endsWith('.test.ts');

/** The files `entryPoint` reaches by any chain of imports, itself included; type-only imports count, as for the rule. */
function reachedFrom(entryPoint: string, imports: ReadonlyMap<string, readonly string[]>): ReadonlySet<string> {
  const reached = new Set<string>();
  const pending = [entryPoint];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (!reached.has(file)) {
      reached.add(file);
      pending.push(...(imports.get(file) ?? []));
    }
  }
  return reached;
}

/** The rule's list as the configuration holds it: one pattern for each file. */
function patternsOf(rule: IForbiddenRuleType | undefined): readonly string[] {
  const path = rule !== undefined && 'to' in rule ? rule.to.path : undefined;
  return Array.isArray(path) ? path : [];
}

interface Boundary {
  readonly rule: IForbiddenRuleType | undefined;
  /** Each pattern of the rule with the files, of all that dependency-cruiser found, that it matches. */
  readonly list: readonly { readonly pattern: string; readonly files: readonly string[] }[];
  readonly entryPoints: readonly string[];
  /** The source files the API's entry point reaches. */
  readonly api: ReadonlySet<string>;
  /** The source files another entry point reaches and the API's does not: what the rule has to list. */
  readonly notForTheApi: readonly string[];
  /** What dependency-cruiser made of the rule in its own check. */
  readonly verdict: { readonly applied: boolean; readonly violations: readonly string[] };
}

async function readBoundary(): Promise<Boundary> {
  const options = await extractDepcruiseOptions(CONFIGURATION);
  const rule = options.ruleSet?.forbidden?.find(({ name }) => name === RULE);
  const tsConfigFile = options.tsConfig?.fileName;
  const { output } = await cruise(
    ['src'],
    options,
    {},
    tsConfigFile === undefined ? {} : { tsConfig: extractTSConfig(tsConfigFile) },
  );
  if (typeof output === 'string') throw new TypeError('dependency-cruiser returned a report instead of its result');
  const { modules, summary }: ICruiseResult = output;

  const files = modules.map(({ source }) => source);
  const imports = new Map(
    modules.map(({ source, dependencies }) => [source, dependencies.map(({ resolved }) => resolved)]),
  );
  const sourceFilesReachedFrom = (entryPoint: string): string[] =>
    [...reachedFrom(entryPoint, imports)].filter(isSourceFile);
  const entryPoints = modules
    .filter(({ source, dependents }) => DIRECTLY_IN_SRC.test(source) && !dependents.some(isSourceFile))
    .map(({ source }) => source)
    .filter(isSourceFile);
  const api = new Set(sourceFilesReachedFrom(API_ENTRY_POINT));
  const others = entryPoints.filter((entryPoint) => entryPoint !== API_ENTRY_POINT).flatMap(sourceFilesReachedFrom);

  return {
    rule,
    // No flags: each pattern is compiled as dependency-cruiser compiles it.
    list: patternsOf(rule).map((pattern) => ({
      pattern,
      files: files.filter((file) => new RegExp(pattern).test(file)),
    })),
    entryPoints,
    api,
    notForTheApi: [...new Set(others)].filter((file) => !api.has(file)).sort(),
    verdict: {
      applied: (summary.ruleSetUsed?.forbidden ?? []).some(({ name }) => name === RULE),
      violations: summary.violations.filter((violation) => violation.rule.name === RULE).map(({ to }) => to),
    },
  };
}

describe('the code of the worker and of the one-off commands [E-09]', () => {
  let boundary: Boundary;
  const listed = (): string[] => boundary.list.flatMap(({ files }) => files);

  beforeAll(async () => {
    boundary = await readBoundary();
  });

  it('is forbidden to the API’s entry point by a rule that follows every chain of imports and fails the check [E-09]', () => {
    expect(boundary.rule).toEqual({
      name: RULE,
      comment: expect.any(String) as unknown,
      severity: 'error',
      from: { path: '^src/server\\.ts$' },
      to: { path: expect.any(Array) as unknown, reachable: true },
    });
  });

  it('is found from the entry points of the processes: the API’s and those of the others', () => {
    expect(boundary.entryPoints).toContain(API_ENTRY_POINT);
    expect(boundary.entryPoints.length).toBeGreaterThan(1);
  });

  it('is listed in the rule completely: every source file that another entry point reaches and the API’s does not [E-09]', () => {
    expect(boundary.notForTheApi.filter((file) => !listed().includes(file))).toEqual([]);
  });

  it('is listed exactly: each pattern names one file that exists, that another entry point reaches and the API’s does not [E-09]', () => {
    expect({
      noSingleFile: boundary.list.filter(({ files }) => files.length !== 1).map(({ pattern }) => pattern),
      listedTwice: listed().filter((file, index, all) => all.indexOf(file) !== index),
      reachedByTheApi: listed().filter((file) => boundary.api.has(file)),
      reachedByNoOtherEntryPoint: listed().filter(
        (file) => !boundary.api.has(file) && !boundary.notForTheApi.includes(file),
      ),
    }).toEqual({ noSingleFile: [], listedTwice: [], reachedByTheApi: [], reachedByNoOtherEntryPoint: [] });
  });

  it('is not reached by the API’s entry point, as dependency-cruiser itself judges by the rule [E-09]', () => {
    expect(boundary.verdict).toEqual({ applied: true, violations: [] });
  });
});
