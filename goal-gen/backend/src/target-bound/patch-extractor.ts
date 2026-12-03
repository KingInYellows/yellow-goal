/**
 * Filtered candidate.patch extractor (TBX-R16, R17, R21).
 *
 * Seeds an isolated temporary GIT_INDEX_FILE from baseSha against engine-owned baseGitDir
 * (outside the worker checkout), reads allowed entries through O_NOFOLLOW + fstat + size-cap
 * descriptors, writes blobs via hash-object -w --stdin, updates the isolated index, and diffs
 * against baseSha. Out-of-scope edits are recorded as path lists only and never fail extraction.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ObservedFixtureError } from '../cli/errors';
import { DIRECTORY_NOFOLLOW_FLAGS, O_NOFOLLOW_FLAG, pathThroughFd } from '../cli/fd-path';
import { sha256Hex } from '../cli/implementation-revision';
import { isErrnoCode } from '../cli/run-approval';
import { buildTargetBoundGitEnv, runTargetBoundGit, runTargetBoundGitBuffer } from './checkout';
import { couldDirectoryContainAllowedPaths, isPathAllowed, normalizeRoMountPath } from './manifest';

export const DEFAULT_MAX_ALLOWED_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_CANDIDATE_PATCH_BYTES = 32 * 1024 * 1024;

const FILE_OPEN_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | (fsConstants.O_NONBLOCK ?? 0);

export type UnsafeAllowedEntryKind =
  | 'symlink'
  | 'fifo'
  | 'device'
  | 'socket'
  | 'directory'
  | 'not-a-directory'
  | 'oversize'
  | 'swapped'
  | 'unreadable';

export type ExtractedCandidatePatch =
  | {
      readonly ok: true;
      readonly patch: Buffer;
      readonly patchSha256: string;
      readonly candidateTree: string;
      readonly changedAllowedPaths: string[];
      readonly outOfScopeChanges: string[];
    }
  | {
      readonly ok: false;
      readonly reason: 'unsafe-allowed-path';
      readonly evidence: { readonly path: string; readonly kind: UnsafeAllowedEntryKind };
    }
  | {
      readonly ok: false;
      readonly reason: 'patch-too-large';
      readonly evidence: { readonly byteLength: number; readonly maxPatchBytes: number };
    };

export interface ExtractCandidatePatchInput {
  readonly checkoutPath: string;
  readonly baseGitDir: string;
  readonly baseSha: string;
  readonly allowedPaths: readonly string[];
  readonly roMounts?: readonly string[];
  readonly maxFileBytes?: number;
  readonly maxPatchBytes?: number;
}

type AllowedEntryRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'directory-prefix' }
  | { readonly kind: 'file'; readonly bytes: Buffer; readonly mode: '100644' | '100755' }
  | { readonly kind: 'unsafe'; readonly entry: UnsafeAllowedEntryKind };

function classifyNonFile(stat: Stats): UnsafeAllowedEntryKind {
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isFIFO()) return 'fifo';
  if (stat.isCharacterDevice() || stat.isBlockDevice()) return 'device';
  if (stat.isSocket()) return 'socket';
  if (stat.isDirectory()) return 'directory';
  return 'unreadable';
}

function lstatOrMissing(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return undefined;
    throw err;
  }
}

function readBoundedBuffer(fd: number, maxBytes: number): Buffer | undefined {
  const buf = Buffer.allocUnsafe(maxBytes + 1);
  let total = 0;
  for (;;) {
    const n = readSync(fd, buf, total, buf.length - total, total);
    if (n === 0) return Buffer.from(buf.subarray(0, total));
    total += n;
    if (total > maxBytes) return undefined;
  }
}

function readAllowedEntry(
  rootFd: number,
  rootPath: string,
  relative: string,
  maxBytes: number,
  allowDirectoryLeaf: boolean,
): AllowedEntryRead {
  const segments = relative.split('/');
  const leafName = segments.pop()!;
  const opened: number[] = [];
  try {
    let dirFd = rootFd;
    let dirPath = rootPath;
    for (const segment of segments) {
      const next = path.join(pathThroughFd(dirFd, dirPath), segment);
      const stat = lstatOrMissing(next);
      if (stat === undefined) return { kind: 'missing' };
      if (stat.isSymbolicLink()) return { kind: 'unsafe', entry: 'symlink' };
      if (!stat.isDirectory()) return { kind: 'unsafe', entry: stat.isFile() ? 'not-a-directory' : classifyNonFile(stat) };
      dirFd = openSync(next, DIRECTORY_NOFOLLOW_FLAGS);
      opened.push(dirFd);
      dirPath = path.join(dirPath, segment);
    }

    const leaf = path.join(pathThroughFd(dirFd, dirPath), leafName);
    const stat = lstatOrMissing(leaf);
    if (stat === undefined) return { kind: 'missing' };
    if (stat.isSymbolicLink()) return { kind: 'unsafe', entry: 'symlink' };
    if (stat.isDirectory() && allowDirectoryLeaf) return { kind: 'directory-prefix' };
    if (!stat.isFile()) return { kind: 'unsafe', entry: classifyNonFile(stat) };
    if (stat.size > maxBytes) return { kind: 'unsafe', entry: 'oversize' };

    let fd: number;
    try {
      fd = openSync(leaf, FILE_OPEN_FLAGS);
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) return { kind: 'missing' };
      if (isErrnoCode(err, 'ELOOP')) return { kind: 'unsafe', entry: 'symlink' };
      if (isErrnoCode(err, 'ENXIO')) return { kind: 'unsafe', entry: 'fifo' };
      return { kind: 'unsafe', entry: 'unreadable' };
    }
    opened.push(fd);

    const held = fstatSync(fd);
    if (!held.isFile() || held.ino !== stat.ino || held.dev !== stat.dev) {
      return { kind: 'unsafe', entry: 'swapped' };
    }
    if (held.size > maxBytes) {
      return { kind: 'unsafe', entry: 'oversize' };
    }
    const bytes = readBoundedBuffer(fd, maxBytes);
    if (bytes === undefined) return { kind: 'unsafe', entry: 'oversize' };
    const mode = (held.mode & 0o100) !== 0 ? '100755' : '100644';
    return { kind: 'file', bytes, mode };
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return { kind: 'missing' };
    if (isErrnoCode(err, 'ELOOP')) return { kind: 'unsafe', entry: 'symlink' };
    if (isErrnoCode(err, 'ENOTDIR')) return { kind: 'unsafe', entry: 'not-a-directory' };
    return { kind: 'unsafe', entry: 'unreadable' };
  } finally {
    for (const fd of opened) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

function isInsideRoMount(relPath: string, roMounts: readonly string[]): boolean {
  return roMounts.some((mount) => relPath === mount || relPath.startsWith(`${mount}/`));
}

function scanUnsafeAllowedEntriesOnDisk(
  checkoutPath: string,
  allowedPaths: readonly string[],
  roMounts: readonly string[],
  baseBlobPaths: ReadonlySet<string>,
): { path: string; kind: UnsafeAllowedEntryKind } | undefined {
  const walk = (dirFull: string, relPrefix: string): { path: string; kind: UnsafeAllowedEntryKind } | undefined => {
    let entries: string[];
    try {
      entries = readdirSync(dirFull).sort();
    } catch {
      return undefined;
    }
    for (const name of entries) {
      if (name === '.git' && relPrefix === '') continue;
      const rel = relPrefix === '' ? name : `${relPrefix}/${name}`;
      if (isInsideRoMount(rel, roMounts)) continue;
      const full = path.join(dirFull, name);
      const stat = lstatOrMissing(full);
      if (stat === undefined) continue;

      if (stat.isSymbolicLink()) {
        if (isPathAllowed(rel, allowedPaths) || couldDirectoryContainAllowedPaths(rel, allowedPaths)) {
          return { path: rel, kind: 'symlink' };
        }
        continue;
      }
      if (stat.isDirectory()) {
        if (isPathAllowed(rel, allowedPaths) && baseBlobPaths.has(rel)) {
          return { path: rel, kind: 'directory' };
        }
        if (couldDirectoryContainAllowedPaths(rel, allowedPaths)) {
          const nested = walk(full, rel);
          if (nested !== undefined) return nested;
        }
        continue;
      }
      if (!stat.isFile()) {
        if (isPathAllowed(rel, allowedPaths) || couldDirectoryContainAllowedPaths(rel, allowedPaths)) {
          return { path: rel, kind: classifyNonFile(stat) };
        }
      }
    }
    return undefined;
  };
  return walk(checkoutPath, '');
}

function parseNulStatusPaths(nulStdout: string): string[] {
  if (nulStdout === '') return [];
  const tokens = nulStdout.split('\0');
  const paths: string[] = [];
  for (const token of tokens) {
    if (token.length < 4) continue;
    paths.push(token.slice(3));
  }
  return paths;
}

export function extractFilteredCandidatePatch(input: ExtractCandidatePatchInput): ExtractedCandidatePatch {
  const maxFileBytes = input.maxFileBytes ?? DEFAULT_MAX_ALLOWED_FILE_BYTES;
  const maxPatchBytes = input.maxPatchBytes ?? DEFAULT_MAX_CANDIDATE_PATCH_BYTES;
  const roMounts = (input.roMounts ?? []).map(normalizeRoMountPath);
  const canonCheckout = realpathSync(input.checkoutPath);

  const extractDir = mkdtempSync(path.join(tmpdir(), 'goal-gen-extract-'));
  const tempObjectsDir = path.join(extractDir, 'objects');
  mkdirSync(tempObjectsDir, { recursive: true, mode: 0o700 });
  const tempIndexFile = path.join(extractDir, 'index');

  const extractEnv: NodeJS.ProcessEnv = buildTargetBoundGitEnv({
    GIT_DIR: input.baseGitDir,
    GIT_WORK_TREE: canonCheckout,
    GIT_INDEX_FILE: tempIndexFile,
    GIT_OBJECT_DIRECTORY: tempObjectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(input.baseGitDir, 'objects'),
  });

  try {
    const readTreeRes = runTargetBoundGit(['read-tree', input.baseSha], canonCheckout, { env: extractEnv });
    if (readTreeRes.status !== 0) {
      throw new Error(`read-tree ${input.baseSha} failed: ${readTreeRes.stderr.trim()}`);
    }

    const lsTreeRes = runTargetBoundGit(
      ['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', '--name-only', input.baseSha],
      canonCheckout,
      { env: extractEnv },
    );
    if (lsTreeRes.status !== 0) {
      throw new Error(`ls-tree ${input.baseSha} failed: ${lsTreeRes.stderr.trim()}`);
    }
    const baseBlobPaths = new Set(
      lsTreeRes.stdout
        .split('\0')
        .filter((p) => p.length > 0),
    );

    const diskUnsafe = scanUnsafeAllowedEntriesOnDisk(canonCheckout, input.allowedPaths, roMounts, baseBlobPaths);
    if (diskUnsafe !== undefined) {
      return { ok: false, reason: 'unsafe-allowed-path', evidence: diskUnsafe };
    }

    const statusRes = runTargetBoundGit(
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.quotePath=false',
        '-c',
        'core.excludesFile=/dev/null',
        'status',
        '--porcelain',
        '-z',
        '--no-renames',
        '--untracked-files=all',
        '--ignored=traditional',
      ],
      canonCheckout,
      { env: extractEnv },
    );
    if (statusRes.status !== 0) {
      throw new Error(`git status failed: ${statusRes.stderr.trim()}`);
    }

    const statusPaths = parseNulStatusPaths(statusRes.stdout);
    const allowedCandidates = new Set<string>();
    const outOfScopeSet = new Set<string>();

    const traverseIgnoredDir = (
      dirRel: string,
    ): { path: string; kind: UnsafeAllowedEntryKind } | undefined => {
      const segments = dirRel.split('/');
      const opened: number[] = [];
      let rootDirFd: number | undefined;
      try {
        rootDirFd = openSync(canonCheckout, DIRECTORY_NOFOLLOW_FLAGS);
        let dirFd = rootDirFd;
        let dirPath = canonCheckout;
        for (const segment of segments) {
          const next = path.join(pathThroughFd(dirFd, dirPath), segment);
          const segStat = lstatOrMissing(next);
          if (segStat === undefined) return undefined;
          if (segStat.isSymbolicLink()) return { path: dirRel, kind: 'symlink' };
          if (!segStat.isDirectory()) return { path: dirRel, kind: segStat.isFile() ? 'not-a-directory' : classifyNonFile(segStat) };
          dirFd = openSync(next, DIRECTORY_NOFOLLOW_FLAGS);
          opened.push(dirFd);
          dirPath = path.join(dirPath, segment);
        }

        const walkDir = (
          currFd: number,
          currPath: string,
          relPrefix: string,
        ): { path: string; kind: UnsafeAllowedEntryKind } | undefined => {
          const currThrough = pathThroughFd(currFd, currPath);
          const entries = readdirSync(currThrough).sort();
          for (const name of entries) {
            const childRel = `${relPrefix}/${name}`;
            if (name === '.git' || childRel === '.git' || childRel.startsWith('.git/')) {
              outOfScopeSet.add(childRel);
              continue;
            }
            const childPath = path.join(currThrough, name);
            const st = lstatOrMissing(childPath);
            if (st === undefined) continue;

            if (isInsideRoMount(childRel, roMounts) && !baseBlobPaths.has(childRel)) {
              if ((st.isFile() && st.size === 0) || st.isDirectory()) {
                continue;
              }
            }

            if (st.isSymbolicLink()) {
              if (isPathAllowed(childRel, input.allowedPaths) || couldDirectoryContainAllowedPaths(childRel, input.allowedPaths)) {
                return { path: childRel, kind: 'symlink' };
              }
              outOfScopeSet.add(childRel);
              continue;
            }
            if (st.isDirectory()) {
              if (isPathAllowed(childRel, input.allowedPaths) && baseBlobPaths.has(childRel)) {
                return { path: childRel, kind: 'directory' };
              }
              if (isPathAllowed(childRel, input.allowedPaths) || couldDirectoryContainAllowedPaths(childRel, input.allowedPaths)) {
                const subFd = openSync(childPath, DIRECTORY_NOFOLLOW_FLAGS);
                opened.push(subFd);
                const nested = walkDir(subFd, path.join(currPath, name), childRel);
                if (nested !== undefined) return nested;
              } else {
                outOfScopeSet.add(`${childRel}/`);
              }
              continue;
            }
            if (st.isFile()) {
              if (isPathAllowed(childRel, input.allowedPaths)) {
                allowedCandidates.add(childRel);
              } else {
                outOfScopeSet.add(childRel);
              }
              continue;
            }
            if (isPathAllowed(childRel, input.allowedPaths)) {
              return { path: childRel, kind: classifyNonFile(st) };
            }
            outOfScopeSet.add(childRel);
          }
          return undefined;
        };

        return walkDir(dirFd, dirPath, dirRel);
      } finally {
        for (const fd of opened) {
          try {
            closeSync(fd);
          } catch {
            // already closed
          }
        }
        if (rootDirFd !== undefined) {
          try {
            closeSync(rootDirFd);
          } catch {
            // already closed
          }
        }
      }
    };

    for (const rel of statusPaths) {
      if (rel === '.git' || rel.startsWith('.git/')) continue;
      if (rel.endsWith('/')) {
        const dirRel = rel.replace(/\/+$/, '');
        if (dirRel === '' || dirRel === '.' || dirRel === '.git' || dirRel.startsWith('.git/')) continue;
        if (isInsideRoMount(dirRel, roMounts) && !baseBlobPaths.has(dirRel)) {
          const st = lstatOrMissing(path.join(canonCheckout, dirRel));
          if (st !== undefined && ((st.isFile() && st.size === 0) || st.isDirectory())) {
            continue;
          }
        }
        if (isPathAllowed(dirRel, input.allowedPaths) || couldDirectoryContainAllowedPaths(dirRel, input.allowedPaths)) {
          const dirStat = lstatOrMissing(path.join(canonCheckout, dirRel));
          if (dirStat !== undefined) {
            if (dirStat.isSymbolicLink()) {
              return { ok: false, reason: 'unsafe-allowed-path', evidence: { path: dirRel, kind: 'symlink' } };
            }
            if (dirStat.isDirectory()) {
              if (isPathAllowed(dirRel, input.allowedPaths) && baseBlobPaths.has(dirRel)) {
                return { ok: false, reason: 'unsafe-allowed-path', evidence: { path: dirRel, kind: 'directory' } };
              }
              const unsafeChild = traverseIgnoredDir(dirRel);
              if (unsafeChild !== undefined) {
                return { ok: false, reason: 'unsafe-allowed-path', evidence: unsafeChild };
              }
            } else if (isPathAllowed(dirRel, input.allowedPaths)) {
              return {
                ok: false,
                reason: 'unsafe-allowed-path',
                evidence: { path: dirRel, kind: classifyNonFile(dirStat) },
              };
            }
          }
        } else {
          outOfScopeSet.add(rel);
        }
        continue;
      }
      if (isInsideRoMount(rel, roMounts) && !baseBlobPaths.has(rel)) {
        const st = lstatOrMissing(path.join(canonCheckout, rel));
        if (st !== undefined && ((st.isFile() && st.size === 0) || st.isDirectory())) {
          continue;
        }
      }
      if (isPathAllowed(rel, input.allowedPaths)) {
        allowedCandidates.add(rel);
      } else {
        outOfScopeSet.add(rel);
      }
    }

    // Also inspect explicit non-glob allowedPaths directly so symlinked ancestors or replaced files are caught.
    for (const pattern of input.allowedPaths) {
      if (!pattern.includes('*') && !pattern.includes('?')) {
        allowedCandidates.add(pattern);
      }
    }

    const rootFd = openSync(canonCheckout, DIRECTORY_NOFOLLOW_FLAGS);
    const pendingRemovals: string[] = [];
    const pendingUpdates: Array<{ rel: string; mode: '100644' | '100755'; blobSha: string }> = [];
    try {
      for (const rel of [...allowedCandidates].sort()) {
        const allowDirLeaf = !baseBlobPaths.has(rel) && input.allowedPaths.includes(rel);
        const read = readAllowedEntry(rootFd, canonCheckout, rel, maxFileBytes, allowDirLeaf);
        if (read.kind === 'directory-prefix') {
          continue;
        }
        if (read.kind === 'unsafe') {
          return { ok: false, reason: 'unsafe-allowed-path', evidence: { path: rel, kind: read.entry } };
        }
        if (read.kind === 'missing') {
          if (baseBlobPaths.has(rel)) {
            pendingRemovals.push(rel);
          }
          continue;
        }
        const hashRes = runTargetBoundGit(['hash-object', '-w', '--stdin'], canonCheckout, {
          env: extractEnv,
          input: read.bytes,
        });
        if (hashRes.status !== 0) {
          throw new Error(`hash-object failed for ${rel}: ${hashRes.stderr.trim()}`);
        }
        pendingUpdates.push({ rel, mode: read.mode, blobSha: hashRes.stdout.trim() });
      }
      for (const rel of pendingRemovals) {
        const rmRes = runTargetBoundGit(['update-index', '--force-remove', '--', rel], canonCheckout, {
          env: extractEnv,
        });
        if (rmRes.status !== 0) {
          throw new Error(`update-index --force-remove failed for ${rel}: ${rmRes.stderr.trim()}`);
        }
      }
      for (const { rel, mode, blobSha } of pendingUpdates) {
        const updRes = runTargetBoundGit(
          ['update-index', '--add', '--cacheinfo', `${mode},${blobSha},${rel}`],
          canonCheckout,
          { env: extractEnv },
        );
        if (updRes.status !== 0) {
          throw new Error(`update-index failed for ${rel}: ${updRes.stderr.trim()}`);
        }
      }
    } finally {
      closeSync(rootFd);
    }

    const treeRes = runTargetBoundGit(['write-tree'], canonCheckout, { env: extractEnv });
    if (treeRes.status !== 0) {
      throw new Error(`write-tree failed: ${treeRes.stderr.trim()}`);
    }
    const candidateTree = treeRes.stdout.trim();

    const diffRes = runTargetBoundGitBuffer(
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'diff.noprefix=false',
        '-c',
        'diff.mnemonicPrefix=false',
        '-c',
        'core.quotePath=false',
        'diff',
        '--cached',
        '--binary',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        input.baseSha,
      ],
      canonCheckout,
      { env: extractEnv },
    );
    if (diffRes.status !== 0) {
      throw new Error(`diff --cached failed: ${diffRes.stderr.trim()}`);
    }
    if (diffRes.stdout.length > maxPatchBytes) {
      return {
        ok: false,
        reason: 'patch-too-large',
        evidence: { byteLength: diffRes.stdout.length, maxPatchBytes },
      };
    }

    const changedRes = runTargetBoundGit(
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.quotePath=false',
        'diff',
        '--cached',
        '--name-only',
        '--no-renames',
        '-z',
        input.baseSha,
      ],
      canonCheckout,
      { env: extractEnv },
    );
    if (changedRes.status !== 0) {
      throw new Error(`diff --cached --name-only failed: ${changedRes.stderr.trim()}`);
    }
    const changedAllowedPaths = [
      ...new Set(
        changedRes.stdout
          .split('\0')
          .filter((p) => p.length > 0),
      ),
    ].sort();

    return {
      ok: true,
      patch: diffRes.stdout,
      patchSha256: sha256Hex(diffRes.stdout),
      candidateTree,
      changedAllowedPaths,
      outOfScopeChanges: [...outOfScopeSet].sort(),
    };
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

const GIT_SINGLE_CHAR_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '\\': 0x5c,
  '"': 0x22,
};

function unquoteGitHeaderPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) {
    return raw;
  }
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const octal = /^[0-7]{3}/.exec(inner.slice(i + 1, i + 4));
      if (octal !== null) {
        bytes.push(Number.parseInt(octal[0]!, 8));
        i += 4;
        continue;
      }
      const next = inner[i + 1]!;
      const mapped = GIT_SINGLE_CHAR_ESCAPES[next];
      if (mapped !== undefined) {
        bytes.push(mapped);
        i += 2;
        continue;
      }
      const cp = inner.codePointAt(i + 1)!;
      const escapedChar = String.fromCodePoint(cp);
      for (const b of Buffer.from(escapedChar, 'utf8')) {
        bytes.push(b);
      }
      i += 1 + escapedChar.length;
      continue;
    }
    const cp = inner.codePointAt(i)!;
    const rawChar = String.fromCodePoint(cp);
    for (const b of Buffer.from(rawChar, 'utf8')) {
      bytes.push(b);
    }
    i += rawChar.length;
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(raw: string): string | null {
  const withoutGitTab = raw.endsWith('\t') ? raw.slice(0, -1) : raw;
  const unquoted = unquoteGitHeaderPath(withoutGitTab);
  if (unquoted === '/dev/null') return null;
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) {
    return unquoted.slice(2);
  }
  return unquoted;
}

function parseDiffGitHeader(
  rest: string,
  hints?: { readonly leftHint?: string; readonly rightHint?: string },
): { left: string; right: string } | null {
  const quotedBoth = /^"a\/((?:[^"\\]|\\.)*)" "b\/((?:[^"\\]|\\.)*)"$/.exec(rest);
  if (quotedBoth !== null) {
    return {
      left: unquoteGitHeaderPath(`"${quotedBoth[1]!}"`),
      right: unquoteGitHeaderPath(`"${quotedBoth[2]!}"`),
    };
  }
  const quotedLeft = /^"a\/((?:[^"\\]|\\.)*)" b\/(.+)$/.exec(rest);
  if (quotedLeft !== null) {
    return {
      left: unquoteGitHeaderPath(`"${quotedLeft[1]!}"`),
      right: quotedLeft[2]!,
    };
  }
  const quotedRight = /^a\/(.+) "b\/((?:[^"\\]|\\.)*)"$/.exec(rest);
  if (quotedRight !== null) {
    return {
      left: quotedRight[1]!,
      right: unquoteGitHeaderPath(`"${quotedRight[2]!}"`),
    };
  }
  if (!rest.startsWith('a/')) return null;

  if (rest.length >= 5 && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === ' ' && rest.slice(mid + 1, mid + 3) === 'b/') {
      const left = rest.slice(2, mid);
      const right = rest.slice(mid + 3);
      if (left === right) {
        return { left, right };
      }
    }
  }

  const splitIndices: number[] = [];
  let searchFrom = 2;
  while (searchFrom < rest.length) {
    const idx = rest.indexOf(' b/', searchFrom);
    if (idx === -1) break;
    if (idx > 2 && idx + 3 < rest.length) {
      splitIndices.push(idx);
    }
    searchFrom = idx + 1;
  }
  if (splitIndices.length === 0) return null;

  if (hints?.leftHint !== undefined && hints?.rightHint !== undefined) {
    for (const idx of splitIndices) {
      const left = rest.slice(2, idx);
      const right = rest.slice(idx + 3);
      if (left === hints.leftHint && right === hints.rightHint) {
        return { left, right };
      }
    }
  }
  for (const idx of splitIndices) {
    const left = rest.slice(2, idx);
    const right = rest.slice(idx + 3);
    if (left === right) {
      return { left, right };
    }
  }
  if (hints?.leftHint !== undefined) {
    for (const idx of splitIndices) {
      const left = rest.slice(2, idx);
      if (left === hints.leftHint) {
        return { left, right: rest.slice(idx + 3) };
      }
    }
  }
  if (hints?.rightHint !== undefined) {
    for (const idx of splitIndices) {
      const right = rest.slice(idx + 3);
      if (right === hints.rightHint) {
        return { left: rest.slice(2, idx), right };
      }
    }
  }
  const chosen = splitIndices[splitIndices.length - 1]!;
  return {
    left: rest.slice(2, chosen),
    right: rest.slice(chosen + 3),
  };
}

/**
 * Verifies a candidate.patch touches ONLY allowedPaths, contains no .git/** references,
 * and introduces no symlinks (120000) or gitlinks (160000). Used before git apply in verifier
 * and acceptance reproduce (TBX-R18, R21).
 */
