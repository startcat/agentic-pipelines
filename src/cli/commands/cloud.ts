import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { cloudRequest, plainHttpRemote } from '../../cloud/client.ts';
import { cloudDir, findLinkedRepo, readCloudConfig, realRoot, writeCloudConfig, type CloudConfig } from '../../cloud/config.ts';
import { describeHeartbeat, heartbeatRepo } from '../../cloud/heartbeat.ts';
import { CLOUD_JOB_LABEL, installCloudJob, uninstallCloudJob } from '../../cloud/job.ts';
import { deleteLedger } from '../../cloud/ledger.ts';
import { machineInfo } from '../../cloud/machine.ts';
import { pushRunFromDisk } from '../../cloud/report.ts';
import { repoName } from '../../cloud/summary.ts';
import { schedulerFor } from '../../install/backend.ts';
import { printJob } from '../../install/launchctl.ts';
import { systemctlUser } from '../../install/systemctl.ts';
import { loadRepoContext } from '../context.ts';
import { EXIT_FAILURE, getResolvedStartDir, withContext, writeStdout } from '../shared.ts';

const DEFAULT_SERVER = 'https://cloud.pipelines.start.cat';
/** The repo id names a file (`sent/<repoId>.json`): only a UUID is taken. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINK_TIMEOUT_MS = 15_000;
const UNLINK_TIMEOUT_MS = 5_000;

/** What the person reads for each answer of the link endpoint; the token never appears. */
const LINK_ERRORS: Record<string, string> = {
  code_unknown: "That code doesn't exist. Get a new one from the app.",
  code_expired: 'That code has expired or was already used.',
  not_entitled: "Your Pipelines Cloud subscription isn't active.",
  repo_limit: 'This account already has 25 repos linked.',
  too_many_attempts: 'Too many attempts. Wait 10 minutes.',
};

function fail(message: string): never {
  console.error(message);
  process.exit(EXIT_FAILURE);
}

/** `pipelines cloud link <code>`: the only step a person takes to join a repo. */
async function link(code: string): Promise<void> {
  await withContext(async (ctx) => {
    const { config: existing, problem } = readCloudConfig();
    // A broken file is not ours to overwrite: it may hold other repos' tokens.
    if (problem) fail(`${problem}\nFix or delete that file, then link again.`);
    const server = process.env.PIPELINES_CLOUD_URL || DEFAULT_SERVER;
    const root = realRoot(ctx.root);
    // One server per cloud.json: moving it would send the other repos' tokens to a
    // server that does not know them, and its token_unknown would revoke them.
    const old = existing ? findLinkedRepo(existing, root) : null;
    if (existing && existing.server !== server) {
      const others = Object.entries(existing.repos).filter(([key, repo]) => key !== old?.key && !repo.revoked);
      if (others.length > 0) {
        fail(`This machine is linked to ${existing.server}. Unlink its repos first, or use another PIPELINES_CLOUD_DIR.`);
      }
    }
    const machineId = existing?.machineId ?? randomUUID();
    if (plainHttpRemote(server)) {
      console.error(`warning: ${server} does not use HTTPS: the token and what is sent cross the network unencrypted.`);
    }
    // machineInfo reads the id from cloud.json, and this one is not stored yet.
    const machine = { ...(await machineInfo()), id: machineId };
    const name = repoName(root);

    const res = await cloudRequest({
      server,
      method: 'POST',
      path: '/v1/machines/link',
      body: { schema: 1, code: code.trim(), machine, repo: { name } },
      timeoutMs: LINK_TIMEOUT_MS,
    });
    if (res.kind === 'network') fail(`Can't reach ${server}.`);
    if (res.kind === 'http') {
      if (res.error === 'bad_request') fail(`The server rejected this machine's details (${res.field ?? 'unknown field'}).`);
      fail(LINK_ERRORS[res.error] ?? `Pipelines Cloud answered ${res.error}.`);
    }
    const body = res.body as { repoId?: unknown; token?: unknown; accountName?: unknown } | null;
    if (typeof body?.repoId !== 'string' || typeof body.token !== 'string') {
      fail('Pipelines Cloud sent an answer this engine does not understand.');
    }
    if (!UUID.test(body.repoId)) fail('Pipelines Cloud answered an invalid repo id.');

    // Shown in a terminal: no control characters from the server.
    const accountName =
      typeof body.accountName === 'string' ? body.accountName.replace(/\p{Cc}/gu, '').trim() || null : null;

    const repos = { ...(existing?.repos ?? {}) };
    if (old) delete repos[old.key];
    repos[root] = { repoId: body.repoId, token: body.token, linkedAt: new Date().toISOString(), accountName };
    const config: CloudConfig = { machineId, server, repos };
    writeCloudConfig(config);

    // The history first, marked backfill: installed earlier, the job's first heartbeat
    // (RunAtLoad, OnBootSec) could upload it at the same time without the mark.
    try {
      await heartbeatRepo(root, repos[root], config, { now: new Date(), backfill: true });
    } catch {
      // the job's first heartbeat sends it
    }
    await installCloudJob();
    await warnWithoutLinger();
    const account = accountName ? ` (${accountName})` : '';
    writeStdout(`Linked ${name} to Pipelines Cloud${account}. Heartbeat every 10 minutes.\n`);
  });
}

