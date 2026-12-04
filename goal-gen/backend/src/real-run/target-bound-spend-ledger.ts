/**
 * The target-bound spend ledger (TBX-R24): JSON Lines, one entry per worker spawn, at the approved
 * `evidence.spendLedgerPath`. Unlike the single-attempt Layer-4a ledger (AGX-R16), a target-bound
 * run can spawn up to `maxAttempts` workers, so the first entry creates the file exclusively and
 * later entries append to that same file.
 *
 * Every write goes through the reservation's held parent descriptor. The first write records the
 * file's device and inode; an append opens `O_APPEND|O_NOFOLLOW` and refuses unless it reached the
 * same inode, so a file swapped in at the path between attempts is never written.
 */
import { closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, fsyncSync, ftruncateSync, openSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { O_NOFOLLOW_FLAG } from '../cli/fd-path';
import type { SpendExitClass } from './outcome';

export const TargetBoundSpendLedgerSchemaVersion = 'yellow-goal/target-bound-spend/v1' as const;

export type TargetBoundSpendLedgerEntry = {
  schemaVersion: typeof TargetBoundSpendLedgerSchemaVersion;
  approvalId: string;
  /** 1-based attempt number. */
  attemptIndex: number;
  model: string;
  /** `null` when the worker produced no cost figure — never defaulted to 0 (AGX-R12). */
  costUsd: number | null;
  turns: number | null;
  durationMs: number;
  exitClass: SpendExitClass;
  startedAt: string;
  endedAt: string;
};

export interface TargetBoundSpendLedger {
  readonly path: string;
  /** Appends one entry (the first creates the file). Throws the raw errno error on failure. */
  append(entry: TargetBoundSpendLedgerEntry, heldParentFd: number): void;
  /** Entries written so far. */
  readonly entries: readonly TargetBoundSpendLedgerEntry[];
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const n = writeSync(fd, data, offset, data.length - offset);
    if (n <= 0) throw new Error('short write to spend ledger');
    offset += n;
  }
}

export function openTargetBoundSpendLedger(ledgerPath: string): TargetBoundSpendLedger {
  const parent = path.dirname(ledgerPath);
  const entries: TargetBoundSpendLedgerEntry[] = [];
  let identity: { dev: number; ino: number } | undefined;

  return {
    path: ledgerPath,
    entries,
    append(entry: TargetBoundSpendLedgerEntry, heldParentFd: number): void {
      const proc = `/proc/self/fd/${heldParentFd}`;
      if (!existsSync(proc)) throw new Error(`ledger parent ${parent} cannot be written through its held descriptor`);
      const held = realpathSync(proc);
      if (held !== parent) throw new Error(`ledger parent ${parent} now resolves to ${held}`);
      const target = path.join(proc, path.basename(ledgerPath));
      const data = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
      if (identity === undefined) {
        const fd = openSync(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG, 0o600);
        try {
          fchmodSync(fd, 0o600);
          writeAll(fd, data);
          fsyncSync(fd);
          const st = fstatSync(fd);
          identity = { dev: st.dev, ino: st.ino };
        } catch (err) {
          closeSync(fd);
          try {
            unlinkSync(target);
          } catch (cleanupErr) {
            throw new Error(`write to ${ledgerPath} failed and the partial file could not be removed`, {
              cause: new AggregateError([err, cleanupErr]),
            });
          }
          throw err;
        }
        closeSync(fd);
      } else {
        // O_NONBLOCK: a FIFO swapped in at the path fails the open (ENXIO) instead of blocking it.
        const fd = openSync(target, fsConstants.O_WRONLY | fsConstants.O_APPEND | O_NOFOLLOW_FLAG | (fsConstants.O_NONBLOCK ?? 0));
        try {
          const st = fstatSync(fd);
          if (!st.isFile() || st.dev !== identity.dev || st.ino !== identity.ino) {
            throw new Error(`spend ledger ${ledgerPath} was replaced after its first entry`);
          }
          try {
            writeAll(fd, data);
            fsyncSync(fd);
          } catch (err) {
            // Never leave a partial JSON line: cut the file back to its pre-append length.
            try {
              ftruncateSync(fd, st.size);
              fsyncSync(fd);
            } catch (cleanupErr) {
              throw new Error(`append to ${ledgerPath} failed and the partial line could not be removed`, {
                cause: new AggregateError([err, cleanupErr]),
              });
            }
            throw err;
          }
        } finally {
          closeSync(fd);
        }
      }
      fsyncSync(heldParentFd);
      entries.push(entry);
    },
  };
}
