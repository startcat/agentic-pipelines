import { basename } from 'node:path';
import type { StatusJson } from '../cli/status-json.ts';
import type { RunRecord, StepRecord } from '../runs/types.ts';
import type { Pipeline } from '../schema/pipeline.ts';
import type { Panorama, PipelineEntry, RunSummary, StepSummary } from './wire.ts';

const TAIL_LINES = 5;
const TAIL_CHARS = 500;
const PIPELINE_ERROR_CHARS = 200;

/**
 * The last 5 non-empty lines of a step error, at most 500 characters (see "Error clipping"
 * in docs/reference.md). Splits on newlines and on " / ", which is how the shell
 * runner joins the stderr tail. Over 500, the last 499 preceded by `…`.
 * Characters are code points: a cut never splits a surrogate pair, which a
 * strict JSON decoder would refuse.
 */
export function clipErrorTail(error: string | undefined): string | null {
  if (!error) return null;
  const lines = error
    .split(/\r?\n| \/ /)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  const tail = Array.from(lines.slice(-TAIL_LINES).join('\n'));
  return tail.length > TAIL_CHARS ? `…${tail.slice(-(TAIL_CHARS - 1)).join('')}` : tail.join('');
}

/**
 * Why a pipeline cannot be read, as it travels: a short engine message. Only
 * its first paragraph (the YAML parser quotes the source line that broke after
 * a blank line, and that line may be a prompt), at most 200 characters,
 * counted in code points; longer, the first 199 followed by `…`.
 */
export function clipPipelineError(error: string): string {
  const head = Array.from((error.split(/\r?\n[ \t]*\r?\n/)[0] ?? '').trimEnd());
  return head.length > PIPELINE_ERROR_CHARS ? `${head.slice(0, PIPELINE_ERROR_CHARS - 1).join('')}…` : head.join('');
}

/** Only the last segment of the repo path travels. */
export function repoName(root: string): string {
  return basename(root);
}

type Declared = { id: string; type: 'shell' | 'agent'; capUsd: number | null };

function declaredSteps(pipeline: Pipeline | null, record: RunRecord): Declared[] {
  if (!pipeline) return Object.keys(record.steps).map((id) => ({ id, type: 'shell', capUsd: null }));
  const declared: Declared[] = [...pipeline.steps, ...pipeline.always].map((step) => ({
    id: step.id,
    type: step.type,
    capUsd: step.type === 'agent' ? (step.maxCostUsd ?? null) : null,
  }));
  // Records of steps the YAML no longer declares (edited since): keep them, at the end.
  const known = new Set(declared.map((d) => d.id));
  for (const id of Object.keys(record.steps)) {
    if (!known.has(id)) declared.push({ id, type: 'shell', capUsd: null });
  }
  return declared;
}

function summarizeStep(d: Declared, rec: StepRecord | undefined, runStatus: RunRecord['status'], firstMissing: boolean): StepSummary {
  const base = { id: d.id, type: d.type, capUsd: d.capUsd };
  if (rec) {
    return {
      ...base,
      status: rec.status,
      durationMs: rec.durationMs,
      costUsd: rec.costUsd ?? null,
      skipReason: rec.skipReason ?? null,
      blockedActions: rec.denials?.length ?? 0,
    };
  }
  const none = { durationMs: null, costUsd: null, blockedActions: 0 };
  if (runStatus === 'running') {
    return { ...base, ...none, status: firstMissing ? 'running' : 'pending', skipReason: null };
  }
  return { ...base, ...none, status: 'skipped', skipReason: 'not reached' };
}

export function toRunSummary(record: RunRecord, pipeline: Pipeline | null): RunSummary {
  let seenMissing = false;
  const steps = declaredSteps(pipeline, record).map((d) => {
    const rec = record.steps[d.id];
    const first = !rec && !seenMissing;
    if (!rec) seenMissing = true;
    return summarizeStep(d, rec, record.status, first);
  });
  const failed = steps.find((s) => s.status === 'failed');
  const startMs = Date.parse(record.startedAt);
  const endMs = record.finishedAt ? Date.parse(record.finishedAt) : NaN;
  return {
    pipeline: record.pipeline,
    id: record.id,
    status: record.status,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt ?? null,
    durationMs: Number.isNaN(startMs) || Number.isNaN(endMs) ? null : endMs - startMs,
    costUsd: record.totalCostUsd ?? null,
    forced: record.forced === true,
    skipReason: record.skipReason ?? null,
    steps,
    failedStep: failed?.id ?? null,
    errorTail: failed ? clipErrorTail(record.steps[failed.id]?.error) : null,
    blockedActions: steps.reduce((sum, s) => sum + s.blockedActions, 0),
  };
}

/**
 * The dashboard's `status --json` as the contract's `Panorama`: no labels, no
 * paths, no costs, and a pipeline that cannot be read with its error clipped.
 */
export function toPanorama(status: StatusJson): Panorama {
  const pipelines: PipelineEntry[] = status.pipelines.map((e) => {
    if ('error' in e) return { name: e.name, error: clipPipelineError(e.error) };
    return {
      name: e.name,
      description: e.description,
      verdict: { line: e.verdict.line, tone: e.verdict.tone },
      trigger: e.trigger,
      work: e.work,
      contradiction: e.contradiction,
      consecutiveSkips: e.consecutiveSkips,
      triggers: [...e.triggers],
      next: e.next,
      nextReason: e.nextReason ?? null,
      lastRunId: e.lastRun?.id ?? null,
    };
  });
  return {
    generatedAt: status.generatedAt,
    summary: { line: status.summary.line, tone: status.summary.tone, sub: status.summary.sub },
    pipelines,
  };
}
