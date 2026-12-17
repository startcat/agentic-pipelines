import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { CLOUD_JOB_LABEL } from '../../src/cloud/job.ts';

type Srv = ReturnType<typeof Bun.serve>;
type Seen = { method: string; path: string; auth: string | null; body: any; jobInstalled: boolean };

const CLI = join(import.meta.dir, '..', '..', 'src', 'cli', 'index.ts');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The repo id the fake server gives to its n-th link: a UUID, as the contract says. */
const repoId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let base: string;
let home: string;
let cloud: string;
let launchctlLog: string;
let repoA: string;
const servers: Srv[] = [];

function makeRepo(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pipelines.yaml'), 'channels: {}\n');
  return dir;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ap-cloudcli-')));
  home = join(base, 'home');
  cloud = join(base, 'cloud');
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
  mkdirSync(join(home, 'Library', 'Logs'), { recursive: true });
  launchctlLog = join(home, 'launchctl.log');
  // Fake launchctl: logs its arguments; `print` fails while the file `noprint` exists.
  const bin = join(home, 'fake-launchctl');
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> ${launchctlLog}\nif [ "$1" = print ] && [ -f ${home}/noprint ]; then exit 1; fi\nexit 0\n`);
  chmodSync(bin, 0o755);
  repoA = makeRepo('alpha');
});
afterEach(() => {
  while (servers.length) servers.pop()!.stop(true);
  rmSync(base, { recursive: true, force: true });
});

type Answers = { link?: () => Response; ingest?: () => Response; del?: () => Response };

function fake(answers: Answers = {}) {
  const seen: Seen[] = [];
  let n = 0;
  const s = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const text = await req.text();
      seen.push({
        method: req.method,
        path,
        auth: req.headers.get('authorization'),
        body: text ? JSON.parse(text) : null,
        // Whether the heartbeat job was already there when this request arrived.
        jobInstalled: existsSync(plist()) || (existsSync(launchctlLog) && readFileSync(launchctlLog, 'utf8').includes('bootstrap')),
      });
      if (path === '/v1/machines/link') {
        n++;
        return (
          answers.link?.() ??
          Response.json({ repoId: repoId(n), token: `pmt_secret${n}`, accountName: 'Acme' }, { status: 201 })
        );
      }
      if (path === '/v1/ingest') return answers.ingest?.() ?? new Response(null, { status: 204 });
      if (path === '/v1/repos/self') return answers.del?.() ?? new Response(null, { status: 204 });
      return new Response('?', { status: 404 });
    },
  });
  servers.push(s);
  return { seen, url: `http://127.0.0.1:${s.port}` };
}

