#!/usr/bin/env node
/**
 * Non-interactive CLI dispatcher for the repository goal packet compiler AND the M1 run verb.
 *
 * Commands: `request create`, `request validate <file>`, `inspect <request>`, `analyze
 * <request>`, `compile <request>`, `packet verify <path>`, `run <request>` (RR11),
 * `run manifest <request>` / `run approve <request> --out <path>` (ADR-0020 zero-spend approval),
 * `version` (RR17, identity probe only), `acceptance record <fixture.json>` (VS spec
 * fixture-only recorder), `acceptance verify-fixture <profile-id> <variant-id>` (VS spec
 * observed fixture verification), `acceptance verify-candidate <profile-id> <candidate.json>`
 * `acceptance reproduce <bundle-dir>` (dispatches by COMPLETE schema: 3c or capture),
 * `acceptance capture-source <profile-id> <repo> <commit>` (committed-source capture),
 * `acceptance verify-candidate … --from-capture` (captured-base FILE-CONTENT overlay). `--json`
 * selects machine-readable stdout for successful command output; failures are always a
 * single-line structured JSON object on stderr with a nonzero exit code, `--json` or not, so
 * scripts can rely on it either way. `run <request>` streams run-event/v1 JSON Lines on stdout
 * instead of one object (RR12) and exits 0 only when the run succeeded; `run manifest` and
 * `run approve` return one object like the compiler verbs.
 */
import path from 'node:path';
import {
  runAnalyze,
  runCompile,
  runInspect,
  runPacketVerify,
  runRequestCreate,
  runRequestValidate,
  runVersion,
  type CommandOutput,
} from './commands';
import { AcceptanceEvidenceError, CliUsageError, NotWiredError, ObservedFixtureError, RunApprovalError } from './errors';
import { runCapabilities } from './provider-capabilities';
import { IntakeValidationFailure } from '../intake';
import { isDirectInvocation } from './direct-invocation';

