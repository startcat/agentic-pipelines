import { buildStatusJson } from '../cli/commands/status.ts';
import { loadPipeline, listPipelineNames, loadRepoContext, type RepoContext } from '../cli/context.ts';
import { RunStore } from '../runs/store.ts';
import { readRuns, type FactsSource } from '../web/collect.ts';
import { collectJobFacts } from '../web/facts.ts';
import { cloudRequest, tokenRejected, type CloudResult } from './client.ts';
import { markRepoRevoked, type CloudConfig, type CloudRepo } from './config.ts';
import { ledgerKey, fingerprint, pendingRuns, readLedger, writeLedger } from './ledger.ts';
import { machineInfo } from './machine.ts';
import { toPanorama, toRunSummary } from './summary.ts';
import type { Panorama, RunSummary } from './wire.ts';

export const BATCH = 200;
/** The contract takes 1 MiB per body; a batch stays well under it. */
export const MAX_BODY_BYTES = 900 * 1024;
const TIMEOUT_MS = 15_000;
const WINDOW_DAYS = 90;
const DAY_MS = 86_400_000;

export type HeartbeatOptions = {
  now: Date;
  backfill: boolean;
  request?: typeof cloudRequest;
  /** Where the job facts come from; tests pass a fake so no scheduler is queried. */
  facts?: FactsSource;
  env?: Record<string, string | undefined>;
};

export type HeartbeatResult = {
  outcome: 'sent' | 'revoked' | 'offline' | 'skipped' | 'rejected';
  /** With `rejected`: the code (and field) the server gave for the first batch it refused. */
  error?: string;
  field?: string;
  /** Runs left out because their `run.json` could not be read or summarized. */
  unreadable: number;
  /** Pipelines left out because their name is over 200 characters (the server refuses the whole body otherwise). */
  longNames?: number;
};

/** The longest pipeline name Pipelines Cloud accepts. */
export const MAX_PIPELINE_NAME = 200;

/** The job's log line for one repo: `sent`, `rejected bad_request runs.0.steps (1 unreadable run skipped)`… */
export function describeHeartbeat(r: HeartbeatResult): string {
  const head = r.outcome === 'rejected' ? ['rejected', r.error, r.field].filter(Boolean).join(' ') : r.outcome;
  const notes: string[] = [];
  if (r.unreadable > 0) notes.push(`${r.unreadable} unreadable run${r.unreadable === 1 ? '' : 's'} skipped`);
  if (r.longNames) notes.push(`skipped pipeline${r.longNames === 1 ? '' : 's'} with a name over ${MAX_PIPELINE_NAME} characters`);
  return notes.length === 0 ? head : `${head} (${notes.join('; ')})`;
}

/**
 * The runs of the window as the contract's summary, named by their directory.
 * Older runs are not even summarized, and a run that cannot be read or
 * summarized is skipped and counted: one broken `run.json` costs its own run,
 * not the repo's signal of life.
 */
