import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildProgram } from '../../src/cli/program.ts';
import type { CloudRequest, CloudResult } from '../../src/cloud/client.ts';
import { readCloudConfig, writeCloudConfig, type CloudRepo } from '../../src/cloud/config.ts';
import { fingerprint, ledgerKey, readLedger, writeLedger } from '../../src/cloud/ledger.ts';
import { cloudObserver, reportRunFinal, RUN_TIMEOUT_MS, type SpawnFn } from '../../src/cloud/report.ts';
import { toRunSummary } from '../../src/cloud/summary.ts';
import type { Machine } from '../../src/cloud/wire.ts';
import type { RunRecord, StepRecord } from '../../src/runs/store.ts';
import { parsePipeline } from '../../src/schema/pipeline.ts';

type Srv = ReturnType<typeof Bun.serve>;
type Body = {
  schema: number;
  machine: { id: string };
  backfill: boolean;
  panorama: unknown;
  runs: { id: string; pipeline: string; status: string; steps: { id: string; status: string }[] }[];
};

const CLI = join(import.meta.dir, '..', '..', 'src', 'cli', 'index.ts');
const YAML =
  'name: demo\ndescription: d\nversion: 1\nsteps:\n' +
  '  - id: a\n    type: shell\n    run: "true"\n  - id: b\n    type: shell\n    run: "true"\n';
const PIPELINE = parsePipeline(YAML);
const RUN_ID = '2026-12-17T10-00-00-000Z';
const MACHINE: Machine = {
  id: 'machine-1',
  name: 'test',
  os: 'macos',
  scheduler: 'launchd',
  timeZone: 'Europe/Madrid',
  engineVersion: '0.0.0',
};
const machine = async () => MACHINE;

let root: string;
let cloud: string;
let env: Record<string, string | undefined>;
const servers: Srv[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-report-'));
  cloud = mkdtempSync(join(tmpdir(), 'ap-report-cloud-'));
  env = { PIPELINES_CLOUD_DIR: cloud };
  writeFileSync(join(root, 'pipelines.yaml'), 'channels: {}\n');
  mkdirSync(join(root, 'pipelines', 'demo'), { recursive: true });
  writeFileSync(join(root, 'pipelines', 'demo', 'pipeline.yaml'), YAML);
});
afterEach(() => {
  while (servers.length) servers.pop()!.stop(true);
  rmSync(root, { recursive: true, force: true });
  rmSync(cloud, { recursive: true, force: true });
});

function link(server = 'http://127.0.0.1:9', extra: Partial<CloudRepo> = {}, at = root): void {
  writeCloudConfig(
    {
      machineId: 'machine-1',
      server,
      repos: { [at]: { repoId: 'repo-1', token: 'pmt_secret', linkedAt: '2026-12-17T09:00:00.000Z', ...extra } },
    },
    env,
  );
}

const step = (id: string, status: StepRecord['status']): StepRecord => ({
  id,
  status,
  startedAt: '2026-12-17T10:00:00.000Z',
  durationMs: 10,
  outputs: {},
  effects: [],
  attempts: 1,
});

function record(status: RunRecord['status'] = 'running', steps: Record<string, StepRecord> = {}, id = RUN_ID): RunRecord {
  return {
    id,
    pipeline: 'demo',
    pipelineVersion: 1,
    status,
    startedAt: '2026-12-17T10:00:00.000Z',
    params: {},
    steps,
    ...(status === 'running' ? {} : { finishedAt: '2026-12-17T10:01:00.000Z' }),
  };
}

function writeRunJson(run: RunRecord): void {
  const dir = join(root, '.runs', run.pipeline, run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'run.json'), JSON.stringify(run));
}

/** A fake server that records every body and answers with `answer`. */
function fake(answer: () => Response = () => new Response(null, { status: 204 })) {
  const bodies: Body[] = [];
  const auth: (string | null)[] = [];
  const s = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      bodies.push((await req.json()) as Body);
      auth.push(req.headers.get('authorization'));
      return answer();
    },
  });
  servers.push(s);
  return { bodies, auth, url: `http://127.0.0.1:${s.port}` };
}

/** A port where nothing listens: a server that was up and is gone. */
function deadServer(): string {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null) });
  const url = `http://127.0.0.1:${s.port}`;
  s.stop(true);
  return url;
}

type Child = { cmd: string[]; opts: Parameters<SpawnFn>[1]; unrefs: number; end: () => void; fail: () => void };

