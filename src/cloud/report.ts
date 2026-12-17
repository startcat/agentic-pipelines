// What a run tells the server while it happens. Two ways out, never in the run's way:
// - each change of a run in progress goes in a detached child (`pipelines cloud push-run`),
//   launched and forgotten, so a step never waits for the network;
// - the closed run goes in-process once the run and its notify are over, capped at 5 s:
//   the scheduler may kill a job's children when the job ends, and a failure has to
//   reach the server now, not with the next heartbeat.
import { join } from 'node:path';
import { loadPipeline, type RepoContext } from '../cli/context.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import type { Pipeline } from '../schema/pipeline.ts';
import { cloudRequest, tokenRejected } from './client.ts';
import { findLinkedRepo, markRepoRevoked, readCloudConfig, type CloudConfig, type CloudRepo } from './config.ts';
import { fingerprint, ledgerKey, readLedger, writeLedger } from './ledger.ts';
import { machineInfo } from './machine.ts';
import { toRunSummary } from './summary.ts';
import type { Machine } from './wire.ts';

type Env = Record<string, string | undefined>;

/** The cap for everything a run sends: no retries, the heartbeat catches up. */
export const RUN_TIMEOUT_MS = 5_000;

export const CLI_ENTRY = join(import.meta.dir, '..', 'cli', 'index.ts');

/** The part of `Bun.spawn` the observer uses; injectable so tests start nothing. */
export type SpawnFn = (
  cmd: string[],
  opts: { cwd: string; env: Env; stdio: ['ignore', 'ignore', 'ignore']; detached: true },
) => { unref(): void; exited: Promise<unknown> };

export type PushOptions = {
  env?: Env;
  request?: typeof cloudRequest;
  machine?: (env: Env) => Promise<Machine>;
  timeoutMs?: number;
};

export type PushResult = 'sent' | 'unchanged' | 'revoked' | 'offline' | 'unlinked';

/** This repo's entry if it is linked and not revoked; null otherwise, also with a broken cloud.json. */
function linkedRepo(root: string, env: Env): { config: CloudConfig; repo: CloudRepo } | null {
  const { config } = readCloudConfig(env);
  const found = config ? findLinkedRepo(config, root) : null;
  return config && found && !found.repo.revoked ? { config, repo: found.repo } : null;
}

/**
 * Sends one run as the contract's summary: `POST /v1/ingest` with
 * `panorama: null` and that run alone. Skipped if the server already has this
 * version; the ledger moves only on a 204; a rejected token marks the repo
 * revoked. Everything fits before `deadline` (epoch ms): the request gets
 * what the machine's details left, and nothing is sent past it. May throw
 * (machine, ledger): the callers swallow it.
 */
async function pushRun(
  root: string,
  record: RunRecord,
  pipeline: Pipeline | null,
  opts: PushOptions,
  deadline: number = Date.now() + (opts.timeoutMs ?? RUN_TIMEOUT_MS),
): Promise<PushResult> {
  const env = opts.env ?? process.env;
  const linked = linkedRepo(root, env);
  if (!linked) return 'unlinked';
  const { config, repo } = linked;
  const summary = toRunSummary(record, pipeline);
  const key = ledgerKey(summary);
  const print = fingerprint(summary);
  if (readLedger(repo.repoId, env)[key] === print) return 'unchanged';

  const machine = await (opts.machine ?? machineInfo)(env);
  const left = deadline - Date.now();
  if (left <= 0) return 'offline';
  const res = await (opts.request ?? cloudRequest)({
    server: config.server,
    method: 'POST',
    path: '/v1/ingest',
    token: repo.token,
    body: { schema: 1, machine, backfill: false, panorama: null, runs: [summary] },
    timeoutMs: left,
  });
  if (tokenRejected(res)) {
    markRepoRevoked(root, env, repo.token);
    return 'revoked';
  }
  if (res.kind !== 'ok' || res.status !== 204) return 'offline';
  // Read again: another sender of this repo (a child, the heartbeat) may have written meanwhile.
  const ledger = readLedger(repo.repoId, env);
  ledger[key] = print;
  writeLedger(repo.repoId, ledger, env);
  return 'sent';
}

