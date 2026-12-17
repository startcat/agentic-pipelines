import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { access, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCloudConfig, writeCloudConfig, type CloudConfig } from '../../src/cloud/config.ts';
import { describeHeartbeat, heartbeatRepo, MAX_BODY_BYTES } from '../../src/cloud/heartbeat.ts';
import { deleteLedger, readLedger, writeLedger } from '../../src/cloud/ledger.ts';
import type { FactsSource } from '../../src/web/collect.ts';
import { fixture } from '../web/fixture.ts';

type Srv = ReturnType<typeof Bun.serve>;
type Body = { schema: number; machine: { id: string }; backfill: boolean; panorama: unknown; runs: { id: string; status: string }[] };

const noJobs: FactsSource = async () => ({ loaded: false, disabled: false });
const NOW = new Date('2026-09-01T00:00:00.000Z');

const servers: Srv[] = [];
let dir: string;
let saved: string | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pipes-cloud-'));
  saved = process.env.PIPELINES_CLOUD_DIR;
  process.env.PIPELINES_CLOUD_DIR = dir;
});
afterEach(() => {
  while (servers.length) servers.pop()!.stop(true);
  if (saved === undefined) delete process.env.PIPELINES_CLOUD_DIR;
  else process.env.PIPELINES_CLOUD_DIR = saved;
});

/** A fake server that records every body and answers with `answer`; past 1 MiB it answers 413, as the contract says. */
function fake(answer: (n: number, body: Body) => Response = () => new Response(null, { status: 204 })) {
  const bodies: Body[] = [];
  const sizes: number[] = [];
  const auth: (string | null)[] = [];
  const s = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const raw = new Uint8Array(await req.arrayBuffer());
      const body = JSON.parse(new TextDecoder().decode(raw)) as Body;
      bodies.push(body);
      sizes.push(raw.byteLength);
      auth.push(req.headers.get('authorization'));
      if (raw.byteLength > 1024 * 1024) return Response.json({ error: 'too_large' }, { status: 413 });
      return answer(bodies.length, body);
    },
  });
  servers.push(s);
  return { bodies, sizes, auth, url: `http://127.0.0.1:${s.port}` };
}

async function addRun(root: string, id: string, status = 'success', steps: Record<string, unknown> = {}): Promise<void> {
  const d = join(root, '.runs', 'demo', id);
  await mkdir(d, { recursive: true });
  const at = `${id.slice(0, 10)}T${id.slice(11, 13)}:${id.slice(14, 16)}:${id.slice(17, 19)}.000Z`;
  await writeFile(
    join(d, 'run.json'),
    JSON.stringify({ id, pipeline: 'demo', pipelineVersion: 1, status, startedAt: at, finishedAt: at, params: {}, steps }),
  );
}

/** A run.json written as is, for the ones the engine cannot read. */
async function addRawRun(root: string, id: string, text: string): Promise<void> {
  const d = join(root, '.runs', 'demo', id);
  await mkdir(d, { recursive: true });
  await writeFile(join(d, 'run.json'), text);
}

const setup = async (url: string, revoked = false) => {
  const root = await fixture();
  const cfg: CloudConfig = {
    machineId: 'machine-1',
    server: url,
    repos: { [root]: { repoId: 'repo-1', token: 'pmt_secret', linkedAt: NOW.toISOString(), ...(revoked ? { revoked: true } : {}) } },
  };
  writeCloudConfig(cfg);
  return { root, cfg, repo: cfg.repos[root]! };
};
/** The heartbeat of one repo, as the line the job writes in its log. */
const beat = async (root: string, repo: Parameters<typeof heartbeatRepo>[1], cfg: CloudConfig, extra: Partial<Parameters<typeof heartbeatRepo>[3]> = {}) =>
  describeHeartbeat(await heartbeatRepo(root, repo, cfg, { now: NOW, backfill: false, facts: noJobs, ...extra }));