async function recentSummaries(ctx: RepoContext, since: number): Promise<{ summaries: RunSummary[]; unreadable: number }> {
  const store = new RunStore(ctx.root);
  const summaries: RunSummary[] = [];
  let unreadable = 0;
  for (const name of await listPipelineNames(ctx)) {
    if (name.length > MAX_PIPELINE_NAME) continue;
    const pipeline = await loadPipeline(ctx, name).catch(() => null);
    const { runs, ids, unreadable: broken } = await readRuns(ctx, store, name);
    unreadable += broken.length;
    runs.forEach((run, i) => {
      const started = typeof run.startedAt === 'string' ? Date.parse(run.startedAt) : Number.NaN;
      if (Number.isNaN(started)) {
        unreadable += 1;
        return;
      }
      if (started < since) return;
      try {
        summaries.push(toRunSummary({ ...run, pipeline: name, id: ids[i]! }, pipeline));
      } catch {
        unreadable += 1;
      }
    });
  }
  return { summaries, unreadable };
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * The runs in bodies of at most `maxRuns` runs and `maxBytes` bytes each,
 * `envelope(first)` being the size of a body with no runs (only the first one
 * carries the overview). Always at least one batch, empty if there are no runs:
 * the overview goes anyway. A run too big for any body goes alone in its own.
 */
export function splitBatches(
  runs: RunSummary[],
  envelope: (first: boolean) => number,
  maxBytes: number = MAX_BODY_BYTES,
  maxRuns: number = BATCH,
): RunSummary[][] {
  const out: RunSummary[][] = [];
  let current: RunSummary[] = [];
  let size = envelope(true);
  for (const run of runs) {
    const own = bytes(run);
    // A comma before every run but the first of its batch.
    if (current.length > 0 && (current.length >= maxRuns || size + 1 + own > maxBytes)) {
      out.push(current);
      current = [];
      size = envelope(false);
    }
    size += (current.length > 0 ? 1 : 0) + own;
    current.push(run);
  }
  out.push(current);
  return out;
}

/** A refusal of what was sent (bad field, too large…), not a server or a network that will be fine later. */
function refused(res: CloudResult): res is Extract<CloudResult, { kind: 'http' }> {
  return res.kind === 'http' && res.status >= 400 && res.status < 500 && ![401, 408, 429].includes(res.status);
}

/**
 * One repo's signal of life: the overview plus the runs the server lacks, in
 * batches of up to 200 runs and under 1 MiB (only the first carries the
 * overview). The ledger moves only on a 204. A batch the server refuses (a 4xx
 * other than 401, 408 and 429) is not marked sent. A refusal about one run
 * (field `runs.N…`) skips that batch, the overview goes again without its runs
 * and the next batches still go. A refusal about the overview (`panorama.…`)
 * sends the same runs again without it and carries on without it. Any other
 * refusal (`machine.…`, a schema error, no field), or the overview alone being
 * refused too, stops the repo for this cycle (at most 2 requests). Throws if the repo
 * cannot be read; the caller carries on with the next.
 */
export async function heartbeatRepo(
  root: string,
  repo: CloudRepo,
  cfg: CloudConfig,
  opts: HeartbeatOptions,
): Promise<HeartbeatResult> {
  if (repo.revoked) return { outcome: 'skipped', unreadable: 0 };
  const env = opts.env ?? process.env;
  const request = opts.request ?? cloudRequest;
  const ctx = await loadRepoContext(root);
  const fits = (name: string): boolean => name.length <= MAX_PIPELINE_NAME;
  const longNames = (await listPipelineNames(ctx)).filter((n) => !fits(n)).length;
  // The summary and the costs are computed from the kept pipelines only.
  const panorama: Panorama = toPanorama(await buildStatusJson(ctx, undefined, opts.now, opts.facts ?? collectJobFacts, fits));
  const since = opts.now.getTime() - WINDOW_DAYS * DAY_MS;
  const { summaries, unreadable } = await recentSummaries(ctx, since);
  const ledger = readLedger(repo.repoId, env);
  const pending = pendingRuns(summaries, ledger, WINDOW_DAYS, opts.now);
  const machine = await machineInfo(env);

  const body = (overview: Panorama | null, runs: RunSummary[]) => ({
    schema: 1,
    machine,
    backfill: opts.backfill,
    panorama: overview,
    runs,
  });
  const send = (overview: Panorama | null, runs: RunSummary[]) =>
    request({ server: cfg.server, method: 'POST', path: '/v1/ingest', token: repo.token, body: body(overview, runs), timeoutMs: TIMEOUT_MS });
  const revoked = (): HeartbeatResult => {
    markRepoRevoked(root, env, repo.token);
    return { outcome: 'revoked', unreadable, longNames };
  };

  const batches = splitBatches(pending, (first) => bytes(body(first ? panorama : null, [])));
  let rejected: { error: string; field?: string } | null = null;
  for (const [i, batch] of batches.entries()) {
    const overview = i === 0 ? panorama : null;
    let res = await send(overview, batch);
    let carried = overview;
    // Where a 204 lands: the runs of this batch are now the server's.
    const accepted = (): void => {
      for (const s of batch) ledger[ledgerKey(s)] = fingerprint(s);
      writeLedger(repo.repoId, ledger, env);
    };
    if (tokenRejected(res)) return revoked();
    if (res.kind === 'ok' && res.status === 204) {
      accepted();
      continue;
    }
    if (!refused(res)) return { outcome: 'offline', unreadable, longNames };
    rejected ??= { error: res.error, ...(res.field !== undefined ? { field: res.field } : {}) };
    if (carried !== null && batch.length > 0 && res.field?.startsWith('panorama.')) {
      // The overview is what the server refused: the runs go again without it.
      res = await send(null, batch);
      carried = null;
      if (tokenRejected(res)) return revoked();
      if (res.kind === 'ok' && res.status === 204) {
        accepted();
        continue;
      }
      if (!refused(res)) return { outcome: 'offline', unreadable, longNames };
    } else if (carried !== null && batch.length > 0) {
      // The overview still lands, without the runs the server refused.
      const again = await send(carried, []);
      if (tokenRejected(again)) return revoked();
      if (refused(again)) break;
    }
    // A refusal about one run (`runs.N...`) or about the overview skips this batch and
    // carries on; anything else (machine, schema, no field) means the server refuses
    // everything this repo sends: stop for this cycle instead of resending it all.
    const field = res.field ?? '';
    if (!field.startsWith('runs.') && !field.startsWith('panorama.')) break;
  }
  return rejected ? { outcome: 'rejected', ...rejected, unreadable, longNames } : { outcome: 'sent', unreadable, longNames };
}
