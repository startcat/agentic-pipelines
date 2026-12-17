import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cloudDir, findLinkedRepo, markRepoRevoked, readCloudConfig, writeCloudConfig, type CloudConfig } from '../../src/cloud/config.ts';

const dirs: string[] = [];
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), 'cloud-config-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const CONFIG: CloudConfig = {
  machineId: '3f1c2a64-7d1e-4b8a-9c55-0a1b2c3d4e5f',
  server: 'https://cloud.example.test',
  repos: { '/work/repo': { repoId: 'r-1', token: 'pmt_x', linkedAt: '2026-12-17T10:00:00.000Z' } },
};

describe('cloudDir', () => {
  test('macOS', () => {
    expect(cloudDir({ HOME: '/home/u' }, 'darwin')).toBe('/home/u/Library/Application Support/pipelines');
  });
  test('Linux without XDG_CONFIG_HOME', () => {
    expect(cloudDir({ HOME: '/home/u' }, 'linux')).toBe('/home/u/.config/pipelines');
  });
  test('Linux with XDG_CONFIG_HOME', () => {
    expect(cloudDir({ HOME: '/home/u', XDG_CONFIG_HOME: '/xdg' }, 'linux')).toBe('/xdg/pipelines');
  });
  test('PIPELINES_CLOUD_DIR wins', () => {
    expect(cloudDir({ HOME: '/home/u', PIPELINES_CLOUD_DIR: '/custom' }, 'darwin')).toBe('/custom');
  });
});

describe('cloud.json', () => {
  test('write then read round-trips', () => {
    const env = { PIPELINES_CLOUD_DIR: join(temp(), 'pipelines') };
    writeCloudConfig(CONFIG, env);
    expect(readCloudConfig(env)).toEqual({ config: CONFIG, problem: null });
  });

  test('permissions are 700 on the folder and 600 on the file', () => {
    const dir = join(temp(), 'pipelines');
    writeCloudConfig(CONFIG, { PIPELINES_CLOUD_DIR: dir });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'cloud.json')).mode & 0o777).toBe(0o600);
  });

  test('a missing file is not a problem', () => {
    expect(readCloudConfig({ PIPELINES_CLOUD_DIR: join(temp(), 'none') })).toEqual({ config: null, problem: null });
  });

  test('broken JSON reports a problem without throwing', () => {
    const dir = temp();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cloud.json'), '{ not json');
    const out = readCloudConfig({ PIPELINES_CLOUD_DIR: dir });
    expect(out.config).toBeNull();
    expect(out.problem).toMatch(/cloud\.json/);
  });

  test('the account name is optional: a file written before it existed still reads, and null is fine', () => {
    const dir = temp();
    const env = { PIPELINES_CLOUD_DIR: dir };
    // CONFIG has no accountName, as a cloud.json from an earlier engine.
    writeFileSync(join(dir, 'cloud.json'), JSON.stringify(CONFIG));
    expect(readCloudConfig(env).config).toEqual(CONFIG);
    const named: CloudConfig = { ...CONFIG, repos: { '/a': { ...CONFIG.repos['/work/repo']!, accountName: 'Acme' }, '/b': { ...CONFIG.repos['/work/repo']!, accountName: null } } };
    writeCloudConfig(named, env);
    expect(readCloudConfig(env)).toEqual({ config: named, problem: null });
    writeFileSync(join(dir, 'cloud.json'), JSON.stringify({ ...CONFIG, repos: { '/a': { ...CONFIG.repos['/work/repo']!, accountName: 7 } } }));
    expect(readCloudConfig(env).config).toBeNull();
  });

  test('valid JSON of the wrong shape reports a problem', () => {
    const dir = temp();
    writeFileSync(join(dir, 'cloud.json'), '{"machineId": 3}');
    const out = readCloudConfig({ PIPELINES_CLOUD_DIR: dir });
    expect(out.config).toBeNull();
    expect(out.problem).toMatch(/cloud\.json/);
  });
});

