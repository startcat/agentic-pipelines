import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { registerResume } from '../../src/cli/commands/resume.ts';
import { registerRun } from '../../src/cli/commands/run.ts';
import { setResolvedStartDir, type RunHooks } from '../../src/cli/shared.ts';
import { writeCloudConfig } from '../../src/cloud/config.ts';
import { acquireLock, releaseLock } from '../../src/guards/lock.ts';

const CLI = join(import.meta.dir, '..', '..', 'src', 'cli', 'index.ts');
const OK = 'name: demo\ndescription: d\nversion: 1\nsteps:\n  - id: a\n    type: shell\n    run: "true"\n';
const FAILS = 'name: demo\ndescription: d\nversion: 1\nsteps:\n  - id: a\n    type: shell\n    run: "exit 1"\n';
const GUARDED =
  'name: demo\ndescription: d\nversion: 1\nwhen:\n  - shell: "false"\nsteps:\n  - id: a\n    type: shell\n    run: "true"\n';

let root: string;
let savedExitCode: typeof process.exitCode;
const servers: ReturnType<typeof Bun.serve>[] = [];
const temps: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-run-cloud-'));
  writeFileSync(join(root, 'pipelines.yaml'), 'channels: {}\n');
  savedExitCode = process.exitCode;
});
afterEach(() => {
  // `undefined` does not clear it in Bun: the in-process runs below set 1 or 3,
  // and left there they would make `bun test` exit 1 with every test passing.
  process.exitCode = savedExitCode ?? 0;
  while (servers.length) servers.pop()!.stop(true);
  rmSync(root, { recursive: true, force: true });
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function writePipeline(yaml: string): void {
  mkdirSync(join(root, 'pipelines', 'demo'), { recursive: true });
  writeFileSync(join(root, 'pipelines', 'demo', 'pipeline.yaml'), yaml);
}

/** Hooks that only write down what happened, in order. */
function recording() {
  const order: string[] = [];
  const hooks: RunHooks = {
    notify: async (_pipeline, run) => void order.push(`notify:${run.status}`),
    observer: (at) => {
      order.push(`observer:${at === root}`);
      return (run) => void order.push(`changed:${run.status}`);
    },
    reportFinal: async (at, run, pipeline) => void order.push(`final:${run.status}:${pipeline.name}:${at === root}`),
  };
  return { order, hooks };
}

async function command(register: (program: Command, hooks: RunHooks) => void, hooks: RunHooks, args: string[]) {
  const program = new Command();
  program.exitOverride();
  register(program, hooks);
  setResolvedStartDir(root);
  await program.parseAsync(args, { from: 'user' });
}

describe('run: the cloud hooks', () => {
  test('the final report goes after notify', async () => {
    writePipeline(OK);
    const { order, hooks } = recording();
    await command(registerRun, hooks, ['run', 'demo']);
    expect(order).toEqual([
      'observer:true',
      'changed:running',
      'changed:running',
      'changed:success',
      'notify:success',
      'final:success:demo:true',
    ]);
  });

  test('a failed run is reported after notify too', async () => {
    writePipeline(FAILS);
    const { order, hooks } = recording();
    await command(registerRun, hooks, ['run', 'demo']);
    expect(order.slice(-2)).toEqual(['notify:failed', 'final:failed:demo:true']);
    expect(process.exitCode).toBe(1);
  });

  test('a skip by guard and a busy lock are reported too', async () => {
    writePipeline(GUARDED);
    const guard = recording();
    await command(registerRun, guard.hooks, ['run', 'demo']);
    expect(guard.order).toEqual(['notify:skipped', 'final:skipped:demo:true']);

    writePipeline(OK);
    const handle = await acquireLock(root, 'demo');
    try {
      const busy = recording();
      await command(registerRun, busy.hooks, ['run', 'demo']);
      expect(busy.order).toEqual(['notify:skipped', 'final:skipped:demo:true']);
      expect(process.exitCode).toBe(3);
    } finally {
      await releaseLock(handle!);
    }
  });

  test('the final report goes after the lock is released: the next run never waits for it', async () => {
    writePipeline(OK);
    const { hooks } = recording();
    let free = false;
    await command(registerRun, { ...hooks, reportFinal: async () => {
      const lock = await acquireLock(root, 'demo');
      free = lock !== undefined;
      if (lock) await releaseLock(lock);
    } }, ['run', 'demo']);
    expect(free).toBe(true);
  });
});

describe('resume: the cloud hooks', () => {
  test('a resumed run and a blocked resume are reported after notify', async () => {
    writePipeline('name: demo\ndescription: d\nversion: 1\nsteps:\n  - id: a\n    type: shell\n    run: "test -f ok"\n');
    await command(registerRun, recording().hooks, ['run', 'demo']);
    const [runId] = readdirSync(join(root, '.runs', 'demo')).filter((d) => !d.startsWith('.'));
    writeFileSync(join(root, 'pipelines', 'demo', 'ok'), '');

    const resumed = recording();
    await command(registerResume, resumed.hooks, ['resume', 'demo', runId!]);
    expect(resumed.order[0]).toBe('observer:true');
    expect(resumed.order.slice(-2)).toEqual(['notify:success', 'final:success:demo:true']);

    const handle = await acquireLock(root, 'demo');
    try {
      const busy = recording();
      await command(registerResume, busy.hooks, ['resume', 'demo', runId!]);
      expect(busy.order).toEqual(['notify:skipped', 'final:skipped:demo:true']);
    } finally {
      await releaseLock(handle!);
    }
  });
});

describe('run, end to end with a linked repo', () => {
  /** The real CLI against a fake server; the repo linked in a temporary cloud.json. */
  async function linkedRun(
    answer: () => Response | Promise<Response> = () => new Response(null, { status: 204 }),
    extraEnv: Record<string, string> = {},
  ) {
    const cloud = mkdtempSync(join(tmpdir(), 'ap-run-cloud-dir-'));
    temps.push(cloud);
    const statuses: string[] = [];
    const s = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as { panorama: unknown; runs: { status: string }[] };
        statuses.push(`${body.runs[0]!.status}${body.panorama === null ? '' : ' with panorama'}`);
        return answer();
      },
    });
    servers.push(s);
    const env = { PIPELINES_CLOUD_DIR: cloud };
    writeCloudConfig(
      {
        machineId: 'machine-1',
        server: `http://127.0.0.1:${s.port}`,
        repos: { [root]: { repoId: 'repo-1', token: 'pmt_secret', linkedAt: '2026-12-17T09:00:00.000Z' } },
      },
      env,
    );
    const started = Date.now();
    const proc = Bun.spawn(['bun', CLI, '--repo', root, 'run', 'demo'], {
      cwd: root,
      env: { ...process.env, NODE_ENV: 'test', ...env, ...extraEnv },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    return { code, stdout, statuses, tookMs: Date.now() - started };
  }

  /** A folder with a `scutil` that sleeps 20 s before answering, as a hung configd would. */
  function slowScutil(): string {
    const bin = mkdtempSync(join(tmpdir(), 'ap-run-cloud-bin-'));
    temps.push(bin);
    writeFileSync(join(bin, 'scutil'), '#!/bin/sh\nsleep 20\necho Late\n');
    chmodSync(join(bin, 'scutil'), 0o755);
    return bin;
  }

  test('a failed run reaches the server before the process ends', async () => {
    writePipeline(FAILS);
    const { code, stdout, statuses } = await linkedRun();
    expect(code).toBe(1);
    expect(statuses).toContain('failed');
    expect(statuses.every((s) => !s.includes('panorama'))).toBe(true);
    expect(stdout).toContain('failed');
  });

  test('a run skipped by a guard reaches the server too', async () => {
    writePipeline(GUARDED);
    const { code, statuses } = await linkedRun();
    expect(code).toBe(0);
    expect(statuses).toEqual(['skipped']);
  });

  test('a scutil on PATH that hangs is never used: the process ends at once', async () => {
    writePipeline(OK);
    const bin = slowScutil();
    const { code, statuses, tookMs } = await linkedRun(undefined, { PATH: `${bin}:${process.env.PATH}` });
    expect(code).toBe(0);
    expect(statuses).toContain('success');
    expect(tookMs).toBeLessThan(6_000);
  }, 30_000);

  test('a hung scutil and a server that never answers: the process still ends within the 5 s cap', async () => {
    writePipeline(OK);
    const bin = slowScutil();
    const { code, stdout, tookMs } = await linkedRun(() => new Promise<Response>(() => {}), {
      PIPELINES_SCUTIL_BIN: join(bin, 'scutil'),
    });
    expect(code).toBe(0);
    expect(stdout).toContain('success');
    // Bun's start-up and the run itself, plus one 5 s deadline for the whole report.
    expect(tookMs).toBeLessThan(6_500);
  }, 30_000);

  test('a server that answers 500 changes neither the exit code nor the output', async () => {
    writePipeline(OK);
    const { code, stdout } = await linkedRun(() => new Response(null, { status: 500 }));
    expect(code).toBe(0);
    expect(stdout).toContain('success');
  });
});
