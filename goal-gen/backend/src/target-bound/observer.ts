/**
 * Target-bound VS-04 clean-checkout observer (TBX-R6, R18, R19).
 *
 * Executes requiredChecks inside SandboxAdapter.runVerifier (bwrap --unshare-net, zero credentials,
 * MS_RDONLY roMounts), measures pre/post check trees excluding declared roMounts mountpoints,
 * verifies pre/post roMounts provenance digests, and records evidence via the installed
 * `acceptance record` CLI boundary.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AcceptanceEvidenceSchemaVersion,
  MUTATED_CANDIDATE_REASON,
  type AcceptanceEvidenceRecord,
} from '../cli/acceptance-evidence';
import { ObservedFixtureError, RunApprovalError } from '../cli/errors';
import { DIRECTORY_NOFOLLOW_FLAGS, O_NOFOLLOW_FLAG, pathThroughFd } from '../cli/fd-path';
import { sha256File, sha256Hex } from '../cli/implementation-revision';
import { RECORDER_OUTPUT_LIMIT, runBoundedArgv } from '../cli/observed-fixture-child';
import type { RecorderInvocation } from '../cli/observed-fixture-decider';
import type { ObservationFault, ObservedCheckOutcome } from '../cli/observed-fixture-observer';
import { recorderRepresentable } from '../cli/observed-fixture-command';
import { isErrnoCode } from '../cli/run-approval';
import type { SandboxAdapter, SandboxReadOnlyMount, SandboxResult } from '../sandbox/types';
import { buildTargetBoundGitEnv, runTargetBoundGit } from './checkout';
import { isSameOrInside } from '../cli/run-manifest';
import {
  doRelativePathsOverlap,
  normalizeRoMountPath,
  validateTargetBoundRoMounts,
  type TargetBoundRequiredCheck,
} from './manifest';

export interface RoMountsProvenance {
  readonly paths: string[];
  readonly provenanceDigest: string;
}

export interface TargetBoundObservationResult {
  readonly baseRevision: string;
  readonly candidateCommit: string;
  readonly candidateTree: string;
  readonly roMountsProvenanceDigest: string;
  readonly roMountsMutated: boolean;
  readonly checks: ObservedCheckOutcome[];
  readonly faults: ObservationFault[];
  readonly recorder: RecorderInvocation | null;
}

function isInsideRoMount(relPath: string, roMounts: readonly string[]): boolean {
  const norm = relPath.split(path.sep).join('/');
  return roMounts.some((mount) => norm === mount || norm.startsWith(`${mount}/`));
}

export function computeRoMountsProvenanceDigest(targetRepository: string, roMounts: readonly string[]): string {
  const normalized = [...new Set(roMounts.map(normalizeRoMountPath))].sort();
  validateTargetBoundRoMounts(targetRepository, normalized);
  let canonRepo: string;
  try {
    canonRepo = realpathSync(targetRepository);
  } catch (err) {
    throw new RunApprovalError(
      'RO_MOUNT_INVALID',
      `targetRepository '${targetRepository}' is not accessible: ${err instanceof Error ? err.message : String(err)}`,
      { targetRepository },
    );
  }
  if (normalized.length === 0) {
    return sha256Hex('roMounts:empty\n');
  }

  const lines: string[] = [];
  const visit = (mountRoot: string, full: string, rel: string): void => {
    let st: Stats;
    try {
      st = lstatSync(full);
    } catch (err) {
      throw new RunApprovalError(
        'RO_MOUNT_INVALID',
        `roMount entry disappeared during provenance digest: ${rel} (${err instanceof Error ? err.message : String(err)})`,
        { path: rel },
      );
    }
    if (st.isSymbolicLink()) {
      if (isSymlinkTargetEscaping(mountRoot, full)) {
        throw new RunApprovalError('RO_MOUNT_INVALID', `roMount contains escaping symlink: ${rel}`, {
          path: rel,
        });
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(full);
      } catch (err) {
        throw new RunApprovalError(
          'RO_MOUNT_INVALID',
          `roMount symlink disappeared during provenance digest: ${rel} (${err instanceof Error ? err.message : String(err)})`,
          { path: rel },
        );
      }
      lines.push(`S:${rel}:${linkTarget}`);
      return;
    }
    if (st.isDirectory()) {
      lines.push(`D:${rel}:${(st.mode & 0o7777).toString(8)}`);
      let children: string[];
      try {
        children = readdirSync(full).sort();
      } catch (err) {
        throw new RunApprovalError(
          'RO_MOUNT_INVALID',
          `roMount directory disappeared during provenance digest: ${rel} (${err instanceof Error ? err.message : String(err)})`,
          { path: rel },
        );
      }
      for (const child of children) {
        visit(mountRoot, path.join(full, child), `${rel}/${child}`);
      }
      return;
    }
    if (st.isFile()) {
      let digest: string;
      try {
        digest = sha256File(full);
      } catch (err) {
        throw new RunApprovalError(
          'RO_MOUNT_INVALID',
          `roMount file disappeared during provenance digest: ${rel} (${err instanceof Error ? err.message : String(err)})`,
          { path: rel },
        );
      }
      lines.push(`F:${rel}:${(st.mode & 0o7777).toString(8)}:${digest}`);
      return;
    }
    throw new RunApprovalError('RO_MOUNT_INVALID', `unsupported entry type inside roMount: ${rel}`, { path: rel });
  };

  for (const mount of normalized) {
    const mountFull = path.join(canonRepo, mount);
    let mountRoot: string;
    try {
      mountRoot = realpathSync(mountFull);
    } catch (err) {
      throw new RunApprovalError(
        'RO_MOUNT_INVALID',
        `roMount cannot be resolved during provenance digest: ${mount} (${err instanceof Error ? err.message : String(err)})`,
        { path: mount },
      );
    }
    if (mountRoot !== mountFull || !isSameOrInside(mountRoot, canonRepo) || mountRoot === canonRepo) {
      throw new RunApprovalError('RO_MOUNT_INVALID', `roMount resolves outside targetRepository: ${mount}`, {
        path: mount,
        resolvedFull: mountRoot,
      });
    }
    visit(mountRoot, mountFull, mount);
  }
  return sha256Hex(`${lines.join('\n')}\n`);
}

function walkRepoExcludingRoMounts(
  root: string,
  dir: string,
  roMounts: readonly string[],
  visit: (full: string, name: string, relPosix: string, stat: Stats) => void,
): void {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const relPosix = path.relative(root, full).split(path.sep).join('/');
    if (dir === root && name === '.git') continue;
    if (isInsideRoMount(relPosix, roMounts)) continue;
    const stat = lstatSync(full);
    visit(full, name, relPosix, stat);
    if (stat.isDirectory() && name !== '.git') {
      walkRepoExcludingRoMounts(root, full, roMounts, visit);
    }
  }
}

interface CommitTreeMetadata {
  readonly trackedRoMounts: ReadonlySet<string>;
  readonly trackedGitlinks: ReadonlyMap<string, Buffer>;
}

function readCommitTreeMetadata(
  metaGitDir: string,
  metaCwd: string,
  candidateCommit: string,
  roMounts: readonly string[],
): CommitTreeMetadata {
  const res = runTargetBoundGit(
    [`--git-dir=${metaGitDir}`, '-c', 'core.quotePath=false', 'ls-tree', '--full-tree', '-r', '-z', candidateCommit],
    metaCwd,
    { env: buildTargetBoundGitEnv({ GIT_DIR: metaGitDir }) },
  );
  if (res.status !== 0) {
    throw new Error(`ls-tree failed for ${candidateCommit}: ${res.stderr.trim()}`);
  }
  const trackedRoMounts = new Set<string>();
  const trackedGitlinks = new Map<string, Buffer>();

  for (const record of res.stdout.split('\0')) {
    if (record === '') continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) {
      throw new Error(`unexpected ls-tree record format: ${record}`);
    }
    const header = record.slice(0, tabIdx);
    const entryPath = record.slice(tabIdx + 1);
    const parts = header.split(' ');
    if (parts.length !== 3) {
      throw new Error(`unexpected ls-tree header format: ${header}`);
    }
    const mode = parts[0]!;
    const type = parts[1]!;
    const oidHex = parts[2]!;

    for (const mount of roMounts) {
      if (entryPath === mount || entryPath.startsWith(`${mount}/`)) {
        trackedRoMounts.add(mount);
      }
    }
    if (mode === '160000') {
      if (type !== 'commit' || !/^[0-9a-f]{40}$/.test(oidHex)) {
        throw new Error(`invalid gitlink entry in ${candidateCommit}: ${record}`);
      }
      trackedGitlinks.set(entryPath, Buffer.from(oidHex, 'hex'));
    }
  }

  return { trackedRoMounts, trackedGitlinks };
}

function readCandidateChangedPaths(
  metaGitDir: string,
  metaCwd: string,
  baseSha: string,
  candidateCommit: string,
): string[] {
  if (baseSha === candidateCommit) return [];
  const res = runTargetBoundGit(
    [
      `--git-dir=${metaGitDir}`,
      '-c',
      'core.quotePath=false',
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      '--no-renames',
      '-z',
      baseSha,
      candidateCommit,
    ],
    metaCwd,
    { env: buildTargetBoundGitEnv({ GIT_DIR: metaGitDir }) },
  );
  if (res.status !== 0) {
    throw new Error(`diff-tree failed for ${baseSha}..${candidateCommit}: ${res.stderr.trim()}`);
  }
  return res.stdout.split('\0').filter((p) => p.length > 0);
}

function findEmptyDirsExcludingRoMounts(
  repo: string,
  roMounts: readonly string[],
  trackedGitlinks: ReadonlyMap<string, Buffer>,
): string[] {
  const found: string[] = [];
  walkRepoExcludingRoMounts(repo, repo, roMounts, (full, _name, relPosix, stat) => {
    if (!stat.isDirectory()) return;
    if (trackedGitlinks.has(relPosix)) return;
    if (readdirSync(full).length === 0) found.push(relPosix);
  });
  return found;
}

function findNestedGitExcludingRoMounts(repo: string, roMounts: readonly string[]): string[] {
  const found: string[] = [];
  walkRepoExcludingRoMounts(repo, repo, roMounts, (_full, name, relPosix) => {
    if (name === '.git') found.push(relPosix);
  });
  return found;
}

const MAX_SYMLINK_HOPS = 40;

function isSymlinkTargetEscaping(canonRoot: string, symlinkFullPath: string): boolean {
  let initialTarget: string;
  try {
    initialTarget = readlinkSync(symlinkFullPath);
  } catch {
    return true;
  }
  if (initialTarget === '' || initialTarget.includes('\0') || path.isAbsolute(initialTarget)) {
    return true;
  }

  let current = path.dirname(symlinkFullPath);
  if (!isSameOrInside(current, canonRoot)) {
    return true;
  }

  const queue = initialTarget.split('/');
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      if (current === path.parse(current).root) {
        return true;
      }
      current = path.dirname(current);
      if (!isSameOrInside(current, canonRoot)) {
        return true;
      }
      continue;
    }

    const next = path.join(current, seg);
    if (!isSameOrInside(next, canonRoot)) {
      return true;
    }

    let st: Stats;
    try {
      st = lstatSync(next);
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        current = next;
        continue;
      }
      return true;
    }

    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        return true;
      }
      let subTarget: string;
      try {
        subTarget = readlinkSync(next);
      } catch {
        return true;
      }
      if (subTarget === '' || subTarget.includes('\0') || path.isAbsolute(subTarget)) {
        return true;
      }
      queue.unshift(...subTarget.split('/'));
      continue;
    }

    if (st.isDirectory()) {
      current = next;
      continue;
    }

    if (queue.some((rest) => rest !== '' && rest !== '.')) {
      return true;
    }
    current = next;
  }

  return !isSameOrInside(current, canonRoot);
}

function findEscapingSymlinksExcludingRoMounts(repo: string, roMounts: readonly string[]): string[] {
  const found: string[] = [];
  const canonRoot = realpathSync(repo);
  walkRepoExcludingRoMounts(canonRoot, canonRoot, roMounts, (full, _name, relPosix, stat) => {
    if (!stat.isSymbolicLink()) return;
    if (isSymlinkTargetEscaping(canonRoot, full)) {
      found.push(relPosix);
    }
  });
  return found;
}

function validateRootDotGit(canonCheckout: string): ObservationFault | undefined {
  const dotGitPath = path.join(canonCheckout, '.git');
  let st: Stats;
  try {
    st = lstatSync(dotGitPath);
  } catch (err) {
    return {
      code: 'INVALID_GIT_DIR',
      message: `checkout .git is missing or unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (st.isSymbolicLink()) {
    return {
      code: 'ESCAPING_SYMLINK',
      message: 'checkout .git must be a directory, not a symlink',
    };
  }
  if (!st.isDirectory()) {
    return {
      code: 'INVALID_GIT_DIR',
      message: 'checkout .git is not a directory',
    };
  }
  let fd: number | undefined;
  try {
    fd = openSync(dotGitPath, DIRECTORY_NOFOLLOW_FLAGS);
    const held = fstatSync(fd);
    if (!held.isDirectory() || held.dev !== st.dev || held.ino !== st.ino) {
      return {
        code: 'INVALID_GIT_DIR',
        message: 'checkout .git changed during validation',
      };
    }
  } catch (err) {
    return {
      code: 'INVALID_GIT_DIR',
      message: `checkout .git could not be opened safely: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
  return undefined;
}

function isGitlinkDirectoryClean(canonCheckout: string, gitlinkRel: string): boolean {
  const segments = gitlinkRel.split('/');
  const opened: number[] = [];
  try {
    let dirFd = openSync(canonCheckout, DIRECTORY_NOFOLLOW_FLAGS);
    opened.push(dirFd);
    let dirPath = canonCheckout;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      const viaFd = path.join(pathThroughFd(dirFd, dirPath), seg);
      const st = lstatSync(viaFd);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return false;
      }
      const nextFd = openSync(viaFd, DIRECTORY_NOFOLLOW_FLAGS);
      opened.push(nextFd);
      const held = fstatSync(nextFd);
      if (!held.isDirectory() || held.dev !== st.dev || held.ino !== st.ino) {
        return false;
      }
      dirFd = nextFd;
      dirPath = path.join(dirPath, seg);
    }
    const entries = readdirSync(pathThroughFd(dirFd, dirPath));
    return entries.length === 0;
  } catch {
    return false;
  } finally {
    for (let i = opened.length - 1; i >= 0; i -= 1) {
      try {
        closeSync(opened[i]!);
      } catch {
        // already closed
      }
    }
  }
}

function submoduleExtraPaths(
  canonCheckout: string,
  roMounts: readonly string[],
  trackedGitlinks: ReadonlyMap<string, Buffer>,
): string[] {
  const dirty: string[] = [];
  for (const gitlink of trackedGitlinks.keys()) {
    if (isInsideRoMount(gitlink, roMounts)) continue;
    if (!isGitlinkDirectoryClean(canonCheckout, gitlink)) {
      dirty.push(gitlink);
    }
  }
  return dirty;
}

function realIndexDirty(repo: string): boolean {
  if (validateRootDotGit(repo) !== undefined) {
    return true;
  }
  const cached = runTargetBoundGit(
    ['-C', repo, 'diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv'],
    repo,
  );
  return cached.status !== 0;
}

function collectPreconditionFaultsExcludingRoMounts(
  repo: string,
  roMounts: readonly string[],
  trackedGitlinks: ReadonlyMap<string, Buffer>,
): ObservationFault[] {
  const faults: ObservationFault[] = [];
  const rootGitFault = validateRootDotGit(repo);
  if (rootGitFault !== undefined) {
    faults.push(rootGitFault);
  } else if (realIndexDirty(repo)) {
    faults.push({ code: 'REAL_INDEX_DIRTY', message: 'real index is not clean before observation' });
  }
  const empty = findEmptyDirsExcludingRoMounts(repo, roMounts, trackedGitlinks);
  if (empty.length > 0) {
    faults.push({ code: 'EMPTY_DIRECTORY', message: `empty directories before measurement: ${empty.join(', ')}` });
  }
  const nested = findNestedGitExcludingRoMounts(repo, roMounts);
  if (nested.length > 0) {
    faults.push({ code: 'EMBEDDED_REPOSITORY', message: `nested .git before measurement: ${nested.join(', ')}` });
  }
  const escaping = findEscapingSymlinksExcludingRoMounts(repo, roMounts);
  if (escaping.length > 0) {
    faults.push({ code: 'ESCAPING_SYMLINK', message: `escaping symlink: ${escaping.join(', ')}` });
  }
  const dirtySubs = submoduleExtraPaths(repo, roMounts, trackedGitlinks);
  if (dirtySubs.length > 0) {
    faults.push({ code: 'SUBMODULE_DIRTY', message: `dirty or extra-path submodule: ${dirtySubs.join(', ')}` });
  }
  return faults;
}

function leftoverMutationReasonExcludingRoMounts(
  repo: string,
  roMounts: readonly string[],
  trackedGitlinks: ReadonlyMap<string, Buffer>,
): string | undefined {
  if (validateRootDotGit(repo) !== undefined) return MUTATED_CANDIDATE_REASON;
  if (findEmptyDirsExcludingRoMounts(repo, roMounts, trackedGitlinks).length > 0) return MUTATED_CANDIDATE_REASON;
  if (findNestedGitExcludingRoMounts(repo, roMounts).length > 0) return MUTATED_CANDIDATE_REASON;
  if (findEscapingSymlinksExcludingRoMounts(repo, roMounts).length > 0) return MUTATED_CANDIDATE_REASON;
  if (submoduleExtraPaths(repo, roMounts, trackedGitlinks).length > 0) return MUTATED_CANDIDATE_REASON;
  return undefined;
}

const FILE_OPEN_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | (fsConstants.O_NONBLOCK ?? 0);
const TREE_READ_CHUNK_BYTES = 65_536;

interface GitTreeEntry {
  readonly name: string;
  readonly mode: '100644' | '100755' | '120000' | '40000' | '160000';
  readonly isDir: boolean;
  readonly sha1Raw: Buffer;
}

function isUntrackedRoMount(
  relPosix: string,
  roMounts: readonly string[],
  trackedRoMounts: ReadonlySet<string>,
): boolean {
  return roMounts.some(
    (mount) => !trackedRoMounts.has(mount) && (relPosix === mount || relPosix.startsWith(`${mount}/`)),
  );
}

function hashGitBlobBytes(bytes: Buffer): Buffer {
  return createHash('sha1')
    .update(`blob ${bytes.length}\0`, 'utf8')
    .update(bytes)
    .digest();
}

function hashRegularFileBlob(fd: number, expectedSize: number, relPosix: string): Buffer {
  const hash = createHash('sha1');
  hash.update(`blob ${expectedSize}\0`, 'utf8');
  const buf = Buffer.allocUnsafe(TREE_READ_CHUNK_BYTES);
  let totalRead = 0;
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    hash.update(buf.subarray(0, n));
    totalRead += n;
    if (totalRead > expectedSize) {
      throw new Error(`file ${relPosix} grew during tree measurement`);
    }
  }
  if (totalRead !== expectedSize) {
    throw new Error(`file ${relPosix} size changed during tree measurement (${totalRead} !== ${expectedSize})`);
  }
  return hash.digest();
}

function treeEntrySortKey(entry: GitTreeEntry): Buffer {
  return Buffer.from(entry.isDir ? `${entry.name}/` : entry.name, 'utf8');
}

function hashDirectoryTree(
  dirFd: number,
  dirPath: string,
  relPrefix: string,
  roMounts: readonly string[],
  trackedRoMounts: ReadonlySet<string>,
  trackedGitlinks: ReadonlyMap<string, Buffer>,
): Buffer | undefined {
  const dirViaFd = pathThroughFd(dirFd, dirPath);
  const names = readdirSync(dirViaFd);
  const entries: GitTreeEntry[] = [];

  for (const name of names) {
    if (relPrefix === '' && name === '.git') continue;
    const relPosix = relPrefix === '' ? name : `${relPrefix}/${name}`;
    if (isUntrackedRoMount(relPosix, roMounts, trackedRoMounts)) continue;
    if (name === '.git') {
      throw new Error(`nested .git entry encountered during tree measurement: ${relPosix}`);
    }

    const entryViaFd = path.join(dirViaFd, name);
    const entryFallback = path.join(dirPath, name);
    const st = lstatSync(entryViaFd);

    const gitlinkOid = trackedGitlinks.get(relPosix);
    if (gitlinkOid !== undefined) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`tracked gitlink ${relPosix} is not a directory`);
      }
      const subFd = openSync(entryViaFd, DIRECTORY_NOFOLLOW_FLAGS);
      try {
        const held = fstatSync(subFd);
        if (!held.isDirectory() || held.dev !== st.dev || held.ino !== st.ino) {
          throw new Error(`tracked gitlink ${relPosix} changed during tree measurement`);
        }
        if (readdirSync(pathThroughFd(subFd, entryFallback)).length > 0) {
          throw new Error(`tracked gitlink ${relPosix} is not empty`);
        }
      } finally {
        try {
          closeSync(subFd);
        } catch {
          // already closed
        }
      }
      entries.push({ name, mode: '160000', isDir: false, sha1Raw: gitlinkOid });
      continue;
    }

    if (st.isSymbolicLink()) {
      const target = readlinkSync(entryViaFd, 'buffer');
      entries.push({
        name,
        mode: '120000',
        isDir: false,
        sha1Raw: hashGitBlobBytes(target),
      });
      continue;
    }

    if (st.isDirectory()) {
      const subFd = openSync(entryViaFd, DIRECTORY_NOFOLLOW_FLAGS);
      let childTreeSha1: Buffer | undefined;
      try {
        const held = fstatSync(subFd);
        if (!held.isDirectory() || held.dev !== st.dev || held.ino !== st.ino) {
          throw new Error(`directory ${relPosix} changed during tree measurement`);
        }
        childTreeSha1 = hashDirectoryTree(
          subFd,
          entryFallback,
          relPosix,
          roMounts,
          trackedRoMounts,
          trackedGitlinks,
        );
      } finally {
        try {
          closeSync(subFd);
        } catch {
          // already closed
        }
      }
      if (childTreeSha1 !== undefined) {
        entries.push({ name, mode: '40000', isDir: true, sha1Raw: childTreeSha1 });
      }
      continue;
    }

    if (st.isFile()) {
      const fileFd = openSync(entryViaFd, FILE_OPEN_FLAGS);
      try {
        const held = fstatSync(fileFd);
        if (!held.isFile() || held.dev !== st.dev || held.ino !== st.ino) {
          throw new Error(`file ${relPosix} changed during tree measurement`);
        }
        const sha1Raw = hashRegularFileBlob(fileFd, held.size, relPosix);
        const mode: '100644' | '100755' = (held.mode & 0o100) !== 0 ? '100755' : '100644';
        entries.push({ name, mode, isDir: false, sha1Raw });
      } finally {
        try {
          closeSync(fileFd);
        } catch {
          // already closed
        }
      }
      continue;
    }

    throw new Error(`unsupported filesystem entry type during tree measurement: ${relPosix}`);
  }

  if (relPrefix !== '' && entries.length === 0) {
    return undefined;
  }

  entries.sort((a, b) => Buffer.compare(treeEntrySortKey(a), treeEntrySortKey(b)));
  const body = Buffer.concat(
    entries.map((entry) => Buffer.concat([Buffer.from(`${entry.mode} ${entry.name}\0`, 'utf8'), entry.sha1Raw])),
  );
  return createHash('sha1')
    .update(`tree ${body.length}\0`, 'utf8')
    .update(body)
    .digest();
}

function measureTreeExcludingRoMounts(
  repo: string,
  roMounts: readonly string[],
  trackedRoMounts: ReadonlySet<string>,
  trackedGitlinks: ReadonlyMap<string, Buffer>,
): string {
  const rootFd = openSync(repo, DIRECTORY_NOFOLLOW_FLAGS);
  try {
    const held = fstatSync(rootFd);
    if (!held.isDirectory()) {
      throw new Error(`checkoutPath is not a directory: ${repo}`);
    }
    const dotGitPath = path.join(pathThroughFd(rootFd, repo), '.git');
    const dotGitStat = lstatSync(dotGitPath);
    if (dotGitStat.isSymbolicLink() || !dotGitStat.isDirectory()) {
      throw new Error('checkout .git must be a directory');
    }
    const dotGitFd = openSync(dotGitPath, DIRECTORY_NOFOLLOW_FLAGS);
    try {
      const dotGitHeld = fstatSync(dotGitFd);
      if (!dotGitHeld.isDirectory() || dotGitHeld.dev !== dotGitStat.dev || dotGitHeld.ino !== dotGitStat.ino) {
        throw new Error('checkout .git changed during tree measurement');
      }
    } finally {
      try {
        closeSync(dotGitFd);
      } catch {
        // already closed
      }
    }
    const rootTree = hashDirectoryTree(rootFd, repo, '', roMounts, trackedRoMounts, trackedGitlinks);
    if (rootTree === undefined) {
      throw new Error('unexpected undefined root tree hash');
    }
    return rootTree.toString('hex');
  } finally {
    try {
      closeSync(rootFd);
    } catch {
      // already closed
    }
  }
}

function notRunRow(check: TargetBoundRequiredCheck, reason: string): ObservedCheckOutcome {
  return {
    id: check.id,
    command: check.command,
    cwd: check.cwd,
    status: 'not-run',
    reason,
  };
}

function goalGenBin(): string {
  return fileURLToPath(new URL('../../../bin/goal-gen.mjs', import.meta.url));
}

function omitUndefined<T extends Record<string, unknown>>(row: T): T {
  const entries = Object.entries(row).filter(([, value]) => value !== undefined);
  return Object.fromEntries(entries) as T;
}

export function buildTargetBoundRecorderFixture(input: {
  baseSha: string;
  candidateCommit: string;
  candidateTree: string;
  requiredChecks: readonly TargetBoundRequiredCheck[];
  outcomes: readonly ObservedCheckOutcome[];
}): Record<string, unknown> {
  const identity = { kind: 'commit' as const, value: input.candidateCommit };
  return {
    schemaVersion: AcceptanceEvidenceSchemaVersion,
    baseRevision: input.baseSha,
    candidateIdentity: identity,
    candidateTree: input.candidateTree,
    requiredChecks: input.requiredChecks.map((check) => ({
      id: check.id,
      command: check.command,
      cwd: check.cwd,
    })),
    checks: input.outcomes.map((row) =>
      omitUndefined({
        id: row.id,
        status: row.status,
        command: row.command,
        cwd: row.cwd,
        candidateIdentity: identity,
        preCheckTree: row.preCheckTree,
        postCheckTree: row.postCheckTree,
        exitStatus: row.exitStatus,
        reason: row.reason,
        signal: row.signal,
      }),
    ),
  };
}

const NON_EXECUTABLE_SHELL_TOKENS = new Set([
  '.',
  '..',
  ':',
  '!',
  '{',
  '}',
  '(',
  ')',
  ';',
  '&',
  '|',
  '&&',
  '||',
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'in',
  'export',
  'unset',
  'readonly',
  'local',
  'set',
  'shift',
  'eval',
  'exec',
  'source',
  'command',
  'builtin',
  'cd',
  'exit',
  'return',
  'break',
  'continue',
  'trap',
  'wait',
  'times',
  'umask',
  'alias',
  'unalias',
]);

function isSafeSentinelBinName(binName: string): boolean {
  if (binName.length === 0) return false;
  if (binName === '.' || binName === '..') return false;
  if (binName.includes('/') || binName.includes('\\') || binName.includes('\0')) return false;
  if (NON_EXECUTABLE_SHELL_TOKENS.has(binName)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(binName)) return false;
  if (/^[;&|()<>{}]/.test(binName)) return false;
  return true;
}

function writeSafeSentinel(dir: string, name: string, marker: string): void {
  if (!isSafeSentinelBinName(name)) {
    throw new Error(`unsafe sentinel executable name: ${name}`);
  }
  const resolvedDir = path.resolve(dir);
  const filePath = path.resolve(resolvedDir, name);
  if (path.dirname(filePath) !== resolvedDir) {
    throw new Error(`sentinel path escapes sentinel directory: ${name}`);
  }
  const quotedMarker = `'${marker.replace(/'/g, `'\\''`)}'`;
  writeFileSync(filePath, `#!/bin/sh\nprintf invoked > ${quotedMarker}\nexit 97\n`, {
    encoding: 'utf8',
    mode: 0o755,
  });
  chmodSync(filePath, 0o755);
}

export async function invokeTargetBoundRecorder(
  fixture: Record<string, unknown>,
): Promise<RecorderInvocation> {
  const work = await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-recorder-'));
  try {
    const fixturePath = path.join(work, 'fixture.json');
    const sentinel = path.join(work, 'sentinel-bin');
    mkdirSync(sentinel);
    writeFileSync(fixturePath, `${JSON.stringify(fixture)}\n`, 'utf8');
    const gitMarker = path.join(work, 'git-invoked');
    writeSafeSentinel(sentinel, 'git', gitMarker);

    const commandMarkers: string[] = [];
    const required = Array.isArray(fixture.requiredChecks) ? fixture.requiredChecks : [];
    for (let idx = 0; idx < required.length; idx += 1) {
      const entry = required[idx];
      if (typeof entry !== 'object' || entry === null) continue;
      const command = (entry as { command?: unknown }).command;
      if (typeof command === 'string' && command.length > 0 && !command.includes('/') && !command.includes('\0')) {
        const binName = command.trim().split(/\s+/)[0] ?? '';
        if (isSafeSentinelBinName(binName) && binName !== 'git') {
          const marker = path.join(work, `cmd-${idx}-invoked`);
          commandMarkers.push(marker);
          writeSafeSentinel(sentinel, binName, marker);
        }
      }
    }

    const env: NodeJS.ProcessEnv = {
      PATH: `${sentinel}${path.delimiter}${path.dirname(process.execPath)}`,
      HOME: work,
      TMPDIR: work,
      LANG: 'C',
      GOAL_GEN_DISPOSABLE_OBSERVER: '1',
    };
    const run = await runBoundedArgv({
      argv: [process.execPath, goalGenBin(), 'acceptance', 'record', fixturePath, '--json'],
      cwd: work,
      env,
      timeoutMs: 20_000,
      outputLimit: RECORDER_OUTPUT_LIMIT,
    });
    if (run.spawnError !== undefined) {
      throw new ObservedFixtureError('RECORDER_INVOKE_FAILED', run.spawnError);
    }
    if (run.timedOut || run.stdoutTruncated || run.stderrTruncated) {
      throw new ObservedFixtureError(
        'RECORDER_INVOKE_FAILED',
        run.timedOut ? 'recorder subprocess exceeded deadline' : 'recorder subprocess output exceeded bound',
      );
    }
    if (existsSync(gitMarker) || commandMarkers.some((marker) => existsSync(marker))) {
      throw new ObservedFixtureError('RECORDER_INVOKE_FAILED', 'recorder invoked git or fixture command sentinel');
    }
    if (run.signal !== undefined || typeof run.exitStatus !== 'number') {
      throw new ObservedFixtureError(
        'RECORDER_INVOKE_FAILED',
        run.signal !== undefined
          ? `recorder subprocess killed by ${run.signal}`
          : 'recorder subprocess exited without a numeric status',
      );
    }
    let record: AcceptanceEvidenceRecord | undefined;
    if (run.exitStatus === 0 && run.stdout.trim() !== '') {
      try {
        record = JSON.parse(run.stdout) as AcceptanceEvidenceRecord;
      } catch {
        record = undefined;
      }
    }
    return { exit: run.exitStatus, stdout: run.stdout, stderr: run.stderr, record };
  } catch (err) {
    if (err instanceof ObservedFixtureError) throw err;
    throw new ObservedFixtureError(
      'RECORDER_INVOKE_FAILED',
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export interface ObserveTargetBoundCheckoutInput {
  readonly checkoutPath: string;
  readonly engineGitDir?: string;
  readonly baseSha: string;
  readonly candidateCommit: string;
  readonly candidateTree: string;
  readonly requiredChecks: readonly TargetBoundRequiredCheck[];
  readonly roMounts: readonly string[];
  readonly candidateChangedPaths?: readonly string[];
  readonly targetRepository: string;
  readonly sandbox: SandboxAdapter;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly extraRoBinds?: readonly SandboxReadOnlyMount[];
  readonly safeEnv?: Readonly<Record<string, string | undefined>>;
  readonly recorderInvoker?: (fixture: Record<string, unknown>) => Promise<RecorderInvocation>;
}

function outcomeFromSandboxResult(
  check: TargetBoundRequiredCheck,
  preCheckTree: string,
  postCheckTree: string | undefined,
  leftover: string | undefined,
  run: SandboxResult,
): ObservedCheckOutcome {
  if (run.killReason === 'sandbox-unavailable') {
    return notRunRow(check, `never-launched: sandbox-unavailable: ${run.stderr || 'SANDBOX_UNAVAILABLE'}`);
  }
  if (run.killReason === 'spawn-error') {
    return notRunRow(check, `never-launched: spawn failed: ${run.spawnErrorMessage ?? 'spawn-error'}`);
  }

  const mutatedTrees = postCheckTree !== undefined && postCheckTree !== preCheckTree;
  const truncated = run.stdoutTruncated === true || run.stderrTruncated === true;
  const rawExitStatus = run.exitCode === null ? undefined : run.exitCode;
  const rawSignal = run.signal === null ? undefined : run.signal;
  const baseRow: ObservedCheckOutcome = {
    id: check.id,
    command: check.command,
    cwd: check.cwd,
    status: 'blocked',
    preCheckTree,
    postCheckTree,
    ...(run.killReason === 'timeout' ? { deadlineExceeded: true } : {}),
    ...(truncated ? { outputTruncated: true } : {}),
    ...(rawExitStatus !== undefined ? { rawExitStatus } : {}),
    ...(rawSignal !== undefined ? { rawSignal } : {}),
    ...(run.stdout !== '' ? { stdout: run.stdout } : {}),
    ...(run.stderr !== '' ? { stderr: run.stderr } : {}),
  };

  if (leftover !== undefined || mutatedTrees) {
    return {
      ...baseRow,
      reason: MUTATED_CANDIDATE_REASON,
      ...(rawSignal !== undefined ? { signal: rawSignal } : typeof rawExitStatus === 'number' ? { exitStatus: rawExitStatus } : {}),
    };
  }
  if (run.killReason === 'sandbox-error') {
    return { ...baseRow, reason: run.sandboxErrorMessage ?? 'sandbox-error' };
  }
  if (run.killReason === 'timeout') {
    return { ...baseRow, reason: 'deadline-exceeded', ...(rawSignal !== undefined ? { signal: rawSignal } : {}) };
  }
  if (run.killReason === 'cancel') {
    return { ...baseRow, reason: 'cancelled', ...(rawSignal !== undefined ? { signal: rawSignal } : {}) };
  }
  if (truncated) {
    return { ...baseRow, reason: 'output-truncated' };
  }
  if (postCheckTree === undefined) {
    return { ...baseRow, reason: 'missing post-check measurement' };
  }
  if (rawSignal !== undefined) {
    return { ...baseRow, signal: rawSignal, reason: `killed by ${rawSignal}` };
  }
  if (run.exitCode === 0) {
    return {
      id: check.id,
      command: check.command,
      cwd: check.cwd,
      status: 'passed',
      preCheckTree,
      postCheckTree,
      exitStatus: 0,
      ...(run.stdout !== '' ? { stdout: run.stdout } : {}),
      ...(run.stderr !== '' ? { stderr: run.stderr } : {}),
    };
  }
  return {
    id: check.id,
    command: check.command,
    cwd: check.cwd,
    status: 'failed',
    preCheckTree,
    postCheckTree,
    exitStatus: run.exitCode ?? 1,
    ...(run.stdout !== '' ? { stdout: run.stdout } : {}),
    ...(run.stderr !== '' ? { stderr: run.stderr } : {}),
  };
}

export async function observeTargetBoundCheckout(
  input: ObserveTargetBoundCheckoutInput,
): Promise<TargetBoundObservationResult> {
  const roMounts = [...new Set(input.roMounts.map(normalizeRoMountPath))].sort();
  const canonRepo = realpathSync(input.targetRepository);
  const rawCheckout = path.resolve(input.checkoutPath);
  const canonCheckout = realpathSync(rawCheckout);

  let metaGitDir: string;
  let metaCwd: string;
  if (input.engineGitDir !== undefined) {
    const rawEngineGitDir = path.resolve(input.engineGitDir);
    if (isSameOrInside(rawEngineGitDir, canonCheckout) || isSameOrInside(rawEngineGitDir, rawCheckout)) {
      throw new Error(`engineGitDir must be outside checkoutPath: ${rawEngineGitDir}`);
    }
    if (lstatSync(rawEngineGitDir).isSymbolicLink()) {
      throw new Error(`engineGitDir must not be a symlink: ${rawEngineGitDir}`);
    }
    const canonEngineGitDir = realpathSync(rawEngineGitDir);
    if (!statSync(canonEngineGitDir).isDirectory()) {
      throw new Error(`engineGitDir is not a directory: ${canonEngineGitDir}`);
    }
    if (isSameOrInside(canonEngineGitDir, canonCheckout)) {
      throw new Error(`engineGitDir must be outside checkoutPath: ${canonEngineGitDir}`);
    }
    metaGitDir = canonEngineGitDir;
    metaCwd = path.dirname(canonEngineGitDir);
  } else {
    metaGitDir = path.join(canonCheckout, '.git');
    metaCwd = canonCheckout;
  }

  const preRoMountsDigest = computeRoMountsProvenanceDigest(canonRepo, roMounts);
  const rootGitFault = validateRootDotGit(canonCheckout);
  if (rootGitFault !== undefined) {
    return {
      baseRevision: input.baseSha,
      candidateCommit: input.candidateCommit,
      candidateTree: input.candidateTree,
      roMountsProvenanceDigest: preRoMountsDigest,
      roMountsMutated: false,
      checks: [],
      faults: [rootGitFault],
      recorder: null,
    };
  }
  const { trackedRoMounts, trackedGitlinks } = readCommitTreeMetadata(
    metaGitDir,
    metaCwd,
    input.candidateCommit,
    roMounts,
  );
  const preFaults = collectPreconditionFaultsExcludingRoMounts(canonCheckout, roMounts, trackedGitlinks);
  if (roMounts.length > 0) {
    const changedPaths = new Set<string>([
      ...readCandidateChangedPaths(metaGitDir, metaCwd, input.baseSha, input.candidateCommit),
      ...(input.candidateChangedPaths ?? []),
    ]);
    for (const rel of [...changedPaths].sort()) {
      const overlappingMount = roMounts.find((mount) => doRelativePathsOverlap(rel, mount));
      if (overlappingMount !== undefined) {
        preFaults.push({
          code: 'RO_MOUNT_MASKED_CHANGE',
          message: `candidate change '${rel}' overlaps read-only mount '${overlappingMount}'`,
        });
      }
    }
  }
  if (preFaults.length > 0) {
    return {
      baseRevision: input.baseSha,
      candidateCommit: input.candidateCommit,
      candidateTree: input.candidateTree,
      roMountsProvenanceDigest: preRoMountsDigest,
      roMountsMutated: false,
      checks: [],
      faults: preFaults,
      recorder: null,
    };
  }

  const mappedRoMounts: SandboxReadOnlyMount[] = roMounts.map((rel) => ({
    source: path.join(canonRepo, rel),
    target: path.join(canonCheckout, rel),
  }));

  const checks: ObservedCheckOutcome[] = [];
  let stopped = false;
  let stopReason = '';

  for (const check of input.requiredChecks) {
    if (stopped) {
      checks.push(notRunRow(check, `never-launched: ${stopReason}`));
      continue;
    }

    const checkCwd = path.resolve(canonCheckout, check.cwd);
    let canonCheckCwd: string | undefined;
    try {
      if (isSameOrInside(checkCwd, canonCheckout) && existsSync(checkCwd) && lstatSync(checkCwd).isDirectory()) {
        canonCheckCwd = realpathSync(checkCwd);
      }
    } catch {
      canonCheckCwd = undefined;
    }
    if (
      canonCheckCwd === undefined ||
      canonCheckCwd !== checkCwd ||
      !isSameOrInside(canonCheckCwd, canonCheckout) ||
      !statSync(canonCheckCwd).isDirectory()
    ) {
      checks.push(notRunRow(check, `never-launched: check cwd does not exist inside checkout: ${check.cwd}`));
      stopped = true;
      stopReason = 'stopped after a check could not be launched';
      continue;
    }

    let preCheckTree: string;
    try {
      preCheckTree = measureTreeExcludingRoMounts(canonCheckout, roMounts, trackedRoMounts, trackedGitlinks);
    } catch (err) {
      checks.push(
        notRunRow(check, `never-launched: pre-measurement failed: ${err instanceof Error ? err.message : String(err)}`),
      );
      stopped = true;
      stopReason = 'stopped after pre-measurement failure';
      continue;
    }
    if (preCheckTree !== input.candidateTree) {
      checks.push({
        id: check.id,
        command: check.command,
        cwd: check.cwd,
        status: 'blocked',
        preCheckTree,
        reason: 'preCheckTree does not equal candidateTree',
      });
      stopped = true;
      stopReason = 'stopped after preCheckTree mismatch';
      continue;
    }

    const sandboxResult = await input.sandbox.runVerifier(
      {
        checkoutPath: canonCheckout,
        roMounts: mappedRoMounts,
        ...(input.extraRoBinds !== undefined ? { extraRoBinds: input.extraRoBinds } : {}),
        ...(input.safeEnv !== undefined ? { safeEnv: input.safeEnv } : {}),
      },
      {
        command: '/bin/sh',
        args: ['-c', check.command],
        cwd: canonCheckCwd,
        timeoutMs: input.timeoutMs,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      },
    );

    let postCheckTree: string | undefined;
    try {
      postCheckTree = measureTreeExcludingRoMounts(canonCheckout, roMounts, trackedRoMounts, trackedGitlinks);
    } catch {
      postCheckTree = undefined;
    }
    const leftover = leftoverMutationReasonExcludingRoMounts(canonCheckout, roMounts, trackedGitlinks);

    const outcome = outcomeFromSandboxResult(check, preCheckTree, postCheckTree, leftover, sandboxResult);
    checks.push(outcome);
    if (outcome.status === 'blocked' && outcome.reason === MUTATED_CANDIDATE_REASON) {
      stopped = true;
      stopReason = 'stopped after leftover mutation';
    } else if (outcome.status === 'not-run') {
      stopped = true;
      stopReason = 'stopped after a check could not be launched';
    }
  }

  let roMountsMutated = false;
  try {
    const postRoMountsDigest = computeRoMountsProvenanceDigest(canonRepo, roMounts);
    roMountsMutated = postRoMountsDigest !== preRoMountsDigest;
  } catch {
    roMountsMutated = true;
  }

  let recorder: RecorderInvocation | null = null;
  if (checks.length > 0 && recorderRepresentable(checks)) {
    const invokeRecorder = input.recorderInvoker ?? invokeTargetBoundRecorder;
    recorder = await invokeRecorder(
      buildTargetBoundRecorderFixture({
        baseSha: input.baseSha,
        candidateCommit: input.candidateCommit,
        candidateTree: input.candidateTree,
        requiredChecks: input.requiredChecks,
        outcomes: checks,
      }),
    );
  }

  return {
    baseRevision: input.baseSha,
    candidateCommit: input.candidateCommit,
    candidateTree: input.candidateTree,
    roMountsProvenanceDigest: preRoMountsDigest,
    roMountsMutated,
    checks,
    faults: [],
    recorder,
  };
}
