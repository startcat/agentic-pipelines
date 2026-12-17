import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type CloudRepo = {
  repoId: string;
  token: string;
  linkedAt: string;
  revoked?: boolean;
  /** The account's visible name, as the server gave it at link time; absent in files from before it was kept. */
  accountName?: string | null;
};

export type CloudConfig = {
  machineId: string;
  server: string;
  /** Keyed by the repo's absolute path. */
  repos: Record<string, CloudRepo>;
};

type Env = Record<string, string | undefined>;

const FILE = 'cloud.json';

/**
 * Where `cloud.json` lives: `PIPELINES_CLOUD_DIR` if set; otherwise
 * `~/Library/Application Support/pipelines` on macOS and
 * `${XDG_CONFIG_HOME:-~/.config}/pipelines` elsewhere.
 */
export function cloudDir(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.PIPELINES_CLOUD_DIR) return env.PIPELINES_CLOUD_DIR;
  const home = env.HOME || homedir();
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'pipelines');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'pipelines');
}

function isRepo(v: unknown): v is CloudRepo {
  const r = v as CloudRepo;
  return (
    typeof r === 'object' &&
    r !== null &&
    typeof r.repoId === 'string' &&
    typeof r.token === 'string' &&
    typeof r.linkedAt === 'string' &&
    (r.revoked === undefined || typeof r.revoked === 'boolean') &&
    (r.accountName === undefined || r.accountName === null || typeof r.accountName === 'string')
  );
}

function isConfig(v: unknown): v is CloudConfig {
  const c = v as CloudConfig;
  return (
    typeof c === 'object' &&
    c !== null &&
    typeof c.machineId === 'string' &&
    typeof c.server === 'string' &&
    typeof c.repos === 'object' &&
    c.repos !== null &&
    Object.values(c.repos).every(isRepo)
  );
}

/** Never throws: a missing file is `{null, null}`, a broken one is `{null, problem}`. */
export function readCloudConfig(env: Env = process.env): { config: CloudConfig | null; problem: string | null } {
  const path = join(cloudDir(env), FILE);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { config: null, problem: null };
    return { config: null, problem: `Cannot read ${path}: ${(err as Error).message}` };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isConfig(parsed)) return { config: parsed, problem: null };
    return { config: null, problem: `${path} does not have the expected shape.` };
  } catch {
    return { config: null, problem: `${path} is not valid JSON.` };
  }
}

/** Folder 700, file 600, atomic (temp file + rename), as `RunStore.persist`. */
export function writeCloudConfig(config: CloudConfig, env: Env = process.env): void {
  const dir = cloudDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const target = join(dir, FILE);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean up
    }
    throw err;
  }
}

/** The real path of `p`, or its plain resolved path if it cannot be resolved (a folder that is gone). */
export function realRoot(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * The entry of the repo at `root`, found by real path: a launchd job may pass
 * `--repo` through a symlink the link command did not use. Returns the key it
 * is stored under, so a caller can patch or delete it.
 */
export function findLinkedRepo(config: CloudConfig, root: string): { key: string; repo: CloudRepo } | null {
  const wanted = realRoot(root);
  for (const [key, repo] of Object.entries(config.repos)) {
    if (key === wanted || realRoot(key) === wanted) return { key, repo };
  }
  return null;
}

/**
 * Marks one repo revoked, reading `cloud.json` again first: a `link` or an
 * `unlink` that ran since the caller read it is kept, only this repo changes.
 * With `rejectedToken`, only if the stored token is still that one: a re-link
 * between the 401 and this call survives. With no file, a broken one or the
 * repo no longer in it, nothing is written.
 */
export function markRepoRevoked(root: string, env: Env = process.env, rejectedToken?: string): void {
  const { config } = readCloudConfig(env);
  const found = config ? findLinkedRepo(config, root) : null;
  if (!config || !found) return;
  if (rejectedToken !== undefined && found.repo.token !== rejectedToken) return;
  writeCloudConfig({ ...config, repos: { ...config.repos, [found.key]: { ...found.repo, revoked: true } } }, env);
}