interface CliErrorPayload {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

function writeError(code: string, message: string, details?: unknown): void {
  const payload: CliErrorPayload = {
    error: { code, message, ...(details !== undefined ? { details } : {}) },
  };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

function writeSuccess<T>(result: CommandOutput<T>): void {
  if (result.json) {
    process.stdout.write(`${JSON.stringify(result.output)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`);
  }
}

async function dispatch(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;

  switch (command) {
    case 'request': {
      const [sub, ...subRest] = rest;
      if (sub === 'create') {
        writeSuccess(await runRequestCreate(subRest));
        return 0;
      }
      if (sub === 'validate') {
        const result = await runRequestValidate(subRest);
        writeSuccess(result);
        return result.output.valid ? 0 : 1;
      }
      throw new CliUsageError(`unknown 'request' subcommand: ${sub ?? '(none)'} (expected create|validate)`);
    }
    case 'packet': {
      const [sub, ...subRest] = rest;
      if (sub === 'verify') {
        const result = await runPacketVerify(subRest);
        writeSuccess(result);
        return result.output.valid ? 0 : 1;
      }
      throw new CliUsageError(`unknown 'packet' subcommand: ${sub ?? '(none)'} (expected verify)`);
    }
    case 'version':
      // Identity probe only (RR17) — non-normative; see runVersion's contract note.
      writeSuccess(await runVersion(rest));
      return 0;
    case 'capabilities':
      writeSuccess(await runCapabilities(rest));
      return 0;
    case 'run': {
      // ADR-0020 approval verbs are intercepted BEFORE `./run-command` loads: `parseRunInvocation`
      // would read `manifest`/`approve` as a request path, and these zero-spend verbs must never
      // load executor/orchestrator code. A request file with either name stays reachable as `./…`.
      const [sub, ...subRest] = rest;
      if (sub === 'manifest') {
        const { runRunManifest } = await import('./run-manifest-command');
        writeSuccess(await runRunManifest(subRest));
        return 0;
      }
      if (sub === 'approve') {
        const { runRunApprove } = await import('./run-approval-command');
        writeSuccess(await runRunApprove(subRest));
        return 0;
      }
      // M1 subsystem verb — dynamically imported so the compiler verbs' process never loads
      // executor/orchestrator mutation code (packet-compiler.md isolation rule). The command
      // streams its own stdout (run-event/v1 JSON Lines) and returns the exit code directly.
      const { runRunCommand } = await import('./run-command');
      return runRunCommand(rest);
    }
    case 'acceptance': {
      // VS spec fixture-only recorder — dynamically imported so compiler/protocol cold paths
      // never load acceptance-recording modules. Not advertised in Protocol v1 capabilities.
      const [sub, ...subRest] = rest;
      if (sub === 'record') {
        const { runAcceptanceRecord } = await import('./acceptance-record-command');
        writeSuccess(await runAcceptanceRecord(subRest));
        return 0;
      }
      if (sub === 'verify-fixture') {
        const { runObservedFixtureVerify } = await import('./observed-fixture-command');
        writeSuccess(await runObservedFixtureVerify(subRest));
        return 0;
      }
      if (sub === 'verify-candidate') {
        const fromCapture = subRest.some(
          (arg) => arg === '--from-capture' || arg.startsWith('--from-capture='),
        );
        if (fromCapture) {
          const { runCommittedSourceOverlay } = await import('./committed-source-command');
          writeSuccess(await runCommittedSourceOverlay(subRest));
          return 0;
        }
        const { runCandidateOfflineVerify } = await import('./candidate-offline-command');
        writeSuccess(await runCandidateOfflineVerify(subRest));
        return 0;
      }
      if (sub === 'reproduce') {
        let hasTargetBoundFlag = false;
        const positional: string[] = [];
        for (let i = 0; i < subRest.length; i += 1) {
          const arg = subRest[i]!;
          if (arg === '--json') continue;
          if (arg === '--allow-ro-mount-drift') {
            hasTargetBoundFlag = true;
            continue;
          }
          if (arg === '--approval') {
            hasTargetBoundFlag = true;
            if (i + 1 < subRest.length) i += 1;
            continue;
          }
          if (arg.startsWith('--approval=')) {
            hasTargetBoundFlag = true;
            continue;
          }
          if (!arg.startsWith('-')) {
            positional.push(arg);
          }
        }
        const resolvedDir = positional.length === 1 ? path.resolve(positional[0]!) : undefined;
        const {
          peekTargetBoundCompleteMarker,
          runTargetBoundReproduce,
          TargetBoundBundleSchemaVersion,
        } = await import('../target-bound/bundle');
        const targetBoundSchema =
          resolvedDir !== undefined ? peekTargetBoundCompleteMarker(resolvedDir) : undefined;
        if (hasTargetBoundFlag || targetBoundSchema === TargetBoundBundleSchemaVersion) {
          writeSuccess(await runTargetBoundReproduce(subRest));
          return 0;
        }
        const { peekCompleteMarker } = await import('./committed-source-bundle');
        const { CommittedSourceSchemaVersion } = await import('./committed-source-profiles');
        const schema = resolvedDir !== undefined ? peekCompleteMarker(resolvedDir) : undefined;
        if (schema === CommittedSourceSchemaVersion) {
          const { runCommittedSourceReproduce } = await import('./committed-source-command');
          writeSuccess(await runCommittedSourceReproduce(subRest));
          return 0;
        }
        const { runCandidateOfflineReproduce } = await import('./candidate-offline-command');
        writeSuccess(await runCandidateOfflineReproduce(subRest));
        return 0;
      }
      if (sub === 'capture-source') {
        const { runCommittedSourceCapture } = await import('./committed-source-command');
        writeSuccess(await runCommittedSourceCapture(subRest));
        return 0;
      }
      throw new CliUsageError(
        `unknown 'acceptance' subcommand: ${sub ?? '(none)'} (expected record|verify-fixture|verify-candidate|reproduce|capture-source)`,
      );
    }
    case 'inspect':
      writeSuccess(await runInspect(rest));
      return 0;
    case 'analyze':
      writeSuccess(await runAnalyze(rest));
      return 0;
    case 'compile':
      writeSuccess(await runCompile(rest));
      return 0;
    default:
      throw new CliUsageError(
        `unknown command: ${command ?? '(none)'} (expected acceptance|capabilities|request|inspect|analyze|compile|packet|run|version)`,
      );
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  try {
    return await dispatch(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      writeError('USAGE_ERROR', err.message);
      return 2;
    }
    if (err instanceof AcceptanceEvidenceError || err instanceof ObservedFixtureError || err instanceof RunApprovalError) {
      writeError(err.code, err.message, err.details);
      return 1;
    }
    if (err instanceof NotWiredError) {
      writeError('NOT_WIRED', err.message);
      return 1;
    }
    if (err instanceof IntakeValidationFailure) {
      writeError('VALIDATION_FAILED', err.message, err.errors);
      return 1;
    }
    // Node's `parseArgs` (used by every verb) throws a plain TypeError with an
    // ERR_PARSE_ARGS_* code for bad flags/positionals — that's a CLI usage mistake, not an
    // internal error, so it gets the same USAGE_ERROR/exit-2 envelope as CliUsageError across
    // every verb, not just the ones with a bespoke wrapper.
    if (err instanceof Error && typeof (err as Error & { code?: unknown }).code === 'string' && (err as Error & { code: string }).code.startsWith('ERR_PARSE_ARGS')) {
      writeError('USAGE_ERROR', err.message);
      return 2;
    }
    const message = err instanceof Error ? err.message : String(err);
    // Domain errors that carry structured diagnostics in a `details` field (e.g.
    // PacketCompilationError's ValidationResult) get them surfaced so automation sees WHICH
    // check failed, not just that one did; errors without the field fall through harmlessly.
    const details = err instanceof Error && 'details' in err ? (err as Error & { details?: unknown }).details : undefined;
    writeError('UNEXPECTED_ERROR', message, details);
    return 1;
  }
}

/* c8 ignore start -- entry-point wiring, exercised via the compiled CLI in tests, not directly */
if (isDirectInvocation(import.meta.url, process.argv[1])) {
  main().then((code) => {
    process.exitCode = code;
  });
}
/* c8 ignore stop */
