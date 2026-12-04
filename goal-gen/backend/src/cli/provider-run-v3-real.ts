/**
 * Provider protocol v3 target-bound run (ADR-0022, TBX-R28–R30): the bounded repair-loop engine
 * (`runTargetBoundRun`) behind a run-event/v1 JSON Lines stream. Like the v2 module it calls the
 * engine only — never the Orchestrator, the legacy `ClaudeCodeExecutor`, the Layer-4a
 * `runRealRun`, or `run-command.ts`'s engines — and maps the engine's observer hooks and final
 * outcome onto events:
 *
 *   run.start   — once the approval is consumed (a refusal produces no events at all)
 *   run.spend   — one per metered worker attempt, with its `attemptIndex`
 *   run.summary — the terminal event; `candidateCommit`/`candidateBranch` on `verified` only
 *
 * There are no `gate.*` events: the approval replaces the DoD confirmation (TBX-R30). Exit codes
 * keep the ADR-0016 contract: 0 verified (awaiting a human), 1 any failure, 2 usage.
 */
import { RunEventEmitter } from '../events/run-event-emitter';
import { createProtocolStdoutWriter, type ProtocolStdoutWriter } from '../events/protocol-stdout-writer';
import {
  runTargetBoundRun,
  type TargetBoundRunInput,
  type TargetBoundRunOutcome,
  type TargetBoundRunStarted,
} from '../real-run/target-bound-engine';
import { loadRunRequest } from '../run/request-to-run';
import { BwrapSandboxAdapter } from '../sandbox/bwrap-sandbox-adapter';
import type { SandboxAdapter } from '../sandbox/types';
import { readArtifactVersion } from './artifact-version';
import type { ParsedRunInvocation } from './protocol-run-options';
import { ProviderProtocolV3 } from './provider-capabilities';
import { targetBoundManifestInputsFromFlags } from './run-manifest-command';

type TargetBoundInvocation = Extract<ParsedRunInvocation, { mode: 'provider-v3-real' }>;
type ConsumedOutcome = Exclude<TargetBoundRunOutcome, { kind: 'refused' }>;

