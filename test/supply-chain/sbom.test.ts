import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * The SBOM of the production dependencies (R-SUP-02) is checked against the CycloneDX schema before it is written.
 * Since its version 7 the tool brings no validator of its own: it checks with the packages it finds and, when one
 * is missing, writes the document unchecked and says so only in its verbose output. `--validate` makes it fail
 * instead, and the three packages the check needs are development dependencies of this project.
 */

interface Workflow {
  readonly jobs: Record<string, { readonly steps: readonly { readonly run?: string }[] }>;
}

describe('the SBOM of the production dependencies', () => {
  const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as Workflow;
  const commands = Object.values(workflow.jobs)
    .flatMap((job) => job.steps)
    .flatMap((step) => (step.run ?? '').replaceAll('\\\n', ' ').split('\n'))
    .map((line) => line.trim().split(/\s+/))
    .filter((words) => words.includes('cyclonedx-npm'));

  it('is written by one command of CI, from the lockfile and without the development dependencies', () => {
    expect(commands).toHaveLength(1);
    expect(commands[0]?.join(' ')).toContain('--omit dev --package-lock-only');
  });

  it('is not written unless it could be validated [R-SUP-02]', () => {
    expect(commands[0]).toContain('--validate');
    expect(commands[0]).not.toContain('--no-validate');
  });

  it('has the packages its validation needs among the development dependencies', () => {
    const { devDependencies } = JSON.parse(readFileSync('package.json', 'utf8')) as {
      devDependencies: Record<string, string>;
    };

    expect(Object.keys(devDependencies)).toEqual(
      expect.arrayContaining(['@cyclonedx/cyclonedx-npm', 'ajv', 'ajv-formats', 'ajv-formats-draft2019']),
    );
  });
});