export function assertPatchTouchesOnlyAllowedPaths(patch: Buffer, allowedPaths: readonly string[]): string[] {
  if (patch.length === 0) return [];

  const text = patch.toString('utf8');
  const touched = new Set<string>();

  type DiffParserState = 'header' | 'hunk' | 'binary';
  let state: DiffParserState = 'header';
  let oldRemaining = 0;
  let newRemaining = 0;
  let inBinaryBlock = false;
  let pendingDiffGit: { line: string; rest: string; leftHint?: string; rightHint?: string } | null = null;

  const flushPendingDiffGit = (): void => {
    if (pendingDiffGit === null) return;
    const parsedHeader = parseDiffGitHeader(pendingDiffGit.rest, {
      ...(pendingDiffGit.leftHint !== undefined ? { leftHint: pendingDiffGit.leftHint } : {}),
      ...(pendingDiffGit.rightHint !== undefined ? { rightHint: pendingDiffGit.rightHint } : {}),
    });
    if (parsedHeader === null) {
      throw new ObservedFixtureError(
        'BUNDLE_INVALID',
        `candidate.patch has unparseable diff --git header: ${pendingDiffGit.line}`,
      );
    }
    touched.add(parsedHeader.left);
    touched.add(parsedHeader.right);
    pendingDiffGit = null;
  };

  for (const line of text.split('\n')) {
    if (state === 'binary') {
      if (inBinaryBlock) {
        if (line === '') {
          inBinaryBlock = false;
        }
        continue;
      }
      if (line === '') {
        continue;
      }
      if (/^(?:literal|delta) \d+$/.test(line)) {
        inBinaryBlock = true;
        continue;
      }
      state = 'header';
    }

    if (state === 'hunk') {
      if (line.startsWith(' ')) {
        oldRemaining -= 1;
        newRemaining -= 1;
      } else if (line.startsWith('-')) {
        oldRemaining -= 1;
      } else if (line.startsWith('+')) {
        newRemaining -= 1;
      } else if (line.startsWith('\\')) {
        // "\ No newline at end of file" does not alter line counts
      } else {
        throw new ObservedFixtureError('BUNDLE_INVALID', `candidate.patch contains malformed hunk line: ${line}`);
      }
      if (oldRemaining < 0 || newRemaining < 0) {
        throw new ObservedFixtureError('BUNDLE_INVALID', 'candidate.patch contains hunk exceeding declared line counts');
      }
      if (oldRemaining === 0 && newRemaining === 0) {
        state = 'header';
      }
      continue;
    }

    if (/^(?:new file mode|old mode|new mode|deleted file mode) (?:120000|160000)\b/.test(line)) {
      throw new ObservedFixtureError('BUNDLE_INVALID', `candidate.patch contains forbidden symlink/gitlink mode: ${line}`);
    }
    if (/^index [0-9a-f]+\.\.[0-9a-f]+ (?:120000|160000)\b/.test(line)) {
      throw new ObservedFixtureError('BUNDLE_INVALID', `candidate.patch contains forbidden symlink/gitlink mode: ${line}`);
    }
    if (line.startsWith('diff --git ')) {
      flushPendingDiffGit();
      pendingDiffGit = { line, rest: line.slice('diff --git '.length) };
    } else if (line.startsWith('--- ')) {
      const p = stripDiffPrefix(line.slice(4));
      if (p !== null) {
        touched.add(p);
        if (pendingDiffGit !== null && pendingDiffGit.leftHint === undefined) {
          pendingDiffGit.leftHint = p;
        }
      }
    } else if (line.startsWith('+++ ')) {
      const p = stripDiffPrefix(line.slice(4));
      if (p !== null) {
        touched.add(p);
        if (pendingDiffGit !== null && pendingDiffGit.rightHint === undefined) {
          pendingDiffGit.rightHint = p;
        }
      }
    } else if (line.startsWith('rename from ')) {
      const p = unquoteGitHeaderPath(line.slice(12));
      touched.add(p);
      if (pendingDiffGit !== null) pendingDiffGit.leftHint = p;
    } else if (line.startsWith('rename to ')) {
      const p = unquoteGitHeaderPath(line.slice(10));
      touched.add(p);
      if (pendingDiffGit !== null) pendingDiffGit.rightHint = p;
    } else if (line.startsWith('copy from ')) {
      const p = unquoteGitHeaderPath(line.slice(10));
      touched.add(p);
      if (pendingDiffGit !== null) pendingDiffGit.leftHint = p;
    } else if (line.startsWith('copy to ')) {
      const p = unquoteGitHeaderPath(line.slice(8));
      touched.add(p);
      if (pendingDiffGit !== null) pendingDiffGit.rightHint = p;
    } else if (line === 'GIT binary patch') {
      flushPendingDiffGit();
      state = 'binary';
      inBinaryBlock = false;
    } else {
      const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunkMatch !== null) {
        flushPendingDiffGit();
        oldRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
        newRemaining = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
        if (oldRemaining > 0 || newRemaining > 0) {
          state = 'hunk';
        }
      }
    }
  }

  if (state === 'hunk') {
    throw new ObservedFixtureError('BUNDLE_INVALID', 'candidate.patch contains truncated diff hunk');
  }
  flushPendingDiffGit();

  const probeDir = mkdtempSync(path.join(tmpdir(), 'goal-gen-patch-check-'));
  try {
    const numstat = runTargetBoundGitBuffer(
      ['-c', 'core.autocrlf=false', '-c', 'core.quotePath=false', 'apply', '--numstat', '-z'],
      probeDir,
      {
        input: patch,
      },
    );
    if (numstat.status !== 0) {
      throw new ObservedFixtureError(
        'BUNDLE_INVALID',
        `candidate.patch failed numstat parse: ${numstat.stderr.trim()}`,
      );
    }
    const tokens = numstat.stdout.toString('utf8').split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok === '') continue;
      const parts = tok.split('\t');
      if (parts.length < 3) continue;
      const p = parts.slice(2).join('\t');
      if (p === '') {
        // Rename/copy format under -z: "<added>\t<deleted>\t\0<old>\0<new>\0"
        const oldPath = tokens[i + 1];
        const newPath = tokens[i + 2];
        if (oldPath) touched.add(oldPath);
        if (newPath) touched.add(newPath);
        i += 2;
      } else {
        touched.add(p);
      }
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }

  if (touched.size === 0) {
    throw new ObservedFixtureError('BUNDLE_INVALID', 'non-empty candidate.patch touches zero paths');
  }

  const sorted = [...touched].sort();
  for (const rel of sorted) {
    if (rel === '.git' || rel.startsWith('.git/') || !isPathAllowed(rel, allowedPaths)) {
      throw new ObservedFixtureError(
        'BUNDLE_INVALID',
        `candidate.patch touches unauthorized or .git path: ${rel}`,
        { path: rel, allowedPaths: [...allowedPaths] },
      );
    }
  }
  return sorted;
}