/** Test-only seams; none is argv or environment authority and production passes none. */
export interface ProviderRunV3RealOptions {
  /** Confines the worker and the verifier (production: `BwrapSandboxAdapter`). */
  sandbox?: SandboxAdapter;
  workerFactory?: TargetBoundRunInput['workerFactory'];
  writerFactory?: (onFailure: () => void) => ProtocolStdoutWriter;
  /** Deterministic signal source for tests; production uses the process signal events. */
  signals?: {
    on(signal: 'SIGHUP' | 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
    off(signal: 'SIGHUP' | 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  };
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  clock?: () => Date;
}

type ErrorBody = { code: string; message: string; approvalId?: string };

function writeError(error: ErrorBody): void {
  process.stderr.write(`${JSON.stringify({ error })}\n`);
}

function normalizedMessage(value: unknown): string {
  try {
    return value instanceof Error ? value.message : String(value);
  } catch {
    return 'unknown provider protocol failure';
  }
}

function startPayload(info: TargetBoundRunStarted): Record<string, unknown> {
  const { manifest } = info;
  return {
    protocolVersion: ProviderProtocolV3,
    executor: 'agx-claude-code',
    simulation: false,
    targetRepository: manifest.targetRepository,
    targetRepositoryHonored: true,
    baseSha: manifest.baseSha,
    maxAttempts: manifest.maxAttempts,
    approvalId: info.approvalId,
    manifestHash: info.manifestHash,
    roMounts: manifest.roMounts,
    caps: manifest.caps,
  };
}

/** The stream carries a bounded sample of out-of-scope paths; the full list is not an event (1 MiB cap). */
const MAX_OUT_OF_SCOPE_IN_EVENT = 200;
function boundedPaths(paths: string[]): Record<string, unknown> {
  return {
    outOfScopeChanges: paths.slice(0, MAX_OUT_OF_SCOPE_IN_EVENT),
    outOfScopeChangesCount: paths.length,
    ...(paths.length > MAX_OUT_OF_SCOPE_IN_EVENT ? { outOfScopeChangesTruncated: true } : {}),
  };
}

/** Per-attempt verdicts without the out-of-scope lists (those ride on the summary, bounded). */
function attemptsOf(outcome: ConsumedOutcome): Record<string, unknown>[] {
  return outcome.attempts.map((attempt) => ({
    attemptIndex: attempt.attemptIndex,
    accepted: attempt.accepted,
    reasons: attempt.reasons,
    candidatePatchBytes: attempt.candidatePatchBytes,
    outOfScopeChangesCount: attempt.outOfScopeChanges.length,
  }));
}

/** The terminal payload for an outcome that got past consumption; spend rides on `run.spend`. */
function summaryPayload(outcome: ConsumedOutcome): Record<string, unknown> {
  const common = {
    outcome: outcome.kind,
    approvalId: outcome.approvalId,
    manifestHash: outcome.manifestHash,
    targetRepositoryHonored: true,
    baseSha: outcome.baseSha,
    totalCostUsd: outcome.totalCostUsd,
    attempts: attemptsOf(outcome),
  };
  switch (outcome.kind) {
    case 'worker-failed':
      return { ...common, reason: outcome.reason, attemptIndex: outcome.attemptIndex, evidence: outcome.evidence };
    case 'verification-rejected':
      return {
        ...common, bundleDir: outcome.bundleDir, reasons: outcome.reasons, stopReason: outcome.stopReason,
        ...boundedPaths(outcome.outOfScopeChanges),
      };
    case 'verified':
      return {
        ...common, bundleDir: outcome.bundleDir, candidateCommit: outcome.candidateCommit,
        candidateBranch: outcome.candidateBranch, ...boundedPaths(outcome.outOfScopeChanges),
      };
  }
}

function failureOf(outcome: ConsumedOutcome): ErrorBody | undefined {
  switch (outcome.kind) {
    case 'worker-failed':
      return { code: 'RUN_WORKER_FAILED', message: `worker run failed: ${outcome.reason}`, approvalId: outcome.approvalId };
    case 'verification-rejected':
      return {
        code: 'RUN_VERIFICATION_REJECTED',
        message: `verification rejected the candidate (${outcome.stopReason}): ${outcome.reasons.join('; ')}`,
        approvalId: outcome.approvalId,
      };
    case 'verified':
      return undefined;
  }
}

export async function runProviderV3Real(invocation: TargetBoundInvocation, options: ProviderRunV3RealOptions = {}): Promise<number> {
  // Usage and request errors surface before anything is read from the approval or spawned. The base
  // SHA is checked by the engine, in its refusal order (after the approval, TBX-R11).
  const request = await loadRunRequest(invocation.requestPath);
  const manifestInputs = targetBoundManifestInputsFromFlags(
    invocation.manifestFlags,
    request,
    await readArtifactVersion(),
    invocation.manifestFlags['base-sha'] ?? '',
  );

  const controller = new AbortController();
  const signals = options.signals ?? process;
  const abort = (): void => controller.abort();
  let transportFailed = false;
  let transportError: Error | undefined;
  const onWriterFailure = (): void => {
    transportFailed = true;
    controller.abort();
  };
  let writer: ProtocolStdoutWriter | undefined;
  let installed = false;
  let started: TargetBoundRunStarted | undefined;
  let outcome: TargetBoundRunOutcome | undefined;
  let thrown: unknown;
  let emitter: RunEventEmitter | undefined;
  let terminal = false;

  const emitSummary = (payload: Record<string, unknown>): void => {
    if (terminal || emitter === undefined || started === undefined) return;
    terminal = true;
    emitter.next('run.summary', payload);
  };

  try {
    const activeWriter = options.writerFactory?.(onWriterFailure) ?? createProtocolStdoutWriter({ onFailure: onWriterFailure });
    writer = activeWriter;
    installed = true;
    signals.on('SIGHUP', abort);
    signals.on('SIGINT', abort);
    signals.on('SIGTERM', abort);
    emitter = new RunEventEmitter({
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      sink: (envelope) => {
        // Keep the emitter's plaintext catch unreachable even for a misbehaving injected writer.
        try {
          activeWriter.write(envelope);
        } catch (error) {
          transportError ??= new Error(normalizedMessage(error));
          onWriterFailure();
        }
      },
    });
    const events = emitter;
    try {
      outcome = await runTargetBoundRun({
        manifestInputs,
        approvalPath: invocation.approvalPath,
        sandbox: options.sandbox ?? new BwrapSandboxAdapter(),
        signal: controller.signal,
        ...(options.workerFactory === undefined ? {} : { workerFactory: options.workerFactory }),
        ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.clock === undefined ? {} : { clock: options.clock }),
        onStarted: (info) => {
          started = info;
          events.next('run.start', startPayload(info));
        },
        onSpend: (spend) => {
          events.next('run.spend', { approvalId: started?.approvalId, ...spend });
        },
      });
    } catch (error) {
      thrown = error;
    }
    if (outcome !== undefined && outcome.kind !== 'refused') emitSummary(summaryPayload(outcome));
    // An unexpected throw after consumption still ends the stream with a terminal event.
    if (outcome === undefined && started !== undefined) {
      emitSummary({
        outcome: 'worker-failed', approvalId: started.approvalId, manifestHash: started.manifestHash,
        targetRepositoryHonored: true, baseSha: started.manifest.baseSha,
        reason: 'engine-error', evidence: { stage: 'protocol', message: normalizedMessage(thrown) },
      });
    }
  } catch (error) {
    thrown ??= error;
  } finally {
    // Retain signal handlers while stdout drains: a repeated signal must not kill the process.
    try {
      if (writer !== undefined) {
        try {
          await writer.finalize();
        } catch (error) {
          transportError ??= new Error(normalizedMessage(error));
          onWriterFailure();
        }
      }
    } finally {
      if (installed) {
        signals.off('SIGHUP', abort);
        signals.off('SIGINT', abort);
        signals.off('SIGTERM', abort);
      }
    }
  }

  if (transportFailed || writer?.failure !== undefined) {
    const failure = writer?.failure?.cause ?? transportError ?? new Error('stdout transport failed');
    writeError({
      code: 'RUN_STDOUT_TRANSPORT_FAILED', message: normalizedMessage(failure),
      ...(started === undefined ? {} : { approvalId: started.approvalId }),
    });
    return 1;
  }
  if (outcome === undefined) {
    // No outcome: an error thrown before the approval was read, or an unexpected engine throw.
    if (started === undefined) throw thrown ?? new Error('target-bound run produced no outcome');
    writeError({ code: 'RUN_WORKER_FAILED', message: `worker run failed: engine-error: ${normalizedMessage(thrown)}`, approvalId: started.approvalId });
    return 1;
  }
  if (outcome.kind === 'refused') {
    writeError({ code: outcome.code, message: outcome.message, ...(outcome.approvalId === undefined ? {} : { approvalId: outcome.approvalId }) });
    return 1;
  }
  const failure = failureOf(outcome);
  if (failure !== undefined) {
    writeError(failure);
    return 1;
  }
  return 0;
}
