/**
 * TBX-R24: the target-bound ledger creates the file exclusively on the first entry, appends later
 * entries to that same inode through the held parent, and refuses a file swapped in between.
 */
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DIRECTORY_NOFOLLOW_FLAGS } from '../../backend/src/cli/fd-path';
import {
  openTargetBoundSpendLedger,
  TargetBoundSpendLedgerSchemaVersion,
  type TargetBoundSpendLedgerEntry,
} from '../../backend/src/real-run/target-bound-spend-ledger';

let dir: string;
let parentFd: number;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'goal-gen-tbx-ledger-')));
  parentFd = openSync(dir, DIRECTORY_NOFOLLOW_FLAGS);
});
afterEach(() => {
  closeSync(parentFd);
  rmSync(dir, { recursive: true, force: true });
});

function entry(attemptIndex: number): TargetBoundSpendLedgerEntry {
  return {
    schemaVersion: TargetBoundSpendLedgerSchemaVersion,
    approvalId: '00000000-0000-4000-8000-000000000000',
    attemptIndex,
    model: 'sonnet',
    costUsd: attemptIndex === 2 ? null : 0.1,
    turns: 3,
    durationMs: 10,
    exitClass: 'success',
    startedAt: '2026-12-03T00:00:00.000Z',
    endedAt: '2026-12-03T00:00:01.000Z',
  };
}

describe('target-bound spend ledger', () => {
  it('writes one JSON line per attempt to the same file', () => {
    const ledgerPath = path.join(dir, 'spend.jsonl');
    const ledger = openTargetBoundSpendLedger(ledgerPath);
    ledger.append(entry(1), parentFd);
    ledger.append(entry(2), parentFd);
    const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as TargetBoundSpendLedgerEntry);
    expect(lines.map((line) => [line.attemptIndex, line.costUsd])).toEqual([[1, 0.1], [2, null]]);
    expect(ledger.entries).toHaveLength(2);
  });

  it('refuses to create over an existing file', () => {
    const ledgerPath = path.join(dir, 'spend.jsonl');
    writeFileSync(ledgerPath, 'pre-existing\n');
    expect(() => openTargetBoundSpendLedger(ledgerPath).append(entry(1), parentFd)).toThrow(/EEXIST/);
    expect(readFileSync(ledgerPath, 'utf8')).toBe('pre-existing\n');
  });

  it('refuses to append once the parent directory was swapped', () => {
    const ledgerPath = path.join(dir, 'spend.jsonl');
    const ledger = openTargetBoundSpendLedger(ledgerPath);
    ledger.append(entry(1), parentFd);
    renameSync(dir, `${dir}-moved`);
    mkdirSync(dir);
    try {
      expect(() => ledger.append(entry(2), parentFd)).toThrow(/now resolves to/);
      expect(existsSync(ledgerPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      renameSync(`${dir}-moved`, dir);
    }
  });

  it('refuses to append to a file swapped in after the first entry', () => {
    const ledgerPath = path.join(dir, 'spend.jsonl');
    const ledger = openTargetBoundSpendLedger(ledgerPath);
    ledger.append(entry(1), parentFd);
    renameSync(ledgerPath, path.join(dir, 'moved.jsonl'));
    writeFileSync(ledgerPath, '');
    expect(() => ledger.append(entry(2), parentFd)).toThrow(/replaced/);
    expect(readFileSync(ledgerPath, 'utf8')).toBe('');
  });
});