/** Without linger the user timer stops at logout and the machine looks offline. */
async function warnWithoutLinger(): Promise<void> {
  try {
    const backend = schedulerFor();
    if (backend.kind !== 'systemd') return;
    for (const check of (await backend.preInstallChecks()).filter((c) => !c.ok)) {
      console.error(`warning: ${check.name}: ${check.detail}${check.fix ? `\n  fix it with: ${check.fix}` : ''}`);
    }
  } catch {
    // a warning is never a reason to fail the link
  }
}

/**
 * `pipelines cloud unlink`: asks the server to forget the repo, then forgets it
 * here (its entry and its record of what was sent) whatever it answers. Exit 0
 * also when the server does not confirm: a warning says so.
 */
async function unlink(): Promise<void> {
  await withContext(async (ctx) => {
    const { config, problem } = readCloudConfig();
    if (problem) fail(`${problem}\nFix or delete that file first.`);
    const found = config ? findLinkedRepo(config, ctx.root) : null;
    if (!config || !found) {
      writeStdout(`${repoName(realRoot(ctx.root))} is not linked to Pipelines Cloud.\n`);
      return;
    }
    const res = await cloudRequest({
      server: config.server,
      method: 'DELETE',
      path: '/v1/repos/self',
      token: found.repo.token,
      timeoutMs: UNLINK_TIMEOUT_MS,
    });
    const repos = { ...config.repos };
    delete repos[found.key];
    writeCloudConfig({ ...config, repos });
    deleteLedger(found.repo.repoId);
    if (Object.keys(repos).length === 0) await uninstallCloudJob();
    const name = repoName(found.key);
    if (res.kind === 'network') {
      writeStdout(`Unlinked ${name} here. Couldn't reach Pipelines Cloud, so its data stays there until you delete it from the app.\n`);
    } else if (res.kind === 'http' && res.status !== 401 && res.status !== 404) {
      // 401 and 404: the server had already forgotten this token or repo.
      console.error(
        `warning: Pipelines Cloud didn't confirm it (${res.error}), so its data may stay there until you delete it from the app.`,
      );
      writeStdout(`Unlinked ${name} here.\n`);
    } else {
      writeStdout(`Unlinked ${name} from Pipelines Cloud.\n`);
    }
  });
}

async function jobLoaded(): Promise<boolean> {
  try {
    if (schedulerFor().kind === 'launchd') return (await printJob(CLOUD_JOB_LABEL)).code === 0;
    return (await systemctlUser(['is-active', `${CLOUD_JOB_LABEL}.timer`])).code === 0;
  } catch {
    return false;
  }
}

