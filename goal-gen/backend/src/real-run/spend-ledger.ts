/**
 * The real-run spend ledger (AGX-R16): JSON Lines, one entry per worker spawn, written to the
 * approved `evidence.spendLedgerPath`. Under the single-attempt policy (AGX-R10) a run spawns once,
 * so its ledger is created with that one entry: exclusive create, no-follow, owner-only, fsynced.
 * A pre-existing file or a symlink at the path is refused rather than appended to.
 *
 * The parent is the reservation's already-held descriptor when the caller has one, and this
 * function does not close that descriptor. Otherwise the parent is opened `O_DIRECTORY|O_NOFOLLOW`.
 * Its canonical path is checked through that descriptor, and the file is created relative to it, so
 * a renamed parent with a new directory at the approved path is not written. A caller-supplied
 * descriptor fails closed where `/proc/self/fd` is absent rather than reopening the pathname.
 */
import { closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DIRECTORY_NOFOLLOW_FLAGS, O_NOFOLLOW_FLAG, pathThroughFd } from '../cli/fd-path';
import type { SpendExitClass } from './outcome';

export const SpendLedgerSchemaVersion = 'yellow-goal/real-run-spend/v1' as const;

export type SpendLedgerEntry = {
  schemaVersion: typeof SpendLedgerSchemaVersion;
  approvalId: string;
  model: string;
  /** `null` when the worker produced no cost figure — never defaulted to 0 (AGX-R12). */
  costUsd: number | null;
  turns: number | null;
  durationMs: number;
  exitClass: SpendExitClass;
  startedAt: string;
  endedAt: string;
};

/**
 * Creates the ledger holding `entry`. `heldParentFd` is the reservation's parent descriptor and is
 * not closed here. Throws the raw errno error (`EEXIST`, `ELOOP`, …) on failure.
 */
export async function createSpendLedger(ledgerPath: string, entry: SpendLedgerEntry, heldParentFd?: number): Promise<void> {
  const parentFd = heldParentFd ?? openSync(path.dirname(ledgerPath), DIRECTORY_NOFOLLOW_FLAGS);
  try {
    const fd = createLedgerFile(ledgerPath, `${JSON.stringify(entry)}\n`, parentFd, heldParentFd !== undefined);
    closeSync(fd);
  } finally {
    if (heldParentFd === undefined) closeSync(parentFd);
  }
}

/** Only Layer 4a with a self-opened parent permits the non-proc fallback. */
export function ledgerTarget(ledgerPath: string, parentFd: number, descriptorRequired = true): string {
  const parent = path.dirname(ledgerPath);
  const proc = `/proc/self/fd/${parentFd}`;
  if (descriptorRequired && !existsSync(proc)) {
    throw new Error(`ledger parent ${parent} cannot be written through its held descriptor`);
  }
  const parentPath = descriptorRequired ? proc : pathThroughFd(parentFd, parent);
  const held = realpathSync(parentPath);
  if (held !== parent) throw new Error(`ledger parent ${parent} now resolves to ${held}`);
  return path.join(parentPath, path.basename(ledgerPath));
}

/** Exclusive first write for both ledgers. The caller owns the returned file and the parent. */
export function createLedgerFile(ledgerPath: string, data: string, parentFd: number, descriptorRequired = true): number {
  const target = ledgerTarget(ledgerPath, parentFd, descriptorRequired);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_APPEND | O_NOFOLLOW_FLAG;
  const fd = openSync(target, flags, 0o600);
  let fileSynced = false;
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, data, 'utf8');
    fsyncSync(fd);
    fileSynced = true;
    fsyncSync(parentFd);
    return fd;
  } catch (err) {
    try {
      // Keep a complete metering record if only the parent fsync failed.
      if (!fileSynced) {
        const held = fstatSync(fd, { bigint: true });
        const named = lstatSync(target, { bigint: true });
        if (held.dev !== named.dev || held.ino !== named.ino) throw new Error('ledger file was replaced');
        unlinkSync(target);
      }
    } catch (cleanupErr) {
      throw new Error(`write to ${ledgerPath} failed and the partial file could not be removed`, {
        cause: new AggregateError([err, cleanupErr]),
      });
    } finally {
      closeSync(fd);
    }
    throw err;
  }
}