/** A spawn that starts nothing: each child ends only when the test says so. */
function fakeSpawn() {
  const children: Child[] = [];
  const spawn: SpawnFn = (cmd, opts) => {
    let end!: () => void;
    let fail!: () => void;
    const exited = new Promise<number>((resolve, reject) => {
      end = () => resolve(0);
      fail = () => reject(new Error('child lost'));
    });
    const child: Child = { cmd, opts, unrefs: 0, end, fail };
    children.push(child);
    return { unref: () => void (child.unrefs += 1), exited };
  };
  return { spawn, children };
}

/** A request fake that records what it was asked and answers `answer`. */
function fakeRequest(answer: () => Promise<CloudResult> = async () => ({ kind: 'ok', status: 204, body: null })) {
  const calls: CloudRequest[] = [];
  const request = (req: CloudRequest) => {
    calls.push(req);
    return answer();
  };
  return { request, calls };
}

const tick = () => Bun.sleep(1);

describe('cloudObserver', () => {
  test('with no cloud.json there is no observer', () => {
    const { spawn, children } = fakeSpawn();
    expect(cloudObserver(root, { env, spawn })).toBeUndefined();
    expect(children).toHaveLength(0);
  });

  test('with a broken cloud.json there is no observer', () => {
    writeFileSync(join(cloud, 'cloud.json'), '{ not json');
    const { spawn, children } = fakeSpawn();
    expect(cloudObserver(root, { env, spawn })).toBeUndefined();
    expect(children).toHaveLength(0);
  });

  test('a revoked repo has no observer', () => {
    link(undefined, { revoked: true });
    expect(cloudObserver(root, { env, spawn: fakeSpawn().spawn })).toBeUndefined();
  });

  test('a repo that is not linked has no observer', () => {
    link(undefined, {}, '/some/other/repo');
    expect(cloudObserver(root, { env, spawn: fakeSpawn().spawn })).toBeUndefined();
  });

  test('it launches detached without waiting', () => {
    link();
    const { spawn, children } = fakeSpawn();
    const observe = cloudObserver(root, { env, spawn })!;
    expect(observe).toBeFunction();
    // Returns at once, before the child ends (here it never does): nothing to await.
    expect(observe(record())).toBeUndefined();
    expect(children).toHaveLength(1);
    const [child] = children;
    expect(child!.cmd).toEqual([process.execPath, '--no-env-file', 'run', CLI, '--repo', root, 'cloud', 'push-run', 'demo', RUN_ID]);
    expect(child!.opts.stdio).toEqual(['ignore', 'ignore', 'ignore']);
    expect(child!.opts.detached).toBe(true);
    expect(child!.opts.env.PIPELINES_CLOUD_DIR).toBe(cloud);
    expect(child!.unrefs).toBe(1);
  });

  test('at most one child alive per run, and one more if something changed meanwhile', async () => {
    link();
    const { spawn, children } = fakeSpawn();
    const observe = cloudObserver(root, { env, spawn })!;
    observe(record());
    observe(record('running', { a: step('a', 'success') }));
    observe(record('running', { a: step('a', 'success'), b: step('b', 'success') }));
    expect(children).toHaveLength(1);
    children[0]!.end();
    await tick();
    // The changes seen while the first was alive go in one more child, not two.
    expect(children).toHaveLength(2);
    children[1]!.end();
    await tick();
    expect(children).toHaveLength(2);
    // Nothing pending: the next change launches straight away.
    observe(record());
    expect(children).toHaveLength(3);
  });

  test('another run has its own child', () => {
    link();
    const { spawn, children } = fakeSpawn();
    const observe = cloudObserver(root, { env, spawn })!;
    observe(record());
    observe(record('running', {}, '2026-12-17T11-00-00-000Z'));
    expect(children.map((c) => c.cmd.at(-1))).toEqual([RUN_ID, '2026-12-17T11-00-00-000Z']);
  });

  test('a closed run launches nothing: the final state goes in-process', () => {
    link();
    const { spawn, children } = fakeSpawn();
    const observe = cloudObserver(root, { env, spawn })!;
    for (const status of ['success', 'failed', 'skipped'] as const) observe(record(status));
    expect(children).toHaveLength(0);
  });

  test('a run that closes while its child is alive gets no more children: the final report covers it', async () => {
    link();
    const { spawn, children } = fakeSpawn();
    const observe = cloudObserver(root, { env, spawn })!;
    observe(record());
    observe(record('running', { a: step('a', 'success') }));
    observe(record('success', { a: step('a', 'success'), b: step('b', 'success') }));
    expect(children).toHaveLength(1);
    children[0]!.end();
    await tick();
    expect(children).toHaveLength(1);
    // Another run of the same process is not affected.
    observe(record('running', {}, '2026-12-17T11-00-00-000Z'));
    expect(children).toHaveLength(2);
  });

  test('a spawn that throws or a child that is lost never reaches the caller', async () => {
    link();
    let throwing = true;
    const { spawn: inner, children } = fakeSpawn();
    const spawn: SpawnFn = (cmd, opts) => {
      if (throwing) throw new Error('no bun here');
      return inner(cmd, opts);
    };
    const observe = cloudObserver(root, { env, spawn })!;
    expect(() => observe(record())).not.toThrow();
    throwing = false;
    observe(record());
    expect(children).toHaveLength(1);
    children[0]!.fail();
    await tick();
    observe(record());
    expect(children).toHaveLength(2);
  });
});