/** The date of the last good send: the ledger file is only written after a 204. */
function lastSentAt(repoId: string): string | null {
  try {
    return statSync(join(cloudDir(), 'sent', `${repoId}.json`)).mtime.toISOString();
  } catch {
    return null;
  }
}

async function status(json: boolean): Promise<void> {
  await withContext(async (ctx) => {
    const { config, problem } = readCloudConfig();
    const found = config ? findLinkedRepo(config, ctx.root) : null;
    const out = {
      linked: found !== null,
      accountName: found?.repo.accountName ?? null,
      server: config?.server ?? null,
      repoId: found?.repo.repoId ?? null,
      lastSentAt: found ? lastSentAt(found.repo.repoId) : null,
      revoked: found?.repo.revoked === true,
      jobLoaded: await jobLoaded(),
      problem,
    };
    if (json) {
      writeStdout(`${JSON.stringify(out, null, 2)}\n`);
      return;
    }
    const lines: string[] = [];
    if (problem) lines.push(`Problem: ${problem}`);
    lines.push(`Linked: ${out.linked ? 'yes' : 'no'}`);
    if (out.linked) {
      lines.push(
        `Account: ${out.accountName ?? 'unknown'}`,
        `Server: ${out.server}`,
        `Repo id: ${out.repoId}`,
        `Last good send: ${out.lastSentAt ?? 'never'}`,
      );
      if (out.revoked) lines.push('Revoked: yes. The server revoked this repo. Run `pipelines cloud link <code>` again.');
    }
    lines.push(`Job: ${out.jobLoaded ? 'loaded' : 'not loaded'}`);
    writeStdout(`${lines.join('\n')}\n`);
  });
}

/**
 * `pipelines cloud heartbeat`: one line per repo on stderr, and exit 0 always:
 * a failing signal of life must never fail the job that launches it.
 */
async function heartbeat(backfill: boolean): Promise<void> {
  const { config, problem } = readCloudConfig();
  if (problem) console.error(`cloud: ${problem}`);
  if (!config) return;
  for (const [root, repo] of Object.entries(config.repos)) {
    const name = repoName(root);
    try {
      const result = await heartbeatRepo(root, repo, config, { now: new Date(), backfill });
      console.error(`cloud: ${name}: ${describeHeartbeat(result)}`);
    } catch (err) {
      console.error(`cloud: ${name}: error: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
  }
}

export function registerCloud(program: Command): void {
  const cloud = program.command('cloud').description('Optional Pipelines Cloud connector');
  cloud
    .command('link')
    .argument('<code>', 'the code the app shows')
    .description('Link this repo to Pipelines Cloud and start the heartbeat job')
    .action(async (code: string) => {
      await link(code);
    });
  cloud
    .command('unlink')
    .description('Unlink this repo from Pipelines Cloud; removes the job if it was the last one')
    .action(async () => {
      await unlink();
    });
  cloud
    .command('status')
    .option('--json', 'machine-readable output', false)
    .description('Show whether this repo is linked and whether the heartbeat job is loaded')
    .action(async (opts: { json: boolean }) => {
      await status(opts.json);
    });
  cloud
    .command('heartbeat')
    .option('--backfill', 'mark what is sent as history: stored, never alerting', false)
    .description('Send the overview and the runs the server does not have yet')
    .action(async (opts: { backfill: boolean }) => {
      try {
        await heartbeat(opts.backfill);
      } catch (err) {
        console.error(`cloud: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  // Launched detached by the runner at each step (`cloudObserver`), with its
  // output thrown away: silent, and exit 0 whatever happens.
  cloud
    .command('push-run', { hidden: true })
    .argument('<pipeline>')
    .argument('<run-id>')
    .description('Send one run as its run.json is now')
    .action(async (pipeline: string, runId: string) => {
      try {
        await pushRunFromDisk(await loadRepoContext(getResolvedStartDir()), pipeline, runId);
      } catch {
        // the heartbeat sends it later
      }
    });
}
