import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { schedulerFor } from '../install/backend.ts';
import { ENGINE_VERSION } from '../version.ts';
import { readCloudConfig } from './config.ts';
import type { Machine } from './wire.ts';

export type { Machine };

/** By its absolute path: a `scutil` earlier on PATH is not the system's. */
export const SCUTIL_BIN = '/usr/sbin/scutil';

/** How long `scutil` may take; past it the name is the host name. */
export const SCUTIL_TIMEOUT_MS = 1_500;

/**
 * `scutil --get ComputerName`, given up after `timeoutMs`. Then its process
 * group is killed and the read of its output cancelled: a hung `scutil`, or a
 * child of it that keeps the pipe open, never keeps this process alive.
 */
export async function scutilComputerName(bin: string = SCUTIL_BIN, timeoutMs: number = SCUTIL_TIMEOUT_MS): Promise<string> {
  // Its own process group, so the kill reaches whatever it started.
  const proc = Bun.spawn([bin, '--get', 'ComputerName'], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    detached: true,
  });
  const reader = proc.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        // Never -0: that would be this process's own group.
        if (proc.pid > 0) process.kill(-proc.pid, 'SIGKILL');
        else proc.kill('SIGKILL');
      } catch {
        proc.kill('SIGKILL');
      }
      proc.unref();
      reader.cancel().catch(() => {});
      reject(new Error('scutil timed out'));
    }, timeoutMs);
  });
  const read = (async () => {
    const decoder = new TextDecoder();
    let out = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    if ((await proc.exited) !== 0) throw new Error('scutil failed');
    return out + decoder.decode();
  })();
  try {
    return await Promise.race([read, timedOut]);
  } finally {
    clearTimeout(timer);
    read.catch(() => {});
  }
}

/**
 * This machine's identity. The id is the one in `cloud.json`; with no config
 * yet a fresh UUID is returned and not stored (joining a repo stores it).
 * `runScutil` is injectable so tests do not depend on the host;
 * `PIPELINES_SCUTIL_BIN` is the same seam for a whole process, honoured only
 * when `NODE_ENV` is `test`: a `.env` in a data repo must not choose which
 * program the connector runs.
 */
export async function machineInfo(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  runScutil: () => Promise<string> = () => scutilComputerName((env.NODE_ENV === 'test' && env.PIPELINES_SCUTIL_BIN) || SCUTIL_BIN),
): Promise<Machine> {
  let name = hostname();
  if (platform === 'darwin') {
    try {
      const fromScutil = (await runScutil()).trim();
      if (fromScutil) name = fromScutil;
    } catch {
      // falls back to os.hostname()
    }
  }
  let scheduler: Machine['scheduler'];
  try {
    scheduler = schedulerFor(platform, env).kind;
  } catch {
    scheduler = '—';
  }
  return {
    id: readCloudConfig(env).config?.machineId ?? randomUUID(),
    name,
    os: platform === 'darwin' ? 'macos' : 'linux',
    scheduler,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    engineVersion: ENGINE_VERSION,
  };
}