describe('heartbeatRepo', () => {
  test('sends the overview and the pending runs', async () => {
    const srv = fake();
    const { root, cfg, repo } = await setup(srv.url);
    expect(await beat(root, repo, cfg)).toBe('sent');
    expect(srv.bodies).toHaveLength(1);
    const b = srv.bodies[0]!;
    expect(b.schema).toBe(1);
    expect(b.machine.id).toBe('machine-1');
    expect(b.backfill).toBe(false);
    expect(b.panorama).not.toBeNull();
    expect(b.runs.map((r) => r.status).sort()).toEqual(['running', 'skipped']);
    expect(srv.auth[0]).toBe('Bearer pmt_secret');
    expect(Object.keys(readLedger('repo-1'))).toHaveLength(2);
  });

  test('a pipeline folder with a name over 200 characters is not sent and does not block the heartbeat', async () => {
    const srv = fake();
    const { root, cfg, repo } = await setup(srv.url);
    const long = 'x'.repeat(201);
    await mkdir(join(root, 'pipelines', long), { recursive: true });
    await writeFile(join(root, 'pipelines', long, 'pipeline.yaml'), 'not: valid');
    await mkdir(join(root, '.runs', long, '2026-08-30T10-00-00-000Z'), { recursive: true });
    await writeFile(
      join(root, '.runs', long, '2026-08-30T10-00-00-000Z', 'run.json'),
      JSON.stringify({ id: '2026-08-30T10-00-00-000Z', pipeline: long, pipelineVersion: 1, status: 'success', startedAt: '2026-08-30T10:00:00.000Z', finishedAt: '2026-08-30T10:00:01.000Z', params: {}, steps: {} }),
    );
    const line = await beat(root, repo, cfg);
    expect(line).toBe('sent (skipped pipeline with a name over 200 characters)');
    expect(line).not.toContain('xxxx');
    expect(srv.bodies).toHaveLength(1);
    const names = (srv.bodies[0]!.panorama as { pipelines: { name: string }[] }).pipelines.map((p) => p.name);
    expect(names).toContain('demo');
    const sent = srv.bodies[0]!.panorama as { summary: { sub: string } };
    expect(sent.summary.sub).not.toContain('unreadable');
    expect(sent.summary.sub).toStartWith(`${names.length} pipeline`);
    expect(names.every((n) => n.length <= 200)).toBe(true);
    expect((srv.bodies[0]!.runs as { pipeline?: string }[]).every((r) => (r.pipeline ?? '').length <= 200)).toBe(true);
  });

  test('the second time only what is new is sent', async () => {
    const srv = fake();
    const { root, cfg, repo } = await setup(srv.url);
    await beat(root, repo, cfg);
    await addRun(root, '2026-08-30T10-00-00-000Z');
    await beat(root, repo, cfg);
    expect(srv.bodies).toHaveLength(2);
    expect(srv.bodies[1]!.runs.map((r) => r.id)).toEqual(['2026-08-30T10-00-00-000Z']);
    expect(srv.bodies[1]!.panorama).not.toBeNull();
  });

  test('with no answer the ledger is left alone', async () => {
    const srv = fake();
    const { root, cfg, repo } = await setup(srv.url);
    await beat(root, repo, cfg);
    const before = await readFile(join(dir, 'sent', 'repo-1.json'), 'utf8');
    await addRun(root, '2026-08-30T10-00-00-000Z');
    // an unreachable server and then a 500: the ledger stays as it was
    expect(await beat(root, repo, { ...cfg, server: 'http://127.0.0.1:1' })).toBe('offline');
    const err = fake(() => Response.json({ error: 'boom' }, { status: 500 }));
    expect(await beat(root, repo, { ...cfg, server: err.url })).toBe('offline');
    expect(await readFile(join(dir, 'sent', 'repo-1.json'), 'utf8')).toBe(before);
  });

  test('runs go in batches of 200', async () => {
    const srv = fake();
    const { root, cfg, repo } = await setup(srv.url);
    for (let i = 0; i < 450; i++) {
      const hh = String(Math.floor(i / 60)).padStart(2, '0');
      const mm = String(i % 60).padStart(2, '0');
      await addRun(root, `2026-08-20T${hh}-${mm}-00-000Z`);
    }
    expect(await beat(root, repo, cfg)).toBe('sent');
    expect(srv.bodies.map((b) => b.runs.length)).toEqual([200, 200, 52]);
    expect(srv.bodies.map((b) => b.panorama === null)).toEqual([false, true, true]);
  });

  test('a revoked token marks the repo and is not retried', async () => {
    const srv = fake(() => Response.json({ error: 'token_revoked' }, { status: 401 }));
    const { root, cfg, repo } = await setup(srv.url);
    expect(await beat(root, repo, cfg)).toBe('revoked');
    expect(readCloudConfig().config?.repos[root]?.revoked).toBe(true);
    const n = srv.bodies.length;
    const reread = readCloudConfig().config!;
    expect(await beat(root, reread.repos[root]!, reread)).toBe('skipped');
    expect(srv.bodies).toHaveLength(n);
  });

  test('an unknown token revokes too', async () => {
    const srv = fake(() => Response.json({ error: 'token_unknown' }, { status: 401 }));
    const { root, cfg, repo } = await setup(srv.url);
    expect(await beat(root, repo, cfg)).toBe('revoked');
  });

  test('runs older than 90 days are not sent', async () => {
    const srv = fake();
    const { root, cfg, repo } = await setup(srv.url);
    await addRun(root, '2026-05-01T10-00-00-000Z');
    await beat(root, repo, cfg);
    expect(srv.bodies[0]!.runs.map((r) => r.id)).not.toContain('2026-05-01T10-00-00-000Z');
  });

  test('an unreadable run does not stop the heartbeat', async () => {
    const srv = fake();
    const { root, cfg, repo } = await setup(srv.url);
    // An object with no steps, inside the 90 days: summarizing it throws.
    await addRawRun(root, '2026-08-30T10-00-00-000Z', JSON.stringify({ id: 'x', status: 'failed', startedAt: '2026-08-30T10:00:00.000Z' }));
    // Not JSON at all.
    await addRawRun(root, '2026-08-30T11-00-00-000Z', '{ truncated');
    // Just as broken, but older than 90 days: never even summarized, so not counted.
    await addRawRun(root, '2026-01-01T10-00-00-000Z', JSON.stringify({ id: 'y', status: 'failed', startedAt: '2026-01-01T10:00:00.000Z' }));
    await addRun(root, '2026-08-30T12-00-00-000Z');
    expect(await beat(root, repo, cfg)).toBe('sent (2 unreadable runs skipped)');
    expect(srv.bodies).toHaveLength(1);
    expect(srv.bodies[0]!.panorama).not.toBeNull();
    expect(srv.bodies[0]!.runs.map((r) => r.id)).toContain('2026-08-30T12-00-00-000Z');
    expect(Object.keys(readLedger('repo-1'))).toHaveLength(3);
  });

  test('a 4xx sends the overview without runs and marks nothing', async () => {
    const srv = fake((_n, body) =>
      body.runs.length > 0 ? Response.json({ error: 'bad_request', field: 'runs.0.errorTail' }, { status: 400 }) : new Response(null, { status: 204 }),
    );
    const { root, cfg, repo } = await setup(srv.url);
    expect(await beat(root, repo, cfg)).toBe('rejected bad_request runs.0.errorTail');
    expect(srv.bodies).toHaveLength(2);
    expect(srv.bodies[0]!.runs).toHaveLength(2);
    // The same overview again, without the runs the server refused.
    expect(srv.bodies[1]!.runs).toEqual([]);
    expect(srv.bodies[1]!.panorama).toEqual(srv.bodies[0]!.panorama);
    expect(readLedger('repo-1')).toEqual({});
    // Next time it tries those runs again.
    expect(await beat(root, repo, cfg)).toBe('rejected bad_request runs.0.errorTail');
    expect(srv.bodies[2]!.runs).toHaveLength(2);
  });

  test('a 401 that is not about the token, a 429 or a 500 are offline, not rejected', async () => {
    for (const [status, error] of [[401, 'unauthorized'], [429, 'slow_down'], [500, 'boom']] as const) {
      const srv = fake(() => Response.json({ error }, { status }));
      const { root, cfg, repo } = await setup(srv.url);
      expect(await beat(root, repo, cfg)).toBe('offline');
      expect(srv.bodies).toHaveLength(1);
    }
  });

  test('a refused batch does not stop the next ones', async () => {
    const srv = fake((n) => (n === 2 ? Response.json({ error: 'bad_request', field: 'runs.7.steps' }, { status: 400 }) : new Response(null, { status: 204 })));
    const { root, cfg, repo } = await setup(srv.url);
    for (let i = 0; i < 450; i++) {
      const hh = String(Math.floor(i / 60)).padStart(2, '0');
      const mm = String(i % 60).padStart(2, '0');
      await addRun(root, `2026-08-20T${hh}-${mm}-00-000Z`);
    }
    expect(await beat(root, repo, cfg)).toBe('rejected bad_request runs.7.steps');
    // The refused batch carried no overview: nothing to send again for it.
    expect(srv.bodies.map((b) => b.runs.length)).toEqual([200, 200, 52]);
    expect(Object.keys(readLedger('repo-1'))).toHaveLength(252);
  });

  test('a server that refuses every body gets at most 2 requests per heartbeat', async () => {
    const srv = fake(() => Response.json({ error: 'schema_unsupported' }, { status: 400 }));
    const { root, cfg, repo } = await setup(srv.url);
    for (let i = 0; i < 450; i++) {
      const hh = String(Math.floor(i / 60)).padStart(2, '0');
      const mm = String(i % 60).padStart(2, '0');
      await addRun(root, `2026-08-20T${hh}-${mm}-00-000Z`);
    }
    expect(await beat(root, repo, cfg)).toBe('rejected schema_unsupported');
    expect(srv.bodies.length).toBeLessThanOrEqual(2);
    expect(Object.keys(readLedger('repo-1'))).toHaveLength(0);
  });

  test('a refusal about one run (runs.3.name) still lets the later batches through', async () => {
    const srv = fake((n) => (n === 1 ? Response.json({ error: 'bad_request', field: 'runs.3.name' }, { status: 400 }) : new Response(null, { status: 204 })));
    const { root, cfg, repo } = await setup(srv.url);
    for (let i = 0; i < 450; i++) {
      const hh = String(Math.floor(i / 60)).padStart(2, '0');
      const mm = String(i % 60).padStart(2, '0');
      await addRun(root, `2026-08-20T${hh}-${mm}-00-000Z`);
    }
    expect(await beat(root, repo, cfg)).toBe('rejected bad_request runs.3.name');
    // batch 1 refused, the overview again without runs, then batches 2 and 3.
    expect(srv.bodies.map((b) => b.runs.length)).toEqual([200, 0, 200, 52]);
  });

  const manyRuns = async (root: string) => {
    for (let i = 0; i < 450; i++) {
      const hh = String(Math.floor(i / 60)).padStart(2, '0');
      const mm = String(i % 60).padStart(2, '0');
      await addRun(root, `2026-08-20T${hh}-${mm}-00-000Z`);
    }
  };

  test('a refused overview (panorama.*) does not stop the runs: they go on without it', async () => {
    const srv = fake((_n, body) =>
      body.panorama !== null ? Response.json({ error: 'bad_request', field: 'panorama.pipelines.0.name' }, { status: 400 }) : new Response(null, { status: 204 }),
    );
    const { root, cfg, repo } = await setup(srv.url);
    await manyRuns(root);
    expect(await beat(root, repo, cfg)).toBe('rejected bad_request panorama.pipelines.0.name');
    // the first batch with the overview (refused), the same runs without it, then the other two.
    expect(srv.bodies.map((b) => [b.panorama === null, b.runs.length])).toEqual([[false, 200], [true, 200], [true, 200], [true, 52]]);
    expect(Object.keys(readLedger('repo-1'))).toHaveLength(452);
  });

  test('a refusal about the machine or with no field stops after at most 2 requests', async () => {
    for (const answer of [{ error: 'bad_request', field: 'machine.id' }, { error: 'bad_request' }]) {
      const srv = fake(() => Response.json(answer, { status: 400 }));
      const { root, cfg, repo } = await setup(srv.url);
      await manyRuns(root);
      await beat(root, repo, cfg);
      expect(srv.bodies.length).toBeLessThanOrEqual(2);
      expect(Object.keys(readLedger('repo-1'))).toHaveLength(0);
    }
  });

  test('batches are sized under 1 MiB', async () => {
    const srv = fake();
    const { root, cfg, repo } = await setup(srv.url);
    const steps: Record<string, unknown> = {};
    for (let k = 0; k < 60; k++) {
      steps[`step-number-${k}`] = { id: `step-number-${k}`, status: 'success', startedAt: '2026-08-20T00:00:00.000Z', durationMs: 1234, outputs: {}, effects: [], attempts: 1 };
    }
    for (let i = 0; i < 200; i++) {
      const hh = String(Math.floor(i / 60)).padStart(2, '0');
      const mm = String(i % 60).padStart(2, '0');
      await addRun(root, `2026-08-20T${hh}-${mm}-00-000Z`, 'success', steps);
    }
    expect(await beat(root, repo, cfg)).toBe('sent');
    expect(srv.bodies.length).toBeGreaterThan(1);
    expect(srv.sizes.every((n) => n <= MAX_BODY_BYTES)).toBe(true);
    expect(srv.bodies.reduce((sum, b) => sum + b.runs.length, 0)).toBe(202);
    expect(srv.bodies.map((b) => b.panorama === null)).toEqual(srv.bodies.map((_, i) => i > 0));
    expect(Object.keys(readLedger('repo-1'))).toHaveLength(202);
  });

  test('the ledger files are private', async () => {
    const srv = fake();
    const { root, cfg, repo } = await setup(srv.url);
    await beat(root, repo, cfg);
    expect((await stat(join(dir, 'sent', 'repo-1.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'sent'))).mode & 0o777).toBe(0o700);
  });
});

describe('pipelines cloud heartbeat', () => {
  test('a broken repo does not stop the others and the exit code is always 0', async () => {
    const srv = fake();
    // a repo with no pipelines, so no scheduler is ever asked
    const empty = await mkdtemp(join(tmpdir(), 'pipes-cloud-empty-'));
    await writeFile(join(empty, 'pipelines.yaml'), 'channels: {}\n');
    const gone = join(tmpdir(), 'pipes-cloud-missing-xyz');
    writeCloudConfig({
      machineId: 'm',
      server: srv.url,
      repos: {
        [gone]: { repoId: 'broken', token: 't0', linkedAt: NOW.toISOString() },
        [empty]: { repoId: 'empty', token: 't1', linkedAt: NOW.toISOString() },
      },
    });
    const proc = Bun.spawn(['bun', join(import.meta.dir, '..', '..', 'src', 'cli', 'index.ts'), 'cloud', 'heartbeat'], {
      env: { ...process.env, PIPELINES_CLOUD_DIR: dir },
      stdout: 'pipe',
      stderr: 'pipe',
      cwd: tmpdir(),
    });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(err).toContain('pipes-cloud-missing-xyz: error');
    expect(err).toContain(`${empty.split('/').pop()}: sent`);
    expect(srv.bodies).toHaveLength(1);
  });

  test('the log line says what the server refused and how many runs could not be read', async () => {
    const srv = fake((_n, body) =>
      body.runs.length > 0 ? Response.json({ error: 'bad_request', field: 'runs.0.errorTail' }, { status: 400 }) : new Response(null, { status: 204 }),
    );
    const root = await fixture();
    // The command uses the real clock: a run of yesterday is inside the 90 days.
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().replace(/[:.]/g, '-');
    await addRun(root, yesterday);
    await addRawRun(root, '2026-08-30T11-00-00-000Z', '{ truncated');
    const home = await mkdtemp(join(tmpdir(), 'pipes-cloud-home-'));
    writeCloudConfig({ machineId: 'm', server: srv.url, repos: { [root]: { repoId: 'r', token: 't', linkedAt: NOW.toISOString() } } });
    const proc = Bun.spawn(['bun', join(import.meta.dir, '..', '..', 'src', 'cli', 'index.ts'), 'cloud', 'heartbeat'], {
      env: {
        ...process.env,
        HOME: home,
        PIPELINES_CLOUD_DIR: dir,
        PIPELINES_SCHEDULER: 'launchd',
        PIPELINES_LAUNCHCTL_BIN: '/usr/bin/false',
        PIPELINES_SYSTEMCTL_BIN: '/usr/bin/false',
      },
      stdout: 'pipe',
      stderr: 'pipe',
      cwd: tmpdir(),
    });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(err).toContain(`${root.split('/').pop()}: rejected bad_request runs.0.errorTail (1 unreadable run skipped)`);
    expect(srv.bodies.map((b) => b.runs.length > 0)).toEqual([true, false]);
  });

  test('the exit code is always 0 without a config', async () => {
    const proc = Bun.spawn(['bun', join(import.meta.dir, '..', '..', 'src', 'cli', 'index.ts'), 'cloud', 'heartbeat'], {
      env: { ...process.env, PIPELINES_CLOUD_DIR: dir },
      stdout: 'ignore',
      stderr: 'ignore',
      cwd: tmpdir(),
    });
    expect(await proc.exited).toBe(0);
  });
});

describe('deleteLedger', () => {
  const exists = (p: string) => access(p).then(() => true, () => false);

  test('removes one repo record and nothing else; never throws', async () => {
    writeLedger('repo-1', { 'demo/a': 'x' });
    writeLedger('repo-2', { 'demo/b': 'y' });
    deleteLedger('repo-1');
    expect(await exists(join(dir, 'sent', 'repo-1.json'))).toBe(false);
    expect(readLedger('repo-2')).toEqual({ 'demo/b': 'y' });
    expect(() => deleteLedger('repo-1')).not.toThrow();
  });

  test('an id that is not a plain name never reaches outside sent/', async () => {
    await writeFile(join(dir, 'keep.json'), '{}');
    deleteLedger('../keep');
    expect(await exists(join(dir, 'keep.json'))).toBe(true);
  });
});
