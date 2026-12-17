import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cloudDir } from './config.ts';
import type { RunSummary } from './wire.ts';

/** What was already sent for one repo: `pipeline/runId` → fingerprint of the version the server has. */
export type Ledger = Record<string, string>;

type Env = Record<string, string | undefined>;

const DAY_MS = 86_400_000;
const FINISHED: ReadonlySet<string> = new Set(['success', 'failed', 'skipped']);

export const ledgerKey = (s: Pick<RunSummary, 'pipeline' | 'id'>): string => `${s.pipeline}/${s.id}`;

/** Status, `finishedAt` and the number of finished steps: what changes while a run goes on. */
export function fingerprint(s: RunSummary): string {
  const done = s.steps.filter((step) => FINISHED.has(step.status)).length;
  return `${s.status}|${s.finishedAt ?? ''}|${done}`;
}

/** The runs of the last `sinceDays` days the server does not have yet (or has in another state). Newest first. */
export function pendingRuns(all: RunSummary[], ledger: Ledger, sinceDays = 90, now: Date = new Date()): RunSummary[] {
  const since = now.getTime() - sinceDays * DAY_MS;
  return all
    .filter((s) => {
      const started = Date.parse(s.startedAt);
      return !Number.isNaN(started) && started >= since && ledger[ledgerKey(s)] !== fingerprint(s);
    })
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
}

const ledgerPath = (repoId: string, env: Env): string => join(cloudDir(env), 'sent', `${repoId}.json`);

/** Never throws: a missing or broken file is an empty ledger (everything is sent again, which is idempotent). */
export function readLedger(repoId: string, env: Env = process.env): Ledger {
  try {
    const parsed: unknown = JSON.parse(readFileSync(ledgerPath(repoId, env), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Ledger = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/** Folders 700, file 600, atomic (temp file + rename). */
export function writeLedger(repoId: string, ledger: Ledger, env: Env = process.env): void {
  const dir = join(cloudDir(env), 'sent');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const target = ledgerPath(repoId, env);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(ledger)}\n`, { encoding: 'utf8', mode: 0o600 });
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

/**
 * Forgets what was sent for one repo (`cloud unlink`). Never throws; an id
 * that is not a plain name is left alone, so it can never point outside `sent/`.
 */
export function deleteLedger(repoId: string, env: Env = process.env): void {
  if (!/^[\w-]+$/.test(repoId)) return;
  try {
    unlinkSync(ledgerPath(repoId, env));
  } catch {
    // never written, or already gone
  }
}
