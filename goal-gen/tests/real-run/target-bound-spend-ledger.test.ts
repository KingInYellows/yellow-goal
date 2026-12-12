/**
 * TBX-R24: the target-bound ledger creates the file exclusively on the first entry, appends later
 * entries to that same inode through the held parent, and refuses a file swapped in between.
 */
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIRECTORY_NOFOLLOW_FLAGS } from '../../backend/src/cli/fd-path';
import {
  openTargetBoundSpendLedger,
  TargetBoundSpendLedgerSchemaVersion,
  type TargetBoundSpendLedger,
  type TargetBoundSpendLedgerEntry,
} from '../../backend/src/real-run/target-bound-spend-ledger';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync), writeSync: vi.fn(fs.writeSync) };
});

let dir: string;
let ledgerPath: string;
let ledger: TargetBoundSpendLedger;
let parentFd: number;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'goal-gen-tbx-ledger-')));
  parentFd = openSync(dir, DIRECTORY_NOFOLLOW_FLAGS);
  ledgerPath = path.join(dir, 'spend.jsonl');
  ledger = openTargetBoundSpendLedger(ledgerPath);
});
afterEach(() => {
  ledger.close();
  vi.resetAllMocks();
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
    ledger.append(entry(1), parentFd);
    const fileFd = vi.mocked(fsyncSync).mock.calls[0]![0];
    expect(fstatSync(fileFd).mode & 0o777).toBe(0o600);
    ledger.append(entry(2), parentFd);
    expect(vi.mocked(fsyncSync).mock.calls).toEqual([[fileFd], [parentFd], [fileFd], [parentFd]]);
    expect(fstatSync(fileFd).isFile()).toBe(true);
    ledger.close();
    ledger.close();
    expect(() => fstatSync(fileFd)).toThrow(/EBADF/);
    expect(fstatSync(parentFd).isDirectory()).toBe(true);
    expect(() => ledger.append(entry(3), parentFd)).toThrow(/closed/);
    const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as TargetBoundSpendLedgerEntry);
    expect(lines.map((line) => [line.attemptIndex, line.costUsd])).toEqual([[1, 0.1], [2, null]]);
    expect(ledger.entries).toHaveLength(2);
  });

  it('can close before the first spawn and cannot be reopened by an append', () => {
    ledger.close();
    expect(() => ledger.append(entry(1), parentFd)).toThrow(/closed/);
    expect(existsSync(ledgerPath)).toBe(false);
    expect(fstatSync(parentFd).isDirectory()).toBe(true);
  });

  it('cleans up a failed first write and closes the file', () => {
    vi.mocked(fsyncSync).mockImplementationOnce(() => { throw new Error('file sync failed'); });
    expect(() => ledger.append(entry(1), parentFd)).toThrow('file sync failed');
    const fileFd = vi.mocked(fsyncSync).mock.calls[0]![0];
    expect(() => fstatSync(fileFd)).toThrow(/EBADF/);
    expect(existsSync(ledgerPath)).toBe(false);
    expect(ledger.entries).toHaveLength(0);
  });

  it('keeps the fsynced first line but releases the file if syncing the parent fails', () => {
    vi.mocked(fsyncSync).mockImplementationOnce(vi.mocked(fsyncSync).getMockImplementation()!)
      .mockImplementationOnce(() => { throw new Error('parent sync failed'); });
    expect(() => ledger.append(entry(1), parentFd)).toThrow('parent sync failed');
    const fileFd = vi.mocked(fsyncSync).mock.calls[0]![0];
    expect(() => fstatSync(fileFd)).toThrow(/EBADF/);
    expect(readFileSync(ledgerPath, 'utf8')).toBe(`${JSON.stringify(entry(1))}\n`);
  });

  it('truncates and syncs a partial append before the same descriptor is used again', () => {
    ledger.append(entry(1), parentFd);
    const fileFd = vi.mocked(fsyncSync).mock.calls[0]![0];
    vi.mocked(writeSync).mockImplementationOnce((fd) => {
      writeFileSync(fd, '{"attemptIndex":');
      throw new Error('disk full');
    });
    expect(() => ledger.append(entry(2), parentFd)).toThrow('disk full');
    expect(vi.mocked(fsyncSync).mock.calls.at(-1)).toEqual([fileFd]);
    expect(ledger.entries).toEqual([entry(1)]);
    expect(readFileSync(ledgerPath, 'utf8')).toBe(`${JSON.stringify(entry(1))}\n`);
    ledger.append(entry(2), parentFd);
    expect(readFileSync(ledgerPath, 'utf8')).toBe(`${JSON.stringify(entry(1))}\n${JSON.stringify(entry(2))}\n`);
  });

  it('refuses to create over an existing file', () => {
    writeFileSync(ledgerPath, 'pre-existing\n');
    expect(() => ledger.append(entry(1), parentFd)).toThrow(/EEXIST/);
    expect(readFileSync(ledgerPath, 'utf8')).toBe('pre-existing\n');
  });

  it('refuses to append once the parent directory was swapped', () => {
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
    ledger.append(entry(1), parentFd);
    renameSync(ledgerPath, path.join(dir, 'moved.jsonl'));
    writeFileSync(ledgerPath, '');
    expect(() => ledger.append(entry(2), parentFd)).toThrow(/replaced/);
    expect(readFileSync(ledgerPath, 'utf8')).toBe('');
  });

  it('refuses even a symlink to the original held ledger', () => {
    ledger.append(entry(1), parentFd);
    const moved = path.join(dir, 'moved.jsonl');
    renameSync(ledgerPath, moved);
    symlinkSync(moved, ledgerPath);
    expect(() => ledger.append(entry(2), parentFd)).toThrow(/replaced/);
    expect(readFileSync(moved, 'utf8')).toBe(`${JSON.stringify(entry(1))}\n`);
  });
});
