/**
 * The target-bound spend ledger (TBX-R24): JSON Lines, one entry per worker spawn, at the approved
 * `evidence.spendLedgerPath`. Unlike the single-attempt Layer-4a ledger (AGX-R16), a target-bound
 * run can spawn up to `maxAttempts` workers, so the first entry creates the file exclusively and
 * later entries append to that same file.
 *
 * Keep the original O_APPEND descriptor open for the run so its inode cannot be recycled. Check
 * each subsequent append against the name through the held parent, without opening a replacement.
 */
import { closeSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, writeSync } from 'node:fs';
import type { SpendExitClass } from './outcome';
import { createLedgerFile, ledgerTarget } from './spend-ledger';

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
  /** Release the original ledger file. The reservation owns the parent. */
  close(): void;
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
  const entries: TargetBoundSpendLedgerEntry[] = [];
  let fd: number | undefined;
  let closed = false;

  return {
    path: ledgerPath,
    entries,
    close(): void {
      if (closed) return;
      closed = true;
      if (fd !== undefined) closeSync(fd);
    },
    append(entry: TargetBoundSpendLedgerEntry, heldParentFd: number): void {
      if (closed) throw new Error('spend ledger is closed');
      const data = `${JSON.stringify(entry)}\n`;
      if (fd === undefined) {
        fd = createLedgerFile(ledgerPath, data, heldParentFd);
      } else {
        // lstat refuses symlinks even to the original file, and cannot block on a replacement FIFO.
        const named = lstatSync(ledgerTarget(ledgerPath, heldParentFd), { bigint: true });
        const held = fstatSync(fd, { bigint: true });
        if (!named.isFile() || named.dev !== held.dev || named.ino !== held.ino) {
          throw new Error(`spend ledger ${ledgerPath} was replaced after its first entry`);
        }
        const size = Number(held.size);
        if (!Number.isSafeInteger(size)) throw new Error('spend ledger is too large to roll back a partial append');
        try {
          writeAll(fd, Buffer.from(data, 'utf8'));
          fsyncSync(fd);
        } catch (err) {
          // Never leave a partial JSON line: cut the file back to its pre-append length.
          try {
            ftruncateSync(fd, size);
            fsyncSync(fd);
          } catch (cleanupErr) {
            throw new Error(`append to ${ledgerPath} failed and the partial line could not be removed`, {
              cause: new AggregateError([err, cleanupErr]),
            });
          }
          throw err;
        }
        fsyncSync(heldParentFd);
      }
      entries.push(entry);
    },
  };
}