describe('markRepoRevoked', () => {
  test('revoking patches only that repo', () => {
    const env = { PIPELINES_CLOUD_DIR: join(temp(), 'pipelines') };
    const a = { repoId: 'r-a', token: 'pmt_a', linkedAt: '2026-12-17T10:00:00.000Z' };
    const b = { repoId: 'r-b', token: 'pmt_b', linkedAt: '2026-12-17T10:00:00.000Z' };
    writeCloudConfig({ ...CONFIG, repos: { '/work/a': a, '/work/b': b } }, env);
    // What a sender read before its request went out...
    const before = readCloudConfig(env).config!;
    // ...and what changed on disk meanwhile: another repo linked, b linked again.
    const c = { repoId: 'r-c', token: 'pmt_c', linkedAt: '2026-12-17T11:00:00.000Z' };
    const b2 = { ...b, token: 'pmt_b2', linkedAt: '2026-12-17T11:00:00.000Z' };
    writeCloudConfig({ ...before, repos: { '/work/a': a, '/work/b': b2, '/work/c': c } }, env);

    markRepoRevoked('/work/a', env);

    expect(readCloudConfig(env).config!.repos).toEqual({
      '/work/a': { ...a, revoked: true },
      '/work/b': b2,
      '/work/c': c,
    });
  });

  test('a repo no longer in cloud.json (unlinked meanwhile) is left out', () => {
    const env = { PIPELINES_CLOUD_DIR: join(temp(), 'pipelines') };
    writeCloudConfig(CONFIG, env);
    markRepoRevoked('/work/gone', env);
    expect(readCloudConfig(env).config).toEqual(CONFIG);
  });

  test('with no cloud.json, or a broken one, it writes nothing', () => {
    const none = { PIPELINES_CLOUD_DIR: join(temp(), 'none') };
    markRepoRevoked('/work/repo', none);
    expect(readCloudConfig(none)).toEqual({ config: null, problem: null });
    const dir = temp();
    writeFileSync(join(dir, 'cloud.json'), '{ not json');
    markRepoRevoked('/work/repo', { PIPELINES_CLOUD_DIR: dir });
    expect(readCloudConfig({ PIPELINES_CLOUD_DIR: dir }).config).toBeNull();
  });
});

describe('findLinkedRepo', () => {
  test('a symlinked path finds the repo stored by its real path, and the other way round', () => {
    const base = realpathSync(temp());
    const real = join(base, 'real');
    const link = join(base, 'link');
    mkdirSync(real);
    symlinkSync(real, link);
    const repo = { repoId: 'r-1', token: 'pmt_x', linkedAt: '2026-12-17T10:00:00.000Z' };
    const byReal: CloudConfig = { ...CONFIG, repos: { [real]: repo } };
    expect(findLinkedRepo(byReal, link)).toEqual({ key: real, repo });
    expect(findLinkedRepo(byReal, real)).toEqual({ key: real, repo });
    const byLink: CloudConfig = { ...CONFIG, repos: { [link]: repo } };
    expect(findLinkedRepo(byLink, real)).toEqual({ key: link, repo });
    expect(findLinkedRepo(byReal, join(base, 'other'))).toBeNull();
  });

  test('a folder that is gone is matched by its plain path', () => {
    expect(findLinkedRepo(CONFIG, '/work/repo')?.key).toBe('/work/repo');
  });
});

describe('markRepoRevoked with the rejected token', () => {
  test('a re-link between the 401 and the mark survives', () => {
    const env = { PIPELINES_CLOUD_DIR: join(temp(), 'pipelines') };
    const relinked = { repoId: 'r-1', token: 'pmt_new', linkedAt: '2026-12-17T11:00:00.000Z' };
    writeCloudConfig({ ...CONFIG, repos: { '/work/repo': relinked } }, env);
    markRepoRevoked('/work/repo', env, 'pmt_x');
    expect(readCloudConfig(env).config!.repos['/work/repo']).toEqual(relinked);
    markRepoRevoked('/work/repo', env, 'pmt_new');
    expect(readCloudConfig(env).config!.repos['/work/repo']!.revoked).toBe(true);
  });

  test('revoking through a symlink patches the stored key', () => {
    const base = realpathSync(temp());
    const real = join(base, 'real');
    mkdirSync(real);
    symlinkSync(real, join(base, 'link'));
    const env = { PIPELINES_CLOUD_DIR: join(base, 'cloud') };
    writeCloudConfig({ ...CONFIG, repos: { [real]: CONFIG.repos['/work/repo']! } }, env);
    markRepoRevoked(join(base, 'link'), env);
    expect(readCloudConfig(env).config!.repos[real]!.revoked).toBe(true);
  });
});
