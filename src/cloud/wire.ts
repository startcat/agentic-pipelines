/** The wire types of the Pipelines Cloud contract v1 (contrato-v1, "Tipos compartidos"). */

export type Machine = {
  id: string;
  name: string;
  os: 'macos' | 'linux';
  scheduler: 'launchd' | 'systemd' | '—';
  timeZone: string;
  engineVersion: string;
};

export type Tone = 'bad' | 'warn' | 'live' | 'neutral' | 'ok';

export type PipelineEntry =
  | {
      name: string;
      description: string;
      verdict: { line: string; tone: Tone };
      trigger: 'installed' | 'drifted' | 'not-installed' | 'disabled' | 'no-trigger';
      work: 'working' | 'failing' | 'stuck' | 'silent' | 'never-worked';
      contradiction: boolean;
      consecutiveSkips: number;
      triggers: string[];
      next: string | null;
      nextReason: 'not-installed' | 'disabled' | 'manual' | 'unknown' | null;
      lastRunId: string | null;
    }
  | { name: string; error: string };

export type Panorama = {
  generatedAt: string;
  summary: { line: string; tone: Tone; sub: string };
  pipelines: PipelineEntry[];
};

export type StepSummary = {
  id: string;
  type: 'shell' | 'agent';
  status: 'pending' | 'running' | 'success' | 'failed' | 'skipped';
  durationMs: number | null;
  costUsd: number | null;
  capUsd: number | null;
  skipReason: string | null;
  blockedActions: number;
};

export type RunSummary = {
  pipeline: string;
  id: string;
  status: 'running' | 'success' | 'failed' | 'skipped';
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  costUsd: number | null;
  forced: boolean;
  skipReason: string | null;
  steps: StepSummary[];
  failedStep: string | null;
  errorTail: string | null;
  blockedActions: number;
};