async function cli(args: string[], opts: { url?: string; cwd?: string } = {}): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(['bun', CLI, ...args], {
    cwd: opts.cwd ?? repoA,
    env: {
      ...process.env,
      HOME: home,
      PIPELINES_CLOUD_DIR: cloud,
      PIPELINES_CLOUD_URL: opts.url ?? 'http://127.0.0.1:9',
      PIPELINES_SCHEDULER: 'launchd',
      PIPELINES_LAUNCHCTL_BIN: join(home, 'fake-launchctl'),
      PIPELINES_SYSTEMCTL_BIN: join(home, 'fake-launchctl'),
      PIPELINES_LOGINCTL_BIN: join(home, 'fake-launchctl'),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

const readConfig = () => JSON.parse(readFileSync(join(cloud, 'cloud.json'), 'utf8'));
const plist = () => join(home, 'Library', 'LaunchAgents', `${CLOUD_JOB_LABEL}.plist`);

describe('pipelines cloud link', () => {
  test('link stores the token, installs the job and sends the backfill', async () => {
    const srv = fake();
    const r = await cli(['cloud', 'link', '7KQ-4MD'], { url: srv.url });
    expect(r.code).toBe(0);
    expect(r.out).toContain('Linked alpha to Pipelines Cloud (Acme). Heartbeat every 10 minutes.');
    expect(r.out + r.err).not.toContain('pmt_secret');

    const link = srv.seen.find((s) => s.path === '/v1/machines/link')!;
    expect(link.method).toBe('POST');
    expect(link.auth).toBeNull();
    expect(link.body).toMatchObject({ schema: 1, code: '7KQ-4MD', repo: { name: 'alpha' } });
    expect(link.body.machine.id).toMatch(UUID);

    const cfg = readConfig();
    expect(cfg.machineId).toBe(link.body.machine.id);
    expect(cfg.server).toBe(srv.url);
    expect(cfg.repos[repoA]).toMatchObject({ repoId: repoId(1), token: 'pmt_secret1', accountName: 'Acme' });
    expect(cfg.repos[repoA].revoked).toBeUndefined();

    expect(existsSync(plist())).toBe(true);
    expect(readFileSync(launchctlLog, 'utf8')).toContain('bootstrap');

    const ingest = srv.seen.filter((s) => s.path === '/v1/ingest');
    expect(ingest).toHaveLength(1);
    expect(ingest[0]!.auth).toBe('Bearer pmt_secret1');
    expect(ingest[0]!.body.backfill).toBe(true);
    expect(ingest[0]!.body.machine.id).toBe(cfg.machineId);
  });

  test('the history goes before the job exists: its first heartbeat cannot send it again without backfill', async () => {
    const srv = fake();
    expect((await cli(['cloud', 'link', '7KQ-4MD'], { url: srv.url })).code).toBe(0);
    const ingest = srv.seen.filter((s) => s.path === '/v1/ingest');
    expect(ingest.map((s) => [s.body.backfill, s.jobInstalled])).toEqual([[true, false]]);
    expect(existsSync(plist())).toBe(true);
  });

  test('a second repo on the same machine gets the same id and a single job', async () => {
    const srv = fake();
    const repoB = makeRepo('beta');
    expect((await cli(['cloud', 'link', 'AAA-111'], { url: srv.url })).code).toBe(0);
    const first = readConfig().machineId;
    expect((await cli(['cloud', 'link', 'BBB-222'], { url: srv.url, cwd: repoB })).code).toBe(0);
    const cfg = readConfig();
    expect(cfg.machineId).toBe(first);
    expect(Object.keys(cfg.repos).sort()).toEqual([repoA, repoB]);
    const links = srv.seen.filter((s) => s.path === '/v1/machines/link');
    expect(links.map((l) => l.body.machine.id)).toEqual([first, first]);
    const jobFiles = readFileSync(launchctlLog, 'utf8').split('\n').filter((l) => l.startsWith('bootstrap'));
    expect(jobFiles.every((l) => l.includes(CLOUD_JOB_LABEL))).toBe(true);
    expect(existsSync(plist())).toBe(true);
  });

  test('another server while other repos are linked is refused, and nothing is sent or written', async () => {
    const first = fake();
    const other = fake();
    const repoB = makeRepo('beta');
    expect((await cli(['cloud', 'link', 'AAA-111'], { url: first.url })).code).toBe(0);
    const before = readFileSync(join(cloud, 'cloud.json'), 'utf8');
    const r = await cli(['cloud', 'link', 'BBB-222'], { url: other.url, cwd: repoB });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`This machine is linked to ${first.url}. Unlink its repos first, or use another PIPELINES_CLOUD_DIR.`);
    expect(other.seen).toHaveLength(0);
    expect(readFileSync(join(cloud, 'cloud.json'), 'utf8')).toBe(before);
  });

  test('another server is fine when no other live repo would move with it', async () => {
    const first = fake();
    const other = fake();
    const repoB = makeRepo('beta');
    // The same repo, alone: linking it again elsewhere moves only itself.
    expect((await cli(['cloud', 'link', 'AAA-111'], { url: first.url })).code).toBe(0);
    expect((await cli(['cloud', 'link', 'BBB-222'], { url: other.url })).code).toBe(0);
    expect(readConfig().server).toBe(other.url);
    // Another repo that the server already revoked does not hold the machine back either.
    const cfg = readConfig();
    cfg.repos[repoA].revoked = true;
    writeFileSync(join(cloud, 'cloud.json'), JSON.stringify(cfg));
    expect((await cli(['cloud', 'link', 'CCC-333'], { url: first.url, cwd: repoB })).code).toBe(0);
    expect(readConfig().server).toBe(first.url);
  });

  test('relink replaces the token and clears revoked', async () => {
    const srv = fake();
    await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    const cfg = readConfig();
    cfg.repos[repoA].revoked = true;
    writeFileSync(join(cloud, 'cloud.json'), JSON.stringify(cfg));
    expect((await cli(['cloud', 'link', 'CCC-333'], { url: srv.url })).code).toBe(0);
    const after = readConfig();
    expect(after.repos[repoA].token).toBe('pmt_secret2');
    expect(after.repos[repoA].revoked).toBeUndefined();
    expect(after.machineId).toBe(cfg.machineId);
  });

  const FAILS: [string, number, string, string][] = [
    ['code_unknown', 404, 'code_unknown', "That code doesn't exist. Get a new one from the app."],
    ['code_expired', 410, 'code_expired', 'That code has expired or was already used.'],
    ['not_entitled', 403, 'not_entitled', "Your Pipelines Cloud subscription isn't active."],
    ['repo_limit', 409, 'repo_limit', 'This account already has 25 repos linked.'],
    ['too_many_attempts', 429, 'too_many_attempts', 'Too many attempts. Wait 10 minutes.'],
    ['other', 500, 'boom', 'Pipelines Cloud answered boom.'],
  ];
  for (const [name, status, error, phrase] of FAILS) {
    test(`an expired code exits 1 with a sentence (${name})`, async () => {
      const srv = fake({ link: () => Response.json({ error }, { status }) });
      const r = await cli(['cloud', 'link', 'ZZZ-999'], { url: srv.url });
      expect(r.code).toBe(1);
      expect(r.err).toContain(phrase);
      expect(existsSync(join(cloud, 'cloud.json'))).toBe(false);
      expect(existsSync(plist())).toBe(false);
    });
  }

  test('a repo id that is not a UUID is refused before anything is written', async () => {
    for (const bad of ['../../../evil', 'repo-1', '']) {
      const srv = fake({ link: () => Response.json({ repoId: bad, token: 'pmt_secret', accountName: null }, { status: 201 }) });
      const r = await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
      expect(r.code).toBe(1);
      expect(r.err).toContain('Pipelines Cloud answered an invalid repo id.');
      expect(existsSync(join(cloud, 'cloud.json'))).toBe(false);
      expect(existsSync(plist())).toBe(false);
      expect(srv.seen.filter((s) => s.path === '/v1/ingest')).toHaveLength(0);
    }
  });

  test('plain http to another host is a warning, not a failure; loopback is quiet', async () => {
    const srv = fake();
    const quiet = await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    expect(quiet.code).toBe(0);
    expect(quiet.err).not.toContain('HTTPS');
    // 0.0.0.0 reaches the same fake server, but it is not a loopback name.
    const remote = srv.url.replace('127.0.0.1', '0.0.0.0');
    rmSync(cloud, { recursive: true, force: true });
    const loud = await cli(['cloud', 'link', 'BBB-222'], { url: remote });
    expect(loud.code).toBe(0);
    expect(loud.err).toContain(`warning: ${remote} does not use HTTPS`);
    expect(loud.out).toContain('Linked alpha');
  });

  test('bad_request names the field', async () => {
    const srv = fake({ link: () => Response.json({ error: 'bad_request', field: 'code' }, { status: 400 }) });
    const r = await cli(['cloud', 'link', 'x'.repeat(30)], { url: srv.url });
    expect(r.code).toBe(1);
    expect(r.err).toContain("The server rejected this machine's details (code).");
  });

  test('with no network it exits 1 with a "Can\'t reach" message', async () => {
    const r = await cli(['cloud', 'link', 'AAA-111'], { url: 'http://127.0.0.1:9' });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Can't reach http://127.0.0.1:9.");
  });

  test('a broken cloud.json is not overwritten', async () => {
    mkdirSync(cloud, { recursive: true });
    writeFileSync(join(cloud, 'cloud.json'), '{ nope');
    const srv = fake();
    const r = await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    expect(r.code).toBe(1);
    expect(r.err).toContain('cloud.json');
    expect(readFileSync(join(cloud, 'cloud.json'), 'utf8')).toBe('{ nope');
    expect(srv.seen).toHaveLength(0);
  });

  test('linux: a failing linger check is a warning with its fix, not a failure', async () => {
    const srv = fake();
    const bin = join(home, 'fake-failing');
    writeFileSync(bin, `#!/bin/sh\necho "$@" >> ${launchctlLog}\nif [ "$1" = show-user ]; then echo no; exit 0; fi\nexit 0\n`);
    chmodSync(bin, 0o755);
    const proc = Bun.spawn(['bun', CLI, 'cloud', 'link', 'AAA-111'], {
      cwd: repoA,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        PIPELINES_CLOUD_DIR: cloud,
        PIPELINES_CLOUD_URL: srv.url,
        PIPELINES_SCHEDULER: 'systemd',
        PIPELINES_SYSTEMCTL_BIN: bin,
        PIPELINES_LOGINCTL_BIN: bin,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(await proc.exited).toBe(0);
    expect(out).toContain('Linked alpha');
    expect(err).toContain('linger');
    expect(err).toContain('enable-linger');
  });
});

describe('pipelines cloud unlink', () => {
  test('unlinking the last repo uninstalls the job', async () => {
    const srv = fake();
    const repoB = makeRepo('beta');
    await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    await cli(['cloud', 'link', 'BBB-222'], { url: srv.url, cwd: repoB });

    const ledger = (n: number) => join(cloud, 'sent', `${repoId(n)}.json`);
    expect(existsSync(ledger(1))).toBe(true);
    expect(existsSync(ledger(2))).toBe(true);

    const first = await cli(['cloud', 'unlink'], { url: srv.url });
    expect(first.code).toBe(0);
    expect(first.out).toContain('Unlinked alpha from Pipelines Cloud.');
    expect(first.err).toBe('');
    const del = srv.seen.find((s) => s.method === 'DELETE')!;
    expect(del.path).toBe('/v1/repos/self');
    expect(del.auth).toBe('Bearer pmt_secret1');
    expect(Object.keys(readConfig().repos)).toEqual([repoB]);
    expect(existsSync(plist())).toBe(true);
    // Its record of what was sent goes with it; the other repo's stays.
    expect(existsSync(ledger(1))).toBe(false);
    expect(existsSync(ledger(2))).toBe(true);

    const second = await cli(['cloud', 'unlink'], { url: srv.url, cwd: repoB });
    expect(second.code).toBe(0);
    expect(readConfig().repos).toEqual({});
    expect(existsSync(plist())).toBe(false);
  });

  test('unlink with no network exits 0', async () => {
    const srv = fake();
    await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    srv.seen.length = 0;
    servers.pop()!.stop(true);
    const r = await cli(['cloud', 'unlink'], { url: srv.url });
    expect(r.code).toBe(0);
    expect(r.err + r.out).toContain("Couldn't reach Pipelines Cloud");
    expect(readConfig().repos).toEqual({});
    expect(existsSync(plist())).toBe(false);
  });

  test('a server that does not confirm is a warning: unlinked here all the same, exit 0', async () => {
    for (const [status, error] of [[500, 'boom'], [403, 'forbidden']] as const) {
      const srv = fake({ del: () => Response.json({ error }, { status }) });
      expect((await cli(['cloud', 'link', 'AAA-111'], { url: srv.url })).code).toBe(0);
      const r = await cli(['cloud', 'unlink'], { url: srv.url });
      expect(r.code).toBe(0);
      expect(r.err).toContain(`warning: Pipelines Cloud didn't confirm it (${error})`);
      expect(r.out).toContain('Unlinked alpha here.');
      expect(r.out).not.toContain('from Pipelines Cloud');
      expect(readConfig().repos).toEqual({});
      expect(existsSync(join(cloud, 'sent', `${repoId(1)}.json`))).toBe(false);
      expect(existsSync(plist())).toBe(false);
      rmSync(cloud, { recursive: true, force: true });
    }
  });

  test('a 401 or a 404 means the server had already forgotten it: no warning', async () => {
    for (const [status, error] of [[401, 'token_revoked'], [404, 'not_found']] as const) {
      const srv = fake({ del: () => Response.json({ error }, { status }) });
      await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
      const r = await cli(['cloud', 'unlink'], { url: srv.url });
      expect(r.code).toBe(0);
      expect(r.err).toBe('');
      expect(r.out).toContain('Unlinked alpha from Pipelines Cloud.');
      rmSync(cloud, { recursive: true, force: true });
    }
  });

  test('a repo that is not linked is a clean no-op', async () => {
    const r = await cli(['cloud', 'unlink']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('not linked');
  });
});

describe('pipelines cloud status', () => {
  test('not linked', async () => {
    const r = await cli(['cloud', 'status', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ linked: false, accountName: null, problem: null, revoked: false, repoId: null, lastSentAt: null });
  });

  test('linked: human and json output, never the token', async () => {
    const srv = fake();
    await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    const human = await cli(['cloud', 'status']);
    expect(human.code).toBe(0);
    expect(human.out).toContain('Linked: yes');
    expect(human.out).toContain(srv.url);
    expect(human.out).toContain(repoId(1));
    expect(human.out).toContain('Job: loaded');
    expect(human.out).not.toContain('pmt_secret');
    const json = JSON.parse((await cli(['cloud', 'status', '--json'])).out);
    expect(json).toMatchObject({ linked: true, server: srv.url, repoId: repoId(1), revoked: false, jobLoaded: true, problem: null });
    expect(new Date(json.lastSentAt).toISOString()).toBe(json.lastSentAt);
    expect(JSON.stringify(json)).not.toContain('pmt_');
  });

  test('status says which account, by its visible name', async () => {
    const srv = fake();
    await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    expect((await cli(['cloud', 'status'])).out).toContain('Account: Acme');
    expect(JSON.parse((await cli(['cloud', 'status', '--json'])).out).accountName).toBe('Acme');
  });

  test('an account with no name, or a cloud.json from before the name was kept: accountName null', async () => {
    const srv = fake({ link: () => Response.json({ repoId: repoId(1), token: 'pmt_secret1', accountName: null }, { status: 201 }) });
    const linked = await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    expect(linked.out).toContain('Linked alpha to Pipelines Cloud. Heartbeat');
    expect(readConfig().repos[repoA].accountName).toBeNull();
    expect(JSON.parse((await cli(['cloud', 'status', '--json'])).out)).toMatchObject({ linked: true, accountName: null });
    const cfg = readConfig();
    delete cfg.repos[repoA].accountName;
    writeFileSync(join(cloud, 'cloud.json'), JSON.stringify(cfg));
    const human = await cli(['cloud', 'status']);
    expect(human.out).toContain('Linked: yes');
    expect(human.out).toContain('Account: unknown');
    expect(JSON.parse((await cli(['cloud', 'status', '--json'])).out)).toMatchObject({ linked: true, accountName: null, problem: null });
  });

  test('status says revoked', async () => {
    const srv = fake();
    await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    const cfg = readConfig();
    cfg.repos[repoA].revoked = true;
    writeFileSync(join(cloud, 'cloud.json'), JSON.stringify(cfg));
    const human = await cli(['cloud', 'status']);
    expect(human.out).toContain('revoked');
    expect(human.out).toContain('cloud link');
    expect(JSON.parse((await cli(['cloud', 'status', '--json'])).out).revoked).toBe(true);
  });

  test('status with a broken cloud.json', async () => {
    mkdirSync(cloud, { recursive: true });
    writeFileSync(join(cloud, 'cloud.json'), '{ nope');
    const human = await cli(['cloud', 'status']);
    expect(human.code).toBe(0);
    expect(human.out).toContain('cloud.json is not valid JSON');
    const json = JSON.parse((await cli(['cloud', 'status', '--json'])).out);
    expect(json.linked).toBe(false);
    expect(json.problem).toContain('not valid JSON');
  });

  test('jobLoaded false when the scheduler does not know the job', async () => {
    const srv = fake();
    await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    writeFileSync(join(home, 'noprint'), '');
    expect(JSON.parse((await cli(['cloud', 'status', '--json'])).out).jobLoaded).toBe(false);
  });

  test('a symlinked path finds the repo linked by its real path', async () => {
    const srv = fake();
    await cli(['cloud', 'link', 'AAA-111'], { url: srv.url });
    const alias = join(base, 'alias');
    symlinkSync(repoA, alias);
    const json = JSON.parse((await cli(['--repo', alias, 'cloud', 'status', '--json'])).out);
    expect(json).toMatchObject({ linked: true, repoId: repoId(1) });
    expect(basename(alias)).toBe('alias');
    const unlinked = await cli(['--repo', alias, 'cloud', 'unlink'], { url: srv.url });
    expect(unlinked.code).toBe(0);
    expect(readConfig().repos).toEqual({});
  });
});
