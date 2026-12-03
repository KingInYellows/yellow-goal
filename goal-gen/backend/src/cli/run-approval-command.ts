/**
 * `run approve <request.json> … --out <path>` — the terminal-only approval ceremony (ADR-0020,
 * AGX-R2/R3).
 *
 * An approval is minted only after the operator types a fresh random challenge, shown only on the
 * controlling terminal (stdin AND stderr are TTYs) directly under the manifest it approves. No flag, environment variable, or piped stdin can mint
 * one: a non-TTY invocation is refused with APPROVAL_TTY_REQUIRED before anything is written. The
 * ceremony is consent, not authentication — it stops agent sessions and piped input.
 *
 * Dynamically imported by the dispatcher before `./run-command` is loaded; never spawns.
 */
import { parseArgs } from 'node:util';
import { TargetBoundManifestSchemaVersion } from '../target-bound/manifest';
import type { CommandOutput } from './commands';
import { CliUsageError, RunApprovalError } from './errors';
import { ALL_RUN_MANIFEST_OPTIONS, anyManifestFromFlags } from './run-manifest-command';
import {
  errnoDetails,
  isErrnoCode,
  mintRunApprovalRecord,
  mintTargetBoundApprovalRecord,
  writeFileExclusive,
  type MintOptions,
} from './run-approval';
import {
  askChallenge,
  displayFullText,
  displayText,
  isInteractive,
  newChallenge,
  openControllingTerminal,
  sanitizeManifestForDisplay,
  type ApprovalTerminal,
} from './terminal-challenge';

export type { ApprovalTerminal } from './terminal-challenge';

export type RunApproveOptions = MintOptions & { terminal?: ApprovalTerminal };

export type RunApproveOutput = { approvalId: string; manifestHash: string; expiresAt: string; path: string };

export async function runRunApprove(argv: string[], options: RunApproveOptions = {}): Promise<CommandOutput<RunApproveOutput>> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { ...ALL_RUN_MANIFEST_OPTIONS, out: { type: 'string' } },
    allowPositionals: true,
  });
  if (typeof values.out !== 'string' || values.out === '') throw new CliUsageError('--out is required');
  const outPath = values.out;

  const { manifest, manifestHash, request } = await anyManifestFromFlags(values, positionals, 'run approve');

  const controlling = options.terminal === undefined ? openControllingTerminal() : null;
  const terminal = options.terminal ?? controlling?.terminal;
  if (!isInteractive(terminal)) {
    throw new RunApprovalError(
      'APPROVAL_TTY_REQUIRED',
      'run approve must be run by a human at a terminal (stdin and stderr must be TTYs); nothing was written',
    );
  }

  const challenge = newChallenge();
  try {
    if (manifest.schemaVersion === TargetBoundManifestSchemaVersion) {
      const sanitizedManifest = sanitizeManifestForDisplay(manifest);
      terminal.output.write(
        `request:          ${displayText(request.requestId)} (${displayText(request.mode)})\n` +
          `targetRepository: ${displayFullText(manifest.targetRepository)}\n` +
          `baseSha:          ${manifest.baseSha}\n` +
          `maxAttempts:      ${manifest.maxAttempts}\n` +
          `allowedPaths:     ${JSON.stringify(sanitizedManifest.allowedPaths)}\n` +
          `requiredChecks:   ${JSON.stringify(sanitizedManifest.requiredChecks)}\n` +
          `roMounts:         ${JSON.stringify(sanitizedManifest.roMounts)}\n` +
          `caps:             ${JSON.stringify(sanitizedManifest.caps)}\n` +
          `evidence:         ${JSON.stringify(sanitizedManifest.evidence)}\n` +
          `promptDigest:     ${manifest.promptDigest}\n` +
          `prompt:           ${displayFullText(manifest.milestonePrompt)}\n\n` +
          `${JSON.stringify(sanitizedManifest, null, 2)}\n\n` +
          `manifestHash: ${manifestHash}\nchallenge:    ${challenge}\n\n`,
      );
    } else {
      // Request first, manifest last: the approved manifest sits directly above hash and challenge.
      terminal.output.write(
        `request:      ${displayText(request.requestId)} (${displayText(request.mode)})\n` +
          `goal:         ${displayText(request.intent.goal)}\n\n` +
          `${JSON.stringify(manifest, null, 2)}\n\n` +
          `manifestHash: ${manifestHash}\nchallenge:    ${challenge}\n\n`,
      );
    }
    const answer = await askChallenge(terminal, 'Type the challenge to approve (anything else declines): ');
    if (answer === null || answer.trim() !== challenge) {
      throw new RunApprovalError('APPROVAL_DECLINED', 'challenge not confirmed; no approval was written');
    }

    const record =
      manifest.schemaVersion === TargetBoundManifestSchemaVersion
        ? mintTargetBoundApprovalRecord(manifest, options)
        : mintRunApprovalRecord(manifest, options);
    try {
      await writeFileExclusive(outPath, `${JSON.stringify(record, null, 2)}\n`);
    } catch (err) {
      // ELOOP: a symlink occupies --out (O_NOFOLLOW) — also "exists", never followed.
      if (isErrnoCode(err, 'EEXIST') || isErrnoCode(err, 'ELOOP')) {
        throw new RunApprovalError('APPROVAL_OUT_EXISTS', `${outPath} already exists; approvals are never overwritten`, { path: outPath });
      }
      throw new RunApprovalError(
        'APPROVAL_OUT_UNWRITABLE',
        `cannot write approval to ${outPath}: ${err instanceof Error ? err.message : String(err)}`,
        errnoDetails(outPath, err),
      );
    }
    terminal.output.write(`approved: ${record.approvalId} (expires ${record.expiresAt})\n`);
    return {
      json: values.json === true,
      output: { approvalId: record.approvalId, manifestHash, expiresAt: record.expiresAt, path: outPath },
    };
  } finally {
    controlling?.close();
  }
}
