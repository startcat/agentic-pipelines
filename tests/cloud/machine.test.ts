import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeCloudConfig } from '../../src/cloud/config.ts';
import { machineInfo, SCUTIL_BIN, SCUTIL_TIMEOUT_MS, scutilComputerName } from '../../src/cloud/machine.ts';
import { ENGINE_VERSION } from '../../src/version.ts';

const dirs: string[] = [];
function envWithId(id: string): Record<string, string> {
  const d = mkdtempSync(join(tmpdir(), 'cloud-machine-'));
  dirs.push(d);
  const env = { PIPELINES_CLOUD_DIR: d, HOME: d };
  writeCloudConfig({ machineId: id, server: 'https://cloud.example.test', repos: {} }, env);
  return env;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ENGINE_VERSION', () => {
  test('looks like a version', () => {
    expect(ENGINE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('machineInfo', () => {
  test('Linux uses os.hostname() and systemd', async () => {
    const m = await machineInfo(envWithId('id-1'), 'linux');
    expect(m).toEqual({
      id: 'id-1',
      name: hostname(),
      os: 'linux',
      scheduler: 'systemd',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      engineVersion: ENGINE_VERSION,
    });
  });

  test('macOS uses the scutil output', async () => {
    const m = await machineInfo(envWithId('id-2'), 'darwin', async () => 'Mac de Prueba\n');
    expect(m.name).toBe('Mac de Prueba');
    expect(m.os).toBe('macos');
    expect(m.scheduler).toBe('launchd');
  });

  test('macOS falls back to os.hostname() when scutil fails or is empty', async () => {
    const failing = await machineInfo(envWithId('id-3'), 'darwin', async () => {
      throw new Error('no scutil');
    });
    expect(failing.name).toBe(hostname());
    const empty = await machineInfo(envWithId('id-4'), 'darwin', async () => '  \n');
    expect(empty.name).toBe(hostname());
  });

  test('without cloud.json the id is still a UUID', async () => {
    const d = mkdtempSync(join(tmpdir(), 'cloud-machine-'));
    dirs.push(d);
    const m = await machineInfo({ PIPELINES_CLOUD_DIR: join(d, 'x') }, 'linux');
    expect(m.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

/** A fake `scutil` in its own temp folder: `body` is the shell script after the shebang. */
function fakeScutil(body: string): string {
  const d = mkdtempSync(join(tmpdir(), 'cloud-scutil-'));
  dirs.push(d);
  const bin = join(d, 'scutil');
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('scutilComputerName', () => {
  test('the real one is called by its absolute path, never looked up on PATH', () => {
    expect(SCUTIL_BIN).toBe('/usr/sbin/scutil');
    expect(SCUTIL_TIMEOUT_MS).toBeLessThanOrEqual(1500);
  });

  test('gives what it prints', async () => {
    expect(await scutilComputerName(fakeScutil('echo "Mac de Prueba"'))).toBe('Mac de Prueba\n');
  });

  test('a scutil that hangs is killed and the call gives up in time', async () => {
    const started = Date.now();
    // `sleep` without `exec`: killing the shell leaves the sleep holding the pipe.
    await expect(scutilComputerName(fakeScutil('sleep 20\necho late'), 200)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test('machineInfo falls back to the host name when scutil hangs, and honours PIPELINES_SCUTIL_BIN', async () => {
    const env = { ...envWithId('id-5'), NODE_ENV: 'test', PIPELINES_SCUTIL_BIN: fakeScutil('sleep 20') };
    const started = Date.now();
    const m = await machineInfo(env, 'darwin');
    expect(m.name).toBe(hostname());
    expect(Date.now() - started).toBeLessThan(SCUTIL_TIMEOUT_MS + 1000);
    const named = await machineInfo({ ...env, PIPELINES_SCUTIL_BIN: fakeScutil('echo Fake') }, 'darwin');
    expect(named.name).toBe('Fake');
  });

  test('PIPELINES_SCUTIL_BIN is ignored when NODE_ENV is not test', async () => {
    const env = { ...envWithId('id-6'), NODE_ENV: 'production', PIPELINES_SCUTIL_BIN: fakeScutil('echo Planted') };
    const m = await machineInfo(env, 'darwin');
    expect(m.name).not.toBe('Planted');
    const none = await machineInfo({ ...env, NODE_ENV: undefined }, 'darwin');
    expect(none.name).not.toBe('Planted');
  });
});