describe('reportRunFinal', () => {
  test('with no cloud.json it sends nothing', async () => {
    const { request, calls } = fakeRequest();
    await reportRunFinal(root, record('failed'), { env, request, machine });
    expect(calls).toHaveLength(0);
  });

  test('revoked or not linked: it sends nothing', async () => {
    const { request, calls } = fakeRequest();
    link(undefined, { revoked: true });
    await reportRunFinal(root, record('failed'), { env, request, machine });
    link(undefined, {}, '/some/other/repo');
    await reportRunFinal(root, record('failed'), { env, request, machine });
    expect(calls).toHaveLength(0);
  });

  test('sends one run with panorama null and moves the ledger on a 204', async () => {
    const srv = fake();
    link(srv.url);
    const run = record('failed', { a: step('a', 'failed') });
    await reportRunFinal(root, run, { env, pipeline: PIPELINE });
    expect(srv.bodies).toHaveLength(1);
    const body = srv.bodies[0]!;
    expect(body.schema).toBe(1);
    expect(body.backfill).toBe(false);
    expect(body.panorama).toBeNull();
    expect(body.machine.id).toBe('machine-1');
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]!).toMatchObject({ id: RUN_ID, pipeline: 'demo', status: 'failed' });
    expect(body.runs[0]!.steps.map((s) => `${s.id}:${s.status}`)).toEqual(['a:failed', 'b:skipped']);
    expect(srv.auth[0]).toBe('Bearer pmt_secret');
    const summary = toRunSummary(run, PIPELINE);
    expect(readLedger('repo-1', env)[ledgerKey(summary)]).toBe(fingerprint(summary));
  });

  test('the request carries the 5 s cap', async () => {
    expect(RUN_TIMEOUT_MS).toBe(5000);
    link();
    const { request, calls } = fakeRequest();
    await reportRunFinal(root, record('success'), { env, request, machine });
    expect(calls).toHaveLength(1);
    expect(calls[0]!).toMatchObject({ method: 'POST', path: '/v1/ingest', token: 'pmt_secret' });
    // What is left of the one 5 s deadline once the machine's details are in.
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(5000);
    expect(calls[0]!.timeoutMs).toBeGreaterThan(4900);
  });

  test('a repo linked by its real path is found through a symlink to it', async () => {
    link('http://127.0.0.1:9', {}, realpathSync(root));
    const alias = `${root}-alias`;
    symlinkSync(root, alias);
    try {
      expect(cloudObserver(alias, { env, spawn: () => ({ unref() {}, exited: Promise.resolve() }) })).toBeDefined();
      const { request, calls } = fakeRequest(() => Promise.resolve({ kind: 'ok', status: 204, body: null }));
      await reportRunFinal(alias, record('success'), { env, request, machine });
      expect(calls).toHaveLength(1);
    } finally {
      rmSync(alias, { force: true });
    }
  });

  test('the final report is sent in-process with a 5 s cap', async () => {
    link();
    const { request, calls } = fakeRequest(() => new Promise<CloudResult>(() => {}));
    const started = Date.now();
    await reportRunFinal(root, record('failed'), { env, request, machine, timeoutMs: 150 });
    const took = Date.now() - started;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(150);
    expect(calls[0]!.timeoutMs).toBeGreaterThan(100);
    expect(took).toBeGreaterThanOrEqual(140);
    expect(took).toBeLessThan(2000);
    expect(readLedger('repo-1', env)).toEqual({});
  });

  test('one deadline for the whole report: the time spent on the machine comes off the request', async () => {
    link();
    const { request, calls } = fakeRequest();
    const slowMachine = async () => {
      await Bun.sleep(150);
      return MACHINE;
    };
    await reportRunFinal(root, record('failed'), { env, request, machine: slowMachine, timeoutMs: 400 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.timeoutMs).toBeGreaterThan(0);
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(400 - 140);
  });

  test('past the deadline nothing is sent, not even later', async () => {
    link();
    const { request, calls } = fakeRequest();
    const lateMachine = async () => {
      await Bun.sleep(200);
      return MACHINE;
    };
    const started = Date.now();
    await reportRunFinal(root, record('failed'), { env, request, machine: lateMachine, timeoutMs: 100 });
    expect(Date.now() - started).toBeLessThan(180);
    await Bun.sleep(200);
    expect(calls).toHaveLength(0);
  });

  test('a 401 token_revoked marks the repo revoked and leaves the ledger alone', async () => {
    const srv = fake(() => Response.json({ error: 'token_revoked' }, { status: 401 }));
    link(srv.url);
    await reportRunFinal(root, record('failed'), { env, machine });
    expect(readCloudConfig(env).config!.repos[root]!.revoked).toBe(true);
    expect(readLedger('repo-1', env)).toEqual({});
  });

  test('a server error leaves the ledger alone (the heartbeat sends it again)', async () => {
    const srv = fake(() => new Response(null, { status: 500 }));
    link(srv.url);
    await reportRunFinal(root, record('failed'), { env, machine });
    expect(srv.bodies).toHaveLength(1);
    expect(readLedger('repo-1', env)).toEqual({});
  });

  test('what the server already has is not sent again', async () => {
    link();
    const run = record('success');
    const summary = toRunSummary(run, PIPELINE);
    writeLedger('repo-1', { [ledgerKey(summary)]: fingerprint(summary) }, env);
    const { request, calls } = fakeRequest();
    await reportRunFinal(root, run, { env, request, machine, pipeline: PIPELINE });
    expect(calls).toHaveLength(0);
  });

  test('never throws: not the request, not the machine, not the ledger', async () => {
    link();
    const throwing = () => {
      throw new Error('boom');
    };
    await reportRunFinal(root, record('failed'), { env, machine, request: throwing });
    await reportRunFinal(root, record('failed'), { env, machine, request: () => Promise.reject(new Error('boom')) });
    await reportRunFinal(root, record('failed'), { env, machine: () => Promise.reject(new Error('boom')) });
    // The ledger folder is a file: writing the ledger fails after the 204.
    writeFileSync(join(cloud, 'sent'), 'not a folder');
    await reportRunFinal(root, record('failed'), { env, machine, request: fakeRequest().request });
  });
});

