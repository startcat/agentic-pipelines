import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { foreignJobsMentioning } from '../../src/install/common.ts';
import {
  CLOUD_JOB_LABEL,
  installCloudJob,
  renderCloudPlist,
  renderCloudUnits,
  uninstallCloudJob,
} from '../../src/cloud/job.ts';

const INPUT = { bunPath: '/opt/bun', cliEntry: '/opt/pipelines/src/cli/index.ts', home: '/home/u', path: '/usr/bin:/bin' };
const CLI = join(import.meta.dir, '..', '..', 'src', 'cli', 'index.ts');

let home: string;
let logFile: string;
const saved: Record<string, string | undefined> = {};

function fakeBin(name: string): string {
  const path = join(home, name);
  writeFileSync(path, `#!/bin/sh\necho "$@" >> ${logFile}\nexit 0\n`);
  chmodSync(path, 0o755);
  return path;
}

function calls(): string[] {
  return existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n') : [];
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ap-cloudjob-'));
  logFile = join(home, 'calls.log');
  for (const k of ['PIPELINES_LAUNCHCTL_BIN', 'PIPELINES_SYSTEMCTL_BIN']) saved[k] = process.env[k];
  process.env.PIPELINES_LAUNCHCTL_BIN = fakeBin('fake-launchctl');
  process.env.PIPELINES_SYSTEMCTL_BIN = fakeBin('fake-systemctl');
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

const mac = () => ({ HOME: home, PIPELINES_SCHEDULER: 'launchd' });
const linux = () => ({ HOME: home, PIPELINES_SCHEDULER: 'systemd' });

describe('renderCloudPlist', () => {
  test('the plist has StartInterval 600 and RunAtLoad', () => {
    const xml = renderCloudPlist(INPUT);
    expect(xml).toContain('<string>cat.start.pipelines-cloud</string>');
    expect(xml).toMatch(/<key>StartInterval<\/key>\s*<integer>600<\/integer>/);
    expect(xml).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    const args = ['/opt/bun', 'run', INPUT.cliEntry, 'cloud', 'heartbeat'];
    expect(xml).toContain(args.map((a) => `<string>${a}</string>`).join('\n\t\t'));
    expect(xml).toMatch(/<key>PATH<\/key>\s*<string>\/usr\/bin:\/bin<\/string>/);
    expect(xml).toMatch(/<key>HOME<\/key>\s*<string>\/home\/u<\/string>/);
    expect(xml).toContain('/home/u/Library/Logs/pipelines-cloud.log');
  });
});

describe('renderCloudUnits', () => {
  test('the units use OnUnitActiveSec of 10 minutes', () => {
    const { service, timer } = renderCloudUnits(INPUT);
    expect(service).toContain('Type=oneshot');
    expect(service).toContain('ExecStart="/opt/bun" "run" "/opt/pipelines/src/cli/index.ts" "cloud" "heartbeat"');
    expect(service).toContain('pipelines-cloud.log');
    expect(timer).toContain('OnBootSec=2min');
    expect(timer).toContain('OnUnitActiveSec=10min');
    expect(timer).toContain(`Unit=${CLOUD_JOB_LABEL}.service`);
    expect(timer).toContain('WantedBy=timers.target');
  });
});

describe('installCloudJob / uninstallCloudJob', () => {
  test('installing twice does not duplicate (launchd)', async () => {
    await installCloudJob({ env: mac(), platform: 'darwin' });
    await installCloudJob({ env: mac(), platform: 'darwin' });
    const dir = join(home, 'Library', 'LaunchAgents');
    expect(readdirSync(dir)).toEqual([`${CLOUD_JOB_LABEL}.plist`]);
    expect(statSync(join(dir, `${CLOUD_JOB_LABEL}.plist`)).mode & 0o777).toBe(0o644);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const c = calls();
    expect(c.filter((l) => l.startsWith('bootout'))).toHaveLength(2);
    expect(c.filter((l) => l.startsWith('bootstrap'))).toHaveLength(2);
    expect(c[0]!.startsWith('bootout')).toBe(true);
    expect(c[1]!.startsWith('bootstrap')).toBe(true);
  });

  test('installing twice does not duplicate (systemd)', async () => {
    await installCloudJob({ env: linux(), platform: 'linux' });
    await installCloudJob({ env: linux(), platform: 'linux' });
    const dir = join(home, '.config', 'systemd', 'user');
    expect(readdirSync(dir).sort()).toEqual([`${CLOUD_JOB_LABEL}.service`, `${CLOUD_JOB_LABEL}.timer`]);
    expect(existsSync(join(home, '.local', 'state', 'pipelines', 'logs'))).toBe(true);
    expect(calls().filter((l) => l.includes('enable --now'))).toHaveLength(2);
  });

  test('a bootstrap failure throws an error with the reason', async () => {
    const bad = join(home, 'bad-launchctl');
    writeFileSync(bad, '#!/bin/sh\nif [ "$1" = "bootstrap" ]; then echo boom >&2; exit 5; fi\nexit 0\n');
    chmodSync(bad, 0o755);
    process.env.PIPELINES_LAUNCHCTL_BIN = bad;
    await expect(installCloudJob({ env: mac(), platform: 'darwin' })).rejects.toThrow(/boom/);
  });

  test('uninstalling without installing does not fail', async () => {
    await uninstallCloudJob({ env: mac(), platform: 'darwin' });
    await uninstallCloudJob({ env: linux(), platform: 'linux' });
  });

  test('uninstalling removes the files', async () => {
    await installCloudJob({ env: mac(), platform: 'darwin' });
    await uninstallCloudJob({ env: mac(), platform: 'darwin' });
    expect(readdirSync(join(home, 'Library', 'LaunchAgents'))).toEqual([]);
    await installCloudJob({ env: linux(), platform: 'linux' });
    await uninstallCloudJob({ env: linux(), platform: 'linux' });
    expect(readdirSync(join(home, '.config', 'systemd', 'user'))).toEqual([]);
  });
});

describe('coexistence with the pipelines', () => {
  test('the cloud job is not a foreign job for the collision warning', async () => {
    for (const [env, platform, dir] of [
      [mac(), 'darwin', join('Library', 'LaunchAgents')],
      [linux(), 'linux', join('.config', 'systemd', 'user')],
    ] as const) {
      await installCloudJob({ env, platform });
      // The scan's input, read from the fake user dir (the backends' own
      // `readUserJobs` reads the real home on launchd, so it is not used here).
      const base = join(home, dir);
      const jobs = readdirSync(base)
        .filter((f) => f.endsWith('.plist') || f.endsWith('.service'))
        .map((f) => ({ label: f.replace(/\.(plist|service)$/, ''), contents: readFileSync(join(base, f), 'utf8') }));
      expect(jobs.map((j) => j.label)).toEqual([CLOUD_JOB_LABEL]);
      expect(jobs[0]!.contents).toContain(home);
      // A pipeline whose path params are HOME, the engine repo and the logs dir.
      const params = [home, join(import.meta.dir, '..', '..'), join(home, 'Library', 'Logs')];
      expect(foreignJobsMentioning(params, jobs, 'cat.start.pipelines.demo')).toEqual([]);
    }
  });


  test('pipelines status does not see it as a pipeline', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ap-cloudjob-repo-'));
    try {
      writeFileSync(join(root, 'pipelines.yaml'), 'channels: {}\n');
      mkdirSync(join(root, 'pipelines', 'ok'), { recursive: true });
      writeFileSync(
        join(root, 'pipelines', 'ok', 'pipeline.yaml'),
        'name: ok\ndescription: d\nversion: 1\nsteps:\n  - id: a\n    type: shell\n    run: "true"\n',
      );
      const status = async () => {
        const proc = Bun.spawn(['bun', CLI, 'status', '--json'], {
          cwd: root,
          env: { ...process.env, HOME: home, PIPELINES_SCHEDULER: 'launchd' },
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const out = await new Response(proc.stdout).text();
        await proc.exited;
        return JSON.parse(out) as { pipelines: { name: string }[] };
      };
      const before = await status();
      await installCloudJob({ env: mac(), platform: 'darwin' });
      const after = await status();
      expect(after.pipelines).toEqual(before.pipelines);
      expect(after.pipelines.map((p) => p.name)).toEqual(['ok']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