/**
 * `pipelines cloud push-run`: the run as its `run.json` is right now. The
 * record is named by its folder, as the heartbeat does.
 */
export async function pushRunFromDisk(
  ctx: RepoContext,
  pipelineName: string,
  runId: string,
  opts: PushOptions = {},
): Promise<PushResult> {
  if (!linkedRepo(ctx.root, opts.env ?? process.env)) return 'unlinked';
  const record = await new RunStore(ctx.root).readRun(pipelineName, runId);
  if (!record) return 'offline';
  const pipeline = await loadPipeline(ctx, pipelineName).catch(() => null);
  return pushRun(ctx.root, { ...record, pipeline: pipelineName, id: runId }, pipeline, opts);
}

export type ObserverOptions = { env?: Env; spawn?: SpawnFn };

const bunSpawn: SpawnFn = (cmd, opts) => Bun.spawn(cmd, opts);

/**
 * The runner's `onRunChanged` for a linked repo, or `undefined` (no cloud.json,
 * a broken one, the repo not linked or revoked): then nothing changes at all.
 *
 * Each change of a run in progress launches `pipelines cloud push-run` detached
 * and forgets it. At most one child per run is alive: what changes meanwhile
 * goes in one more child when that one ends, which reads the run.json of that
 * moment. A closed run launches nothing, not even that one more child;
 * `reportRunFinal` sends it.
 */
export function cloudObserver(root: string, opts: ObserverOptions = {}): ((run: RunRecord) => void) | undefined {
  try {
    const env = opts.env ?? process.env;
    if (!linkedRepo(root, env)) return undefined;
    const spawn = opts.spawn ?? bunSpawn;
    const childEnv = { ...process.env, ...env };
    type State = { alive: boolean; pending: boolean; closed: boolean };
    const runs = new Map<string, State>();

    const launch = (pipeline: string, id: string, state: State): void => {
      // `--no-env-file` only stops the child loading the data repo's `.env` itself (its cwd): it still
      // inherits the parent's environment, which is `childEnv`.
      const child = spawn([process.execPath, '--no-env-file', 'run', CLI_ENTRY, '--repo', root, 'cloud', 'push-run', pipeline, id], {
        cwd: root,
        env: childEnv,
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
      });
      state.alive = true;
      child.unref();
      const ended = (): void => {
        state.alive = false;
        if (!state.pending || state.closed) return;
        state.pending = false;
        try {
          launch(pipeline, id, state);
        } catch {
          // the next change tries again
        }
      };
      child.exited.then(ended, ended).catch(() => {});
    };

    return (run) => {
      try {
        const key = `${run.pipeline}/${run.id}`;
        let state = runs.get(key);
        if (!state) {
          state = { alive: false, pending: false, closed: false };
          runs.set(key, state);
        }
        if (run.status !== 'running') {
          state.closed = true;
          state.pending = false;
          return;
        }
        if (state.closed) return;
        if (state.alive) {
          state.pending = true;
          return;
        }
        launch(run.pipeline, run.id, state);
      } catch {
        // never part of the run
      }
    };
  } catch {
    return undefined;
  }
}

export type FinalOptions = PushOptions & { pipeline?: Pipeline | null };

/**
 * Sends the closed run from this process, after the run and its notify: the
 * run is never delayed, only the process may live up to `timeoutMs` (5 s)
 * longer. One deadline covers it all (the machine's details, `scutil`
 * included, and the request), and nothing started here outlives it. Never
 * throws. Not linked: back at once, having read only cloud.json.
 */
export async function reportRunFinal(root: string, run: RunRecord, opts: FinalOptions = {}): Promise<void> {
  try {
    if (!linkedRepo(root, opts.env ?? process.env)) return;
    const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    const send = pushRun(root, run, opts.pipeline ?? null, opts, deadline).then(
      () => undefined,
      () => undefined,
    );
    await Promise.race([send, cap]);
    clearTimeout(timer);
  } catch {
    // never part of the run
  }
}
