import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clipErrorTail, repoName, toPanorama, toRunSummary } from '../../src/cloud/summary.ts';
import { parsePipeline } from '../../src/schema/pipeline.ts';
import type { RunRecord } from '../../src/runs/types.ts';
import type { StatusJson } from '../../src/cli/status-json.ts';

const dir = join(import.meta.dir, 'fixtures');
const read = (name: string) => readFileSync(join(dir, name), 'utf8');
const json = <T>(name: string) => JSON.parse(read(name)) as T;
const pipeline = parsePipeline(read('pipeline.yaml'));
const expectedRun = (name: string) => json<{ runs: unknown[] }>(`ingest-${name}.json`).runs[0];

describe('toRunSummary', () => {
  test('a running run is marked running and pending', () => {
    const summary = toRunSummary(json<RunRecord>('run-running.json'), pipeline);
    expect(summary).toEqual(expectedRun('running') as typeof summary);
    expect(summary.steps.map((s) => s.status)).toEqual(['success', 'running', 'pending', 'pending']);
  });

  test('a failed step clips the error to 5 lines and 500 characters', () => {
    const summary = toRunSummary(json<RunRecord>('run-failed.json'), pipeline);
    expect(summary).toEqual(expectedRun('failed') as typeof summary);
    expect(summary.failedStep).toBe('review');
    expect(summary.errorTail!.split('\n')).toHaveLength(5);
    expect(clipErrorTail('a / b / c / d / e / f / g')).toBe('c\nd\ne\nf\ng');
    const long = clipErrorTail('x'.repeat(900));
    expect(long!.length).toBe(500);
    expect(long!.startsWith('…')).toBe(true);
  });

  test('the clipping counts code points: it never splits an emoji', () => {
    const short = '😀'.repeat(300);
    // 600 UTF-16 units but 300 characters: under 500, it goes whole.
    expect(clipErrorTail(short)).toBe(short);
    const long = clipErrorTail('😀'.repeat(600))!;
    expect(Array.from(long)).toHaveLength(500);
    expect(long.startsWith('…')).toBe(true);
    expect(long.slice(1)).toBe('😀'.repeat(499));
    expect(long.isWellFormed()).toBe(true);
    const mixed = clipErrorTail(`a${'😀'.repeat(520)}`)!;
    expect(mixed.isWellFormed()).toBe(true);
    expect(Array.from(mixed)).toHaveLength(500);
  });

  test('a step not reached is skipped with not_reached', () => {
    const summary = toRunSummary(json<RunRecord>('run-skipped.json'), pipeline);
    expect(summary).toEqual(expectedRun('skipped') as typeof summary);
    expect(summary.steps.every((s) => s.status === 'skipped' && s.skipReason === 'not reached')).toBe(true);
    const failed = toRunSummary(json<RunRecord>('run-failed.json'), pipeline);
    expect(failed.steps.find((s) => s.id === 'publish')).toMatchObject({ status: 'skipped', skipReason: 'not reached' });
  });

  test('the cap in USD of an agent step', () => {
    const steps = toRunSummary(json<RunRecord>('run-failed.json'), pipeline).steps;
    expect(steps.find((s) => s.id === 'review')).toMatchObject({ type: 'agent', capUsd: 2.5 });
    expect(steps.find((s) => s.id === 'fetch')).toMatchObject({ type: 'shell', capUsd: null });
  });

  test('always steps go last', () => {
    const ids = toRunSummary(json<RunRecord>('run-failed.json'), pipeline).steps.map((s) => s.id);
    expect(ids).toEqual(['fetch', 'review', 'publish', 'cleanup']);
  });

  test('blockedActions adds up the denials', () => {
    const summary = toRunSummary(json<RunRecord>('run-failed.json'), pipeline);
    expect(summary.steps.find((s) => s.id === 'review')!.blockedActions).toBe(2);
    expect(summary.blockedActions).toBe(2);
  });

  test('without a pipeline.yaml the steps are shell with no cap', () => {
    const summary = toRunSummary(json<RunRecord>('run-failed.json'), null);
    expect(summary.steps.map((s) => s.id)).toEqual(['fetch', 'review', 'cleanup']);
    expect(summary.steps.every((s) => s.type === 'shell' && s.capUsd === null)).toBe(true);
    expect(summary.failedStep).toBe('review');
  });

  test('no outputs, params or tools travel', () => {
    for (const name of ['running', 'failed', 'skipped']) {
      const text = JSON.stringify(toRunSummary(json<RunRecord>(`run-${name}.json`), pipeline));
      for (const key of ['outputs', 'params', 'toolsUsed', 'effects', 'notify', 'inputTokens', 'do-not-send', '/Users/']) {
        expect(text).not.toContain(key);
      }
    }
  });
});

describe('toPanorama', () => {
  test('the overview has no labels or paths', () => {
    const panorama = toPanorama(json<StatusJson>('status.json'));
    expect(panorama).toEqual(json<{ panorama: unknown }>('ingest-heartbeat.json').panorama as typeof panorama);
    const text = JSON.stringify(panorama);
    for (const key of ['nextLabel', 'startedLabel', '"repo"', 'scheduler', 'timeZone', 'costs', '/Users/']) {
      expect(text).not.toContain(key);
    }
  });
});

describe('toPanorama: a pipeline that cannot be read', () => {
  /** The message a broken pipeline.yaml gives, as the dashboard shows it. */
  const brokenYamlError = (): string => {
    try {
      parsePipeline('name: demo\nsteps:\n  - id: a\n    prompt: "secret thing: here" more: bad\n');
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error('expected a parse error');
  };

  const withError = (error: string): StatusJson => {
    const status = json<StatusJson>('status.json');
    return { ...status, pipelines: [{ name: 'broken', error }] } as StatusJson;
  };

  test('the YAML parser quotes the line that broke, and that line never travels', () => {
    const error = brokenYamlError();
    // The reproduction: the parser's message ends with the source line, prompt included.
    expect(error).toContain('at line 4, column 13:\n\n    prompt: "secret thing: here" more: bad');
    const [entry] = toPanorama(withError(error)).pipelines;
    expect(entry).toEqual({
      name: 'broken',
      error: 'Invalid pipeline.yaml:\n  - Malformed YAML: Nested mappings are not allowed in compact mappings at line 4, column 13:',
    });
    expect(JSON.stringify(entry)).not.toContain('secret');
  });

  test('a long message is cut at 200 characters, never in the middle of an emoji', () => {
    const [entry] = toPanorama(withError(`${'😀'.repeat(150)} ${'x'.repeat(300)}`)).pipelines as { error: string }[];
    expect(Array.from(entry!.error)).toHaveLength(200);
    expect(entry!.error.endsWith('…')).toBe(true);
    expect(entry!.error.isWellFormed()).toBe(true);
    const [short] = toPanorama(withError('the folder has no pipeline.yaml')).pipelines;
    expect(short).toEqual({ name: 'broken', error: 'the folder has no pipeline.yaml' });
  });
});

describe('repoName', () => {
  test('gives the last segment', () => {
    expect(repoName('/Users/someone/work/pipelines')).toBe('pipelines');
    expect(repoName('/Users/someone/work/pipelines/')).toBe('pipelines');
  });
});