describe('pipelines cloud push-run', () => {
  async function pushRun(args: string[], repo = root) {
    const proc = Bun.spawn(['bun', CLI, '--repo', repo, 'cloud', 'push-run', ...args], {
      cwd: root,
      env: { ...process.env, ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, stdout, stderr };
  }

  test('sends the run.json of the moment and moves the ledger, printing nothing', async () => {
    const srv = fake();
    link(srv.url);
    const run = record('running', { a: step('a', 'success') });
    writeRunJson(run);
    const out = await pushRun(['demo', RUN_ID]);
    expect(out).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(srv.bodies).toHaveLength(1);
    const body = srv.bodies[0]!;
    expect(body.panorama).toBeNull();
    expect(body.backfill).toBe(false);
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]!.status).toBe('running');
    expect(body.runs[0]!.steps.map((s) => `${s.id}:${s.status}`)).toEqual(['a:success', 'b:running']);
    const summary = toRunSummary(run, PIPELINE);
    expect(readLedger('repo-1', env)[ledgerKey(summary)]).toBe(fingerprint(summary));
  });

  test('push-run always exits 0', async () => {
    link(deadServer());
    writeRunJson(record());
    expect(await pushRun(['demo', RUN_ID])).toEqual({ code: 0, stdout: '', stderr: '' });
    // Neither a run that does not exist, nor a repo that does not exist, nor no link.
    expect((await pushRun(['demo', 'no-such-run'])).code).toBe(0);
    expect(await pushRun(['demo', RUN_ID], join(cloud, 'no-such-repo'))).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
    });
    rmSync(join(cloud, 'cloud.json'));
    expect(await pushRun(['demo', RUN_ID])).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  test('a 401 marks the repo revoked', async () => {
    const srv = fake(() => Response.json({ error: 'token_unknown' }, { status: 401 }));
    link(srv.url);
    writeRunJson(record());
    expect((await pushRun(['demo', RUN_ID])).code).toBe(0);
    expect(readCloudConfig(env).config!.repos[root]!.revoked).toBe(true);
  });

  test('it is hidden from the help, but it exists', () => {
    const cloudCmd = buildProgram().commands.find((c) => c.name() === 'cloud')!;
    expect(cloudCmd.commands.map((c) => c.name())).toContain('push-run');
    expect(cloudCmd.helpInformation()).not.toContain('push-run');
  });
});
