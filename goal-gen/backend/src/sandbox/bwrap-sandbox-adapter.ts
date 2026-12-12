import { spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RunApprovalError } from '../cli/errors';
import {
  createSandboxPreflightProof,
  type PreflightResult,
  type SandboxAdapter,
  type SandboxBindMount,
  type SandboxExecRequest,
  type SandboxHomeSeedFile,
  type SandboxKillReason,
  type SandboxPreflightDiagnostics,
  type SandboxPreflightProof,
  type SandboxReadOnlyMount,
  type SandboxResult,
  type VerifierSandboxProfile,
  type WorkerSandboxProfile,
} from './types';

const DEFAULT_BWRAP_BINARY = 'bwrap';
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_SIGKILL_GRACE_MS = 5_000;
const DEFAULT_GROUP_GONE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_SANDBOX_HOME = '/home/sandbox';
const GROUP_POLL_MS = 25;
const DESCENDANT_SNAPSHOT_MS = 200;

const FORBIDDEN_VERIFIER_ENV_KEY =
  /^(ANTHROPIC|CLAUDE|OPENAI|AWS|AZURE|GCP|GOOGLE|GH_TOKEN|GITHUB_|NPM_TOKEN|NODE_AUTH_TOKEN|SSH_|GPG_|DOCKER_|KUBE|CODEX_|SECRET|TOKEN|PASSWORD|API_KEY)|_(TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|CREDENTIALS)$/i;

const FORBIDDEN_VERIFIER_HOST_DIRS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.claude',
  '.claude.json',
  '.kube',
  '.docker',
  '.config',
  '.npm',
  '.npmrc',
  '.git-credentials',
  '.netrc',
  '.cache',
]);

const EXPLICIT_FORBIDDEN_HOME_DIRS = new Set([
  '.claude',
  '.claude.json',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.config',
  '.npm',
  '.npmrc',
  '.git-credentials',
  '.netrc',
  '.cache',
]);

const RESERVED_SANDBOX_MOUNT_TARGETS = new Set([
  '/',
  '/tmp',
  '/proc',
  '/dev',
  '/usr',
  '/bin',
  '/lib',
  '/lib64',
  '/sbin',
]);

interface LiveSandboxEntry {
  bwrapPid: number;
  /** True once Node has reaped bwrap; its group id may then be reused. */
  reaped: () => boolean;
  getInnerPid1: () => { pid: number; start: string | undefined } | undefined;
  sweepDescendants: () => boolean;
}

const liveSandboxes = new Set<LiveSandboxEntry>();
let exitHookInstalled = false;

function registerLiveSandbox(entry: LiveSandboxEntry): void {
  if (!exitHookInstalled) {
    process.on('exit', () => {
      for (const live of liveSandboxes) {
        const innerPid1 = live.getInnerPid1();
        if (innerPid1 !== undefined) {
          safeKillVerifiedPid(innerPid1.pid, innerPid1.start, 'SIGKILL');
        }
        if (!live.reaped()) safeKillGroup(live.bwrapPid, 'SIGKILL');
        live.sweepDescendants();
      }
    });
    exitHookInstalled = true;
  }
  liveSandboxes.add(entry);
}

function safeKillPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Ignore ESRCH / EPERM
  }
}

function safeKillVerifiedPid(
  pid: number,
  expectedStart: string | undefined,
  signal: NodeJS.Signals,
  expectedGroup?: number,
): void {
  if (expectedStart === undefined) return;
  const stat = readProcStat(pid);
  if (!stat || stat.start !== expectedStart || !isLiveState(stat.state)) return;
  if (expectedGroup !== undefined && stat.pgrp !== expectedGroup) return;
  safeKillPid(pid, signal);
}

function safeKillGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH / EPERM
  }
}

function isSameOrInside(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function safeLstat(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

function safeStat(target: string): Stats | null {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

function readSysctl(sysctlPath: string): string | null {
  try {
    return readFileSync(sysctlPath, 'utf8').trim();
  } catch {
    return null;
  }
}

export function resolveExecutableOnPath(binary: string, envPath = process.env.PATH ?? ''): string | null {
  if (binary.length === 0) return null;
  if (binary.includes('/')) {
    const resolved = path.resolve(binary);
    const st = safeStat(resolved);
    if (st === null || !st.isFile()) return null;
    try {
      accessSync(resolved, constants.X_OK);
      return resolved;
    } catch {
      return null;
    }
  }
  for (const dir of envPath.split(path.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, binary);
    const st = safeStat(candidate);
    if (st === null || !st.isFile()) continue;
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function resolvePathWithExistingAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let cursor = resolved;
  const tailSegments: string[] = [];
  while (true) {
    const real = safeRealpath(cursor);
    if (real !== null) {
      return tailSegments.length === 0 ? real : path.join(real, ...tailSegments);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function isSafeVersionSegment(segment: string | undefined): boolean {
  return (
    segment !== undefined &&
    segment.length > 0 &&
    !segment.startsWith('.') &&
    !segment.includes('/') &&
    !segment.includes('\0')
  );
}

function isAllowedHomeToolchainSegments(
  segments: readonly string[],
  allowWorkerClaude: boolean,
): boolean {
  if (segments.length === 0) return false;
  const first = segments[0]!;
  if (first.startsWith('.claude') || EXPLICIT_FORBIDDEN_HOME_DIRS.has(first)) {
    return false;
  }
  if (first === '.local') {
    if (segments.length <= 2 || segments[1] === 'bin') {
      return false;
    }
    if (
      segments[1] === 'share' &&
      segments[2] === 'mise' &&
      segments[3] === 'installs' &&
      segments[4] === 'node' &&
      isSafeVersionSegment(segments[5])
    ) {
      return segments.length === 6 || (segments.length === 7 && segments[6] === 'bin');
    }
    if (
      allowWorkerClaude &&
      segments[1] === 'share' &&
      segments[2] === 'claude' &&
      segments[3] === 'versions' &&
      isSafeVersionSegment(segments[4])
    ) {
      return segments.length === 5 || (segments.length === 6 && segments[5] === 'bin');
    }
    return false;
  }
  if (
    first === '.nvm' &&
    segments[1] === 'versions' &&
    segments[2] === 'node' &&
    isSafeVersionSegment(segments[3])
  ) {
    return segments.length === 4 || (segments.length === 5 && segments[4] === 'bin');
  }
  if (
    first === '.fnm' &&
    segments[1] === 'node-versions' &&
    isSafeVersionSegment(segments[2])
  ) {
    return (
      segments.length === 3 ||
      (segments.length === 4 && (segments[3] === 'bin' || segments[3] === 'installation')) ||
      (segments.length === 5 && segments[3] === 'installation' && segments[4] === 'bin')
    );
  }
  return false;
}

function isForbiddenSingleAutoPrefix(
  dir: string,
  homeCandidates: readonly string[],
  allowWorkerClaude: boolean,
): boolean {
  if (
    dir === '/' ||
    dir === '/home' ||
    dir === 'home' ||
    dir === '/etc' ||
    dir === '/tmp' ||
    dir === '/var' ||
    dir === '/mnt' ||
    dir === '/root' ||
    dir === '/opt'
  ) {
    return true;
  }
  for (const home of homeCandidates) {
    if (isSameOrInside(home, dir)) {
      if (dir === home) {
        return true;
      }
      const rel = path.relative(home, dir);
      const segments = rel.split(path.sep);
      if (!isAllowedHomeToolchainSegments(segments, allowWorkerClaude)) {
        return true;
      }
    }
  }
  return false;
}

function isForbiddenAutoPrefix(
  dir: string,
  options: { readonly allowWorkerClaude?: boolean } = {},
): boolean {
  if (dir === 'home') {
    return true;
  }
  const allowWorkerClaude = options.allowWorkerClaude === true;
  const homeCandidates: string[] = [];
  if (process.env.HOME) {
    const resolvedHome = path.resolve(process.env.HOME);
    homeCandidates.push(resolvedHome);
    const realHome = safeRealpath(process.env.HOME);
    if (realHome !== null && !homeCandidates.includes(realHome)) {
      homeCandidates.push(realHome);
    }
  }
  const resolvedDir = path.resolve(dir);
  if (isForbiddenSingleAutoPrefix(resolvedDir, homeCandidates, allowWorkerClaude)) {
    return true;
  }
  const canonicalDir = safeRealpath(resolvedDir);
  if (
    canonicalDir !== null &&
    canonicalDir !== resolvedDir &&
    isForbiddenSingleAutoPrefix(canonicalDir, homeCandidates, allowWorkerClaude)
  ) {
    return true;
  }
  return false;
}

function resolveToolchainPrefixes(
  command: string,
  options: { readonly allowWorkerClaude?: boolean } = {},
): string[] {
  const prefixes: string[] = [];
  const candidates: string[] = [process.execPath];
  const resolvedCommand = resolveExecutableOnPath(command);
  if (resolvedCommand !== null) {
    candidates.push(resolvedCommand);
  }
  for (const binPath of candidates) {
    const canonicalBin = safeRealpath(binPath);
    if (canonicalBin !== null) {
      const binDir = path.dirname(canonicalBin);
      const prefix = path.basename(binDir) === 'bin' ? path.dirname(binDir) : binDir;
      if (
        !isSameOrInside('/usr', prefix) &&
        !/^\/(bin|sbin|lib|lib64)$/.test(prefix) &&
        !isForbiddenAutoPrefix(prefix, options)
      ) {
        prefixes.push(prefix);
      } else if (
        options.allowWorkerClaude === true &&
        safeStat(canonicalBin)?.isFile() &&
        !isSameOrInside('/usr', canonicalBin) &&
        !isForbiddenAutoPrefix(canonicalBin, options)
      ) {
        // Support single-file versioned binary under $HOME/.local/share/claude/versions/<ver>
        prefixes.push(canonicalBin);
      }
    }
    const rawDir = path.dirname(path.resolve(binPath));
    if (
      !isSameOrInside('/usr', rawDir) &&
      !/^\/(bin|sbin|lib|lib64)$/.test(rawDir) &&
      !isForbiddenAutoPrefix(rawDir, options)
    ) {
      prefixes.push(rawDir);
    }
  }
  return [...new Set(prefixes)];
}

function isPathMountedInSandbox(
  candidatePath: string,
  mountedPaths: Iterable<string>,
): boolean {
  for (const mounted of mountedPaths) {
    if (isSameOrInside(mounted, candidatePath)) {
      return true;
    }
  }
  return false;
}

function resolveSandboxExecCommand(
  command: string,
  mountedPaths: Iterable<string>,
): string {
  const rawCommand = resolveExecutableOnPath(command);
  if (rawCommand === null) {
    return command;
  }
  if (isPathMountedInSandbox(rawCommand, mountedPaths)) {
    return command;
  }
  const canonicalCommand = safeRealpath(rawCommand);
  if (canonicalCommand !== null && isPathMountedInSandbox(canonicalCommand, mountedPaths)) {
    return canonicalCommand;
  }
  return command;
}

function appendSystemRootMounts(args: string[], seenTargets: Set<string>): void {
  const pushRoBind = (source: string, target: string): void => {
    if (seenTargets.has(target)) return;
    seenTargets.add(target);
    args.push('--ro-bind', source, target);
  };

  if (safeStat('/usr')?.isDirectory()) {
    pushRoBind('/usr', '/usr');
  }

  for (const sysPath of ['/bin', '/sbin', '/lib', '/lib64']) {
    const lst = safeLstat(sysPath);
    if (lst === null) continue;
    if (lst.isSymbolicLink()) {
      const linkTarget = readlinkSync(sysPath);
      if (!seenTargets.has(sysPath)) {
        seenTargets.add(sysPath);
        args.push('--symlink', linkTarget, sysPath);
      }
      continue;
    }
    if (lst.isDirectory()) {
      pushRoBind(sysPath, sysPath);
    }
  }
}

function appendMinimalEtcMounts(args: string[], seenTargets: Set<string>, includeNetworkFiles: boolean): void {
  const etcPaths = [
    '/etc/ld.so.cache',
    '/etc/ld.so.conf',
    '/etc/ld.so.conf.d',
    '/etc/nsswitch.conf',
    '/etc/passwd',
    '/etc/group',
    '/etc/hosts',
    '/etc/localtime',
  ];
  if (includeNetworkFiles) {
    etcPaths.push('/etc/ssl', '/etc/ca-certificates', '/etc/resolv.conf');
  }
  for (const etcPath of etcPaths) {
    if (seenTargets.has(etcPath)) continue;
    const lst = safeLstat(etcPath);
    if (lst === null) continue;
    const canonical = safeRealpath(etcPath);
    if (canonical === null) continue;
    seenTargets.add(etcPath);
    args.push('--ro-bind', canonical, etcPath);
  }
}

function resolveTargetInsideCheckout(
  checkoutPath: string,
  canonicalCheckout: string,
  target: string,
): string {
  const resolvedCheckout = path.resolve(checkoutPath);
  const candidate = path.isAbsolute(target) ? path.resolve(target) : path.resolve(canonicalCheckout, target);
  if (isSameOrInside(canonicalCheckout, candidate)) {
    return candidate;
  }
  if (isSameOrInside(resolvedCheckout, candidate)) {
    const rel = path.relative(resolvedCheckout, candidate);
    return rel === '' ? canonicalCheckout : path.join(canonicalCheckout, rel);
  }
  throw new Error(`roMount target escapes checkoutPath: ${target}`);
}

interface ResolvedRoMount {
  readonly source: string;
  readonly target: string;
  readonly depth: number;
  readonly isDirectory: boolean;
}

function getHostHomeCandidates(): string[] {
  const candidates: string[] = [];
  if (process.env.HOME) {
    const resolved = path.resolve(process.env.HOME);
    candidates.push(resolved);
    const real = safeRealpath(process.env.HOME);
    if (real !== null && real !== resolved) {
      candidates.push(real);
    }
  }
  return candidates;
}

function assertNotSensitiveHostPath(rawSource: string, canonicalSource: string, label: string): void {
  for (const hostHome of getHostHomeCandidates()) {
    if (canonicalSource === hostHome || isSameOrInside(canonicalSource, hostHome)) {
      throw new Error(`${label} must not expose host HOME: ${rawSource}`);
    }
    for (const sensitive of FORBIDDEN_VERIFIER_HOST_DIRS) {
      const sensitivePath = path.join(hostHome, sensitive);
      if (
        canonicalSource === sensitivePath ||
        isSameOrInside(sensitivePath, canonicalSource) ||
        isSameOrInside(canonicalSource, sensitivePath)
      ) {
        throw new Error(`${label} must not expose credential directory or file: ${rawSource}`);
      }
    }
    const claudeLocalShare = path.join(hostHome, '.local', 'share', 'claude');
    if (
      canonicalSource === claudeLocalShare ||
      isSameOrInside(claudeLocalShare, canonicalSource) ||
      isSameOrInside(canonicalSource, claudeLocalShare)
    ) {
      throw new Error(`${label} must not expose credential directory: ${rawSource}`);
    }
  }
}

function validateAndSortRoMounts(
  checkoutPath: string,
  canonicalCheckout: string,
  roMounts: readonly SandboxReadOnlyMount[],
): ResolvedRoMount[] {
  const resolved: ResolvedRoMount[] = [];
  for (const mount of roMounts) {
    const sourceLstat = safeLstat(mount.source);
    if (sourceLstat === null) {
      throw new Error(`roMount source does not exist: ${mount.source}`);
    }
    if (sourceLstat.isSymbolicLink()) {
      throw new Error(`roMount source must not be a symlink: ${mount.source}`);
    }
    if (!sourceLstat.isDirectory() && !sourceLstat.isFile()) {
      throw new Error(`roMount source must be a regular file or directory: ${mount.source}`);
    }
    const canonicalSource = realpathSync(mount.source);
    assertNotSensitiveHostPath(mount.source, canonicalSource, 'roMount source');
    const rawTarget = mount.target ?? mount.source;
    const resolvedTarget = resolveTargetInsideCheckout(checkoutPath, canonicalCheckout, rawTarget);
    const rel = path.relative(canonicalCheckout, resolvedTarget);
    const segments = rel === '' ? [] : rel.split(path.sep);
    if (segments.length === 0 || segments[0] === '.git') {
      throw new Error(`roMount target cannot be checkout root or inside .git: ${rawTarget}`);
    }
    let cursor = canonicalCheckout;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      if (seg === '.' || seg === '..') {
        throw new Error(`invalid roMount target segment: ${rawTarget}`);
      }
      cursor = path.join(cursor, seg);
      const st = safeLstat(cursor);
      if (st === null) break;
      if (st.isSymbolicLink()) {
        throw new Error(`roMount target path contains symlink inside checkout: ${cursor}`);
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new Error(`roMount intermediate path is not a directory: ${cursor}`);
      }
      if (i === segments.length - 1 && sourceLstat.isDirectory() !== st.isDirectory()) {
        throw new Error(`roMount target type mismatch at ${cursor}`);
      }
    }
    resolved.push({
      source: canonicalSource,
      target: resolvedTarget,
      depth: segments.length,
      isDirectory: sourceLstat.isDirectory(),
    });
  }
  resolved.sort((a, b) => a.depth - b.depth || a.target.localeCompare(b.target));

  // Validate nested roMounts against the deepest enclosing outer roMount's source
  // because the outer mount becomes MS_RDONLY before inner mounts execute.
  for (let j = 0; j < resolved.length; j += 1) {
    const inner = resolved[j]!;
    let enclosing: ResolvedRoMount | undefined;
    for (let i = j - 1; i >= 0; i -= 1) {
      const candidate = resolved[i]!;
      if (candidate.target === inner.target) {
        throw new Error(`duplicate roMount target: ${inner.target}`);
      }
      if (isSameOrInside(candidate.target, inner.target)) {
        enclosing = candidate;
        break;
      }
    }
    if (enclosing === undefined) continue;
    if (!enclosing.isDirectory) {
      throw new Error(
        `nested roMount target ${inner.target} cannot be mounted inside non-directory roMount ${enclosing.target}`,
      );
    }
    const nestedRel = path.relative(enclosing.target, inner.target);
    const nestedSegments = nestedRel.split(path.sep);
    let sourceCursor = enclosing.source;
    for (let k = 0; k < nestedSegments.length; k += 1) {
      const seg = nestedSegments[k]!;
      sourceCursor = path.join(sourceCursor, seg);
      const st = safeLstat(sourceCursor);
      if (st === null) {
        throw new Error(
          `nested roMount mountpoint does not exist inside outer roMount source: ${sourceCursor}`,
        );
      }
      if (st.isSymbolicLink()) {
        throw new Error(
          `nested roMount path contains symlink inside outer roMount source: ${sourceCursor}`,
        );
      }
      if (k < nestedSegments.length - 1 && !st.isDirectory()) {
        throw new Error(
          `nested roMount intermediate path inside outer roMount source is not a directory: ${sourceCursor}`,
        );
      }
      if (k === nestedSegments.length - 1 && inner.isDirectory !== st.isDirectory()) {
        throw new Error(
          `nested roMount target type mismatch inside outer roMount source at ${sourceCursor}`,
        );
      }
    }
  }

  return resolved;
}

function validateCheckoutAndCwd(
  checkoutPath: string,
  cwd: string,
): { canonicalCheckout: string; canonicalCwd: string } {
  const checkoutStat = safeStat(checkoutPath);
  if (checkoutStat === null || !checkoutStat.isDirectory()) {
    throw new Error(`checkoutPath is not an existing directory: ${checkoutPath}`);
  }
  const canonicalCheckout = realpathSync(checkoutPath);

  const cwdStat = safeStat(cwd);
  if (cwdStat === null || !cwdStat.isDirectory()) {
    throw new Error(`request.cwd is not an existing directory: ${cwd}`);
  }
  const canonicalCwd = realpathSync(cwd);
  if (!isSameOrInside(canonicalCheckout, canonicalCwd)) {
    throw new Error(`request.cwd escapes checkoutPath: ${cwd}`);
  }
  return { canonicalCheckout, canonicalCwd };
}

function appendExtraRoBinds(
  args: string[],
  seenTargets: Set<string>,
  extraRoBinds: readonly SandboxReadOnlyMount[] | undefined,
  checkoutPath: string,
  canonicalCheckout: string,
  profileLabel: 'worker' | 'verifier',
  sandboxHome?: string,
): void {
  if (!extraRoBinds) return;
  const resolvedCheckout = path.resolve(checkoutPath);
  for (const bind of extraRoBinds) {
    const lst = safeLstat(bind.source);
    const st = safeStat(bind.source);
    if (lst === null || st === null) {
      throw new Error(`extraRoBinds source does not exist: ${bind.source}`);
    }
    const canonicalSource = realpathSync(bind.source);
    assertNotSensitiveHostPath(bind.source, canonicalSource, `${profileLabel} extraRoBinds`);
    if (bind.target !== undefined && !path.isAbsolute(bind.target)) {
      throw new Error(`extraRoBinds target must be an absolute path outside checkoutPath (use roMounts): ${bind.target}`);
    }
    const resolvedTarget = bind.target !== undefined ? path.resolve(bind.target) : canonicalSource;
    const canonicalTarget = resolvePathWithExistingAncestor(resolvedTarget);
    if (
      RESERVED_SANDBOX_MOUNT_TARGETS.has(resolvedTarget) ||
      RESERVED_SANDBOX_MOUNT_TARGETS.has(canonicalTarget)
    ) {
      throw new Error(
        `extraRoBinds target cannot mount onto reserved system mountpoint: ${bind.target ?? canonicalSource}`,
      );
    }
    if (
      isSameOrInside(canonicalCheckout, resolvedTarget) ||
      isSameOrInside(canonicalCheckout, canonicalTarget) ||
      isSameOrInside(resolvedCheckout, resolvedTarget) ||
      isSameOrInside(resolvedCheckout, canonicalTarget)
    ) {
      throw new Error(`extraRoBinds target must not point inside checkoutPath (use roMounts): ${bind.target ?? canonicalSource}`);
    }
    if (
      isSameOrInside(resolvedTarget, canonicalCheckout) ||
      isSameOrInside(canonicalTarget, canonicalCheckout) ||
      isSameOrInside(resolvedTarget, resolvedCheckout) ||
      isSameOrInside(canonicalTarget, resolvedCheckout)
    ) {
      throw new Error(
        `extraRoBinds target must not be an ancestor of checkoutPath: ${bind.target ?? canonicalSource}`,
      );
    }
    if (
      sandboxHome !== undefined &&
      (isSameOrInside(sandboxHome, resolvedTarget) ||
        isSameOrInside(resolvedTarget, sandboxHome) ||
        isSameOrInside(sandboxHome, canonicalTarget) ||
        isSameOrInside(canonicalTarget, sandboxHome))
    ) {
      throw new Error(`extraRoBinds target must not overlap sandboxHome: ${bind.target ?? canonicalSource}`);
    }
    if (!seenTargets.has(resolvedTarget)) {
      seenTargets.add(resolvedTarget);
      args.push('--ro-bind', canonicalSource, resolvedTarget);
    }
  }
}

function buildSandboxPath(
  command: string,
  options: { readonly allowWorkerClaude?: boolean } = {},
): string {
  const dirs: string[] = [];
  const execDir = path.dirname(path.resolve(process.execPath));
  const canonicalExec = safeRealpath(process.execPath);
  if (!isForbiddenAutoPrefix(execDir, options)) dirs.push(execDir);
  if (canonicalExec !== null) {
    const canonicalExecDir = path.dirname(canonicalExec);
    if (!isForbiddenAutoPrefix(canonicalExecDir, options)) dirs.push(canonicalExecDir);
  }
  const resolvedCommand = resolveExecutableOnPath(command);
  if (resolvedCommand !== null) {
    const cmdDir = path.dirname(resolvedCommand);
    if (!isForbiddenAutoPrefix(cmdDir, options)) dirs.push(cmdDir);
    const canonicalCmd = safeRealpath(resolvedCommand);
    if (canonicalCmd !== null) {
      const canonicalCmdDir = path.dirname(canonicalCmd);
      if (!isForbiddenAutoPrefix(canonicalCmdDir, options)) dirs.push(canonicalCmdDir);
    }
  }
  const git = resolveExecutableOnPath('git');
  if (git !== null) dirs.push(path.dirname(git));
  dirs.push('/usr/local/bin', '/usr/bin', '/bin');
  return [...new Set(dirs)].join(path.delimiter);
}

export function buildWorkerEnv(profile: WorkerSandboxProfile, command = 'node'): NodeJS.ProcessEnv {
  const rawSandboxHome = profile.sandboxHome ?? DEFAULT_SANDBOX_HOME;
  const sandboxHome = path.isAbsolute(rawSandboxHome) ? path.resolve(rawSandboxHome) : rawSandboxHome;
  const env: NodeJS.ProcessEnv = {
    PATH: buildSandboxPath(command, { allowWorkerClaude: true }),
    HOME: sandboxHome,
    TMPDIR: '/tmp',
    LANG: process.env.LANG && process.env.LANG.length > 0 ? process.env.LANG : 'C.UTF-8',
    TERM: process.env.TERM && process.env.TERM.length > 0 ? process.env.TERM : 'dumb',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  if (profile.env) {
    for (const [key, value] of Object.entries(profile.env)) {
      if (value === undefined) continue;
      if (key === 'ANTHROPIC_API_KEY' && profile.authMode !== 'api-key') {
        continue;
      }
      env[key] = value;
    }
  }
  if (profile.authMode === 'api-key') {
    const apiKey = profile.env?.ANTHROPIC_API_KEY ?? process.env.ANTHROPIC_API_KEY;
    if (typeof apiKey === 'string' && apiKey.length > 0) {
      env.ANTHROPIC_API_KEY = apiKey;
    }
  } else {
    delete env.ANTHROPIC_API_KEY;
  }
  // Enforce isolated HOME, TMPDIR, and global git isolation regardless of overrides.
  env.HOME = sandboxHome;
  env.TMPDIR = '/tmp';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_SYSTEM = '/dev/null';
  return env;
}

export function buildVerifierEnv(profile: VerifierSandboxProfile, command = 'node'): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: buildSandboxPath(command),
    HOME: '/tmp',
    TMPDIR: '/tmp',
    LANG: process.env.LANG && process.env.LANG.length > 0 ? process.env.LANG : 'C.UTF-8',
    TERM: process.env.TERM && process.env.TERM.length > 0 ? process.env.TERM : 'dumb',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  if (profile.safeEnv) {
    for (const [key, value] of Object.entries(profile.safeEnv)) {
      if (value === undefined) continue;
      if (FORBIDDEN_VERIFIER_ENV_KEY.test(key)) {
        throw new Error(`verifier safeEnv rejected credential or secret variable: ${key}`);
      }
      env[key] = value;
    }
  }
  env.HOME = '/tmp';
  env.TMPDIR = '/tmp';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_SYSTEM = '/dev/null';
  return env;
}

function validateCredentialBinds(
  credentialBinds: readonly SandboxBindMount[] | undefined,
  sandboxHome: string,
): Array<{ flag: '--bind' | '--ro-bind'; source: string; target: string }> {
  if (!credentialBinds || credentialBinds.length === 0) return [];
  const hostHome = process.env.HOME ? safeRealpath(process.env.HOME) : null;
  const resolved: Array<{ flag: '--bind' | '--ro-bind'; source: string; target: string }> = [];
  for (const bind of credentialBinds) {
    const st = safeStat(bind.source);
    if (st === null) {
      throw new Error(`credentialBind source does not exist: ${bind.source}`);
    }
    const canonicalSource = realpathSync(bind.source);
    if (hostHome !== null && (canonicalSource === hostHome || isSameOrInside(canonicalSource, hostHome))) {
      throw new Error(`credentialBind must not mount host HOME root wholesale: ${bind.source}`);
    }
    const target =
      bind.target !== undefined
        ? path.isAbsolute(bind.target)
          ? path.resolve(bind.target)
          : path.resolve(sandboxHome, bind.target)
        : path.join(sandboxHome, path.basename(canonicalSource));
    if (!isSameOrInside(sandboxHome, target)) {
      throw new Error(`credentialBind target escapes sandboxHome: ${bind.target ?? target}`);
    }
    resolved.push({
      flag: bind.readOnly === false ? '--bind' : '--ro-bind',
      source: canonicalSource,
      target,
    });
  }
  return resolved;
}

function stageHomeSeedFiles(homeSeedFiles: readonly SandboxHomeSeedFile[]): {
  stageDir: string;
  cleanup: () => void;
} {
  const stageDir = mkdtempSync(path.join(tmpdir(), 'goal-gen-sandbox-home-'));
  try {
    for (const entry of homeSeedFiles) {
      if (
        entry.relativeTarget.length === 0 ||
        path.isAbsolute(entry.relativeTarget) ||
        entry.relativeTarget.split('/').includes('..') ||
        entry.relativeTarget.split(path.sep).includes('..')
      ) {
        throw new Error(`invalid homeSeedFiles relativeTarget: ${entry.relativeTarget}`);
      }
      const lst = safeLstat(entry.source);
      if (lst === null || lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`homeSeedFiles source must be an existing regular file: ${entry.source}`);
      }
      const dest = path.resolve(stageDir, entry.relativeTarget);
      if (!isSameOrInside(stageDir, dest)) {
        throw new Error(`homeSeedFiles relativeTarget escapes sandboxHome: ${entry.relativeTarget}`);
      }
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const content = readFileSync(entry.source);
      writeFileSync(dest, content, { mode: entry.mode ?? 0o600 });
    }
    return {
      stageDir,
      cleanup: () => {
        rmSync(stageDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

export function buildWorkerBwrapArgs(
  profile: WorkerSandboxProfile,
  request: SandboxExecRequest,
  options?: { stagedHomeDir?: string },
): string[] {
  const { canonicalCheckout, canonicalCwd } = validateCheckoutAndCwd(profile.checkoutPath, request.cwd);
  const resolvedCheckout = path.resolve(profile.checkoutPath);
  const roMounts = validateAndSortRoMounts(profile.checkoutPath, canonicalCheckout, profile.roMounts);
  const rawSandboxHome = profile.sandboxHome ?? DEFAULT_SANDBOX_HOME;
  if (!path.isAbsolute(rawSandboxHome)) {
    throw new Error(`sandboxHome must be a non-root absolute path: ${rawSandboxHome}`);
  }
  const sandboxHome = path.resolve(rawSandboxHome);
  if (sandboxHome === '/') {
    throw new Error(`sandboxHome must be a non-root absolute path: ${rawSandboxHome}`);
  }
  if (
    sandboxHome === '/tmp' &&
    (options?.stagedHomeDir !== undefined || (profile.homeSeedFiles !== undefined && profile.homeSeedFiles.length > 0))
  ) {
    throw new Error('sandboxHome cannot be /tmp when homeSeedFiles or stagedHomeDir is active');
  }
  if (
    isSameOrInside(canonicalCheckout, sandboxHome) ||
    isSameOrInside(sandboxHome, canonicalCheckout) ||
    isSameOrInside(resolvedCheckout, sandboxHome) ||
    isSameOrInside(sandboxHome, resolvedCheckout)
  ) {
    throw new Error(`sandboxHome must not overlap checkoutPath: ${rawSandboxHome}`);
  }
  const credentialBinds = validateCredentialBinds(profile.credentialBinds, sandboxHome);

  const args: string[] = [];
  const seenTargets = new Set<string>();

  appendSystemRootMounts(args, seenTargets);
  appendMinimalEtcMounts(args, seenTargets, profile.unshareNet !== true);

  // Mount private /tmp BEFORE extraRoBinds, checkout, roMounts, and sandboxHome
  // so checkouts or sandboxHome materialized under /tmp are never shadowed.
  args.push('--tmpfs', '/tmp');

  for (const prefix of resolveToolchainPrefixes(request.command, { allowWorkerClaude: true })) {
    if (!isSameOrInside(canonicalCheckout, prefix) && !seenTargets.has(prefix)) {
      seenTargets.add(prefix);
      args.push('--ro-bind', prefix, prefix);
    }
  }
  appendExtraRoBinds(
    args,
    seenTargets,
    profile.extraRoBinds,
    profile.checkoutPath,
    canonicalCheckout,
    'worker',
    sandboxHome,
  );

  // Mount RW checkout BEFORE checkout roMounts so kernel MS_RDONLY overlays win.
  args.push('--bind', canonicalCheckout, canonicalCheckout);
  for (const mount of roMounts) {
    args.push('--ro-bind', mount.source, mount.target);
  }

  if (options?.stagedHomeDir !== undefined) {
    args.push('--bind', options.stagedHomeDir, sandboxHome);
  } else if (sandboxHome !== '/tmp') {
    args.push('--tmpfs', sandboxHome);
  }
  for (const cred of credentialBinds) {
    args.push(cred.flag, cred.source, cred.target);
  }

  const execCommand = resolveSandboxExecCommand(request.command, [...seenTargets, canonicalCheckout]);

  args.push('--proc', '/proc', '--dev', '/dev');
  args.push('--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts');
  if (profile.unshareNet === true) {
    args.push('--unshare-net');
  }
  args.push('--die-with-parent', '--new-session');
  args.push('--chdir', canonicalCwd);
  args.push('--json-status-fd', '3');
  args.push('--', execCommand, ...request.args);
  return args;
}

export function buildVerifierBwrapArgs(
  profile: VerifierSandboxProfile,
  request: SandboxExecRequest,
): string[] {
  const { canonicalCheckout, canonicalCwd } = validateCheckoutAndCwd(profile.checkoutPath, request.cwd);
  const roMounts = validateAndSortRoMounts(profile.checkoutPath, canonicalCheckout, profile.roMounts);

  const args: string[] = [];
  const seenTargets = new Set<string>();

  appendSystemRootMounts(args, seenTargets);
  appendMinimalEtcMounts(args, seenTargets, false);

  // Mount private /tmp BEFORE extraRoBinds, checkout, and roMounts
  // so checkouts materialized under /tmp are never shadowed.
  args.push('--tmpfs', '/tmp');

  for (const prefix of resolveToolchainPrefixes(request.command, { allowWorkerClaude: false })) {
    if (!isSameOrInside(canonicalCheckout, prefix) && !seenTargets.has(prefix)) {
      seenTargets.add(prefix);
      args.push('--ro-bind', prefix, prefix);
    }
  }
  appendExtraRoBinds(args, seenTargets, profile.extraRoBinds, profile.checkoutPath, canonicalCheckout, 'verifier');

  // Mount RW checkout BEFORE checkout roMounts so kernel MS_RDONLY overlays win.
  args.push('--bind', canonicalCheckout, canonicalCheckout);
  for (const mount of roMounts) {
    args.push('--ro-bind', mount.source, mount.target);
  }

  const execCommand = resolveSandboxExecCommand(request.command, [...seenTargets, canonicalCheckout]);

  args.push('--proc', '/proc', '--dev', '/dev');
  args.push('--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net');
  args.push('--die-with-parent', '--new-session');
  args.push('--chdir', canonicalCwd);
  args.push('--json-status-fd', '3');
  args.push('--', execCommand, ...request.args);
  return args;
}

interface ProcStat {
  state: string;
  ppid: number;
  pgrp: number;
  start: string;
}

/** undefined = exited during inspection, null = identity unknown. */
function readProcStat(pid: number): ProcStat | undefined | null {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? undefined : null;
  }
  const close = text.lastIndexOf(')');
  if (close < 0 || !text.startsWith(`${pid} (`)) return null;
  const fields = text.slice(close + 2).split(' ');
  const [state, ppid, pgrp] = fields;
  const start = fields[19];
  if (!state || !/^[a-zA-Z]$/.test(state) || !ppid || !pgrp || !start) return null;
  if (!/^\d+$/.test(ppid) || !/^\d+$/.test(pgrp) || !/^\d+$/.test(start)) return null;
  return { state, ppid: Number(ppid), pgrp: Number(pgrp), start };
}

function isLiveState(state: string): boolean {
  return state !== 'Z' && state !== 'X';
}

class SandboxDescendantTracker {
  private readonly known = new Map<number, string>();
  // These observations require an exit check but never grant permission to signal a PID.
  private readonly unconfirmed = new Map<number, string | undefined>();
  private readonly rootStart: string | undefined;
  private groupReused = false;

  constructor(private readonly rootPid: number, private readonly reaped: () => boolean) {
    if (rootPid > 0) {
      this.rootStart = readProcStat(rootPid)?.start;
    }
  }

  /** The status fd can identify a child between snapshots. Pin it only while its relationship
   * to the unreaped monitor is verifiable. A late PID alone may already belong to someone else. */
  pinInnerPid(pid: number): string | undefined {
    if (this.reaped() || pid <= 0 || pid === this.rootPid) return undefined;
    const stat = readProcStat(pid);
    if (stat === null) this.unconfirmed.set(pid, undefined);
    if (!stat || !isLiveState(stat.state)) return undefined;
    const knownStart = this.known.get(pid);
    if (knownStart !== undefined) return stat.start === knownStart ? knownStart : undefined;
    if (stat.ppid !== this.rootPid && stat.pgrp !== this.rootPid) return undefined;
    this.known.set(pid, stat.start);
    return stat.start;
  }

  /** An incomplete scan cannot establish group ownership or absence (GOAL-78). */
  snapshot(): Map<number, ProcStat> | undefined {
    let entries: string[];
    try {
      entries = readdirSync('/proc');
    } catch {
      return undefined;
    }
    // Seeing the reaped leader's PID again proves reuse, even if the new leader exits before
    // its stat is read. Never claim that group again, including on subsequent cleanup polls.
    if (this.reaped() && entries.includes(String(this.rootPid))) this.groupReused = true;
    const stats = new Map<number, ProcStat>();
    const children = new Map<number, number[]>();
    for (const name of entries) {
      if (!/^[0-9]+$/.test(name)) continue;
      const pid = Number(name);
      const stat = readProcStat(pid);
      if (stat === null) return undefined;
      if (stat === undefined) continue;
      stats.set(pid, stat);
      const siblings = children.get(stat.ppid);
      if (siblings) siblings.push(pid);
      else children.set(stat.ppid, [pid]);
    }
    // An empty mount or a missing stat for our own live PID is not a usable /proc.
    if (!stats.has(process.pid)) return undefined;
    const queue: number[] = [];
    const root = stats.get(this.rootPid);
    if (!this.reaped() && root !== undefined && root.start === this.rootStart) {
      queue.push(this.rootPid);
      // While bwrap is unreaped its process-group id cannot be reused. Pin identities now
      // to track members even if they later detach or the group id is reused (GOAL-77).
      for (const [pid, stat] of stats) {
        if (pid !== this.rootPid && stat.pgrp === this.rootPid && isLiveState(stat.state)) {
          this.known.set(pid, stat.start);
          queue.push(pid);
        }
      }
    }
    // A live process whose (pid, start) is already known is still this sandbox's, so its
    // children are too, even once bwrap is gone and they were never reachable from it.
    for (const [pid, start] of this.known) {
      const stat = stats.get(pid);
      if (stat !== undefined && stat.start === start && isLiveState(stat.state)) queue.push(pid);
    }
    const walked = new Set<number>();
    while (queue.length > 0) {
      const parent = queue.pop()!;
      if (walked.has(parent)) continue;
      walked.add(parent);
      for (const pid of children.get(parent) ?? []) {
        const stat = stats.get(pid)!;
        if (isLiveState(stat.state)) this.known.set(pid, stat.start);
        queue.push(pid);
      }
    }
    return stats;
  }

  findInnerChildPids(innerPid1: number | undefined): number[] {
    if (this.reaped()) return [];
    const stats = this.snapshot();
    if (!stats) return [];
    const children = new Map<number, number[]>();
    for (const [pid, stat] of stats) {
      const siblings = children.get(stat.ppid);
      if (siblings) siblings.push(pid);
      else children.set(stat.ppid, [pid]);
    }
    let root = innerPid1;
    if (root === undefined) {
      const direct = children.get(this.rootPid) ?? [];
      if (direct.length > 0) root = direct[0];
    }
    if (root === undefined || !this.known.has(root) || stats.get(root)?.start !== this.known.get(root)) return [];
    const result: number[] = [];
    const queue = [...(children.get(root) ?? [])];
    while (queue.length > 0) {
      const pid = queue.pop()!;
      const stat = stats.get(pid);
      if (stat && isLiveState(stat.state)) {
        result.push(pid);
      }
      for (const grand of children.get(pid) ?? []) {
        queue.push(grand);
      }
    }
    return result;
  }

  sweep(): boolean {
    const stats = this.snapshot();
    let anyAlive = stats === undefined;
    if (stats && this.reaped() && !this.groupReused) {
      // Members that the tracker missed before reap may still be in the old group (GOAL-77).
      // Recheck both identity and group just before signaling each PID, never the group id.
      for (const [pid, stat] of stats) {
        if (stat.pgrp !== this.rootPid || !isLiveState(stat.state) || this.known.get(pid) === stat.start) continue;
        anyAlive = true;
        this.unconfirmed.set(pid, stat.start);
        safeKillVerifiedPid(pid, stat.start, 'SIGKILL', this.rootPid);
      }
    }
    // A subsequent directory listing can omit a status-only child or a member first seen
    // after reap. Require a direct exit, zombie or changed identity before forgetting it.
    for (const [pid, start] of this.unconfirmed) {
      const stat = stats?.get(pid) ?? readProcStat(pid);
      // A failed status read must not hide a start time pinned by a separate snapshot.
      const expected = start ?? this.known.get(pid);
      if (stat === null || (stat && isLiveState(stat.state) && (expected === undefined || stat.start === expected))) {
        anyAlive = true;
      } else {
        this.unconfirmed.delete(pid);
      }
    }
    for (const [pid, start] of this.known) {
      const stat = readProcStat(pid);
      if (stat === null) {
        anyAlive = true;
        continue;
      }
      if (stat === undefined || stat.start !== start || !isLiveState(stat.state)) continue;
      anyAlive = true;
      safeKillPid(pid, 'SIGKILL');
    }
    return anyAlive;
  }
}

async function waitForSandboxGone(
  tracker: SandboxDescendantTracker,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // Called only after the reap ('close'), when the group id may have been reused (GOAL-77).
  while (tracker.sweep()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
  }
  return true;
}

interface JsonStatusState {
  childPid?: number;
  childPidStart?: string;
  exitCode?: number;
}

interface SpawnBwrapOptions {
  readonly timeoutMs: number;
  readonly sigkillGraceMs: number;
  readonly groupGoneTimeoutMs: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly stdin?: string;
  readonly signal?: AbortSignal;
}

function spawnBwrapProcess(
  bwrapPath: string,
  bwrapArgs: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: SpawnBwrapOptions,
): Promise<SandboxResult & { readonly jsonStatus: JsonStatusState }> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        killReason: 'cancel',
        jsonStatus: {},
      });
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bwrapPath, [...bwrapArgs], {
        cwd,
        env,
        stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe', 'pipe'],
        detached: true,
      });
      if (options.stdin !== undefined) {
        child.stdin?.on('error', () => {});
        child.stdin?.end(options.stdin);
      }
    } catch (spawnErr) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        killReason: 'spawn-error',
        spawnErrorMessage: spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
        jsonStatus: {},
      });
      return;
    }

    const outChunks: Buffer[] = [];
    let errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes + chunk.length > options.maxStdoutBytes) {
        const remaining = options.maxStdoutBytes - outBytes;
        if (remaining > 0) {
          outChunks.push(chunk.subarray(0, remaining));
          outBytes += remaining;
        }
        stdoutTruncated = true;
        return;
      }
      outBytes += chunk.length;
      outChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      errChunks.push(chunk);
      errBytes += chunk.length;
      if (errBytes > options.maxStderrBytes) {
        stderrTruncated = true;
      }
      if (errBytes > 2 * options.maxStderrBytes) {
        const tail = Buffer.concat(errChunks).subarray(-options.maxStderrBytes);
        errChunks = [tail];
        errBytes = tail.length;
      }
    });

    const jsonStatus: JsonStatusState = {};
    let jsonBuffer = '';
    const statusStream = child.stdio[3] as NodeJS.ReadableStream | null | undefined;
    statusStream?.on('error', () => {});
    statusStream?.on('data', (chunk: Buffer | string) => {
      jsonBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl = jsonBuffer.indexOf('\n');
      while (nl >= 0) {
        const line = jsonBuffer.slice(0, nl).trim();
        jsonBuffer = jsonBuffer.slice(nl + 1);
        if (line.length > 0) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (typeof parsed['child-pid'] === 'number' && Number.isInteger(parsed['child-pid'])) {
              const innerPid = parsed['child-pid'];
              if (jsonStatus.childPid === undefined) {
                const start = tracker.pinInnerPid(innerPid);
                if (start !== undefined) {
                  jsonStatus.childPid = innerPid;
                  jsonStatus.childPidStart = start;
                }
              }
            }
            if (typeof parsed['exit-code'] === 'number' && Number.isInteger(parsed['exit-code'])) {
              jsonStatus.exitCode = parsed['exit-code'];
            }
          } catch {
            // Ignore malformed status line
          }
        }
        nl = jsonBuffer.indexOf('\n');
      }
    });

    const stdoutText = (): string => Buffer.concat(outChunks).toString('utf8');
    const stderrText = (): string => {
      const all = Buffer.concat(errChunks);
      return (all.length > options.maxStderrBytes ? all.subarray(-options.maxStderrBytes) : all).toString('utf8');
    };

    const bwrapPid = child.pid ?? -1;
    let killReason: SandboxKillReason = 'none';
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
    let pipeTimer: ReturnType<typeof setTimeout> | undefined;
    let snapshotTimer: ReturnType<typeof setInterval> | undefined;
    let pipesHeld = false;
    let settled = false;
    // Set once Node has reaped bwrap. After that its PID can be reused, so the
    // SIGKILL escalation must not signal it (or a group with its id) blindly.
    let bwrapReaped = false;
    const tracker = new SandboxDescendantTracker(bwrapPid, () => bwrapReaped);
    child.once('exit', () => {
      bwrapReaped = true;
    });

    const liveEntry: LiveSandboxEntry | undefined =
      bwrapPid > 0
        ? {
            bwrapPid,
            reaped: () => bwrapReaped,
            getInnerPid1: () =>
              jsonStatus.childPid !== undefined
                ? { pid: jsonStatus.childPid, start: jsonStatus.childPidStart }
                : undefined,
            sweepDescendants: () => tracker.sweep(),
          }
        : undefined;
    if (liveEntry) {
      registerLiveSandbox(liveEntry);
      tracker.snapshot();
      snapshotTimer = setInterval(() => tracker.snapshot(), DESCENDANT_SNAPSHOT_MS);
      let lastOutputSnapshot = 0;
      const snapshotOnOutput = (): void => {
        const now = Date.now();
        if (now - lastOutputSnapshot < 50) return;
        lastOutputSnapshot = now;
        tracker.snapshot();
      };
      child.stdout?.on('data', snapshotOnOutput);
      child.stderr?.on('data', snapshotOnOutput);
      child.once('exit', () => {
        if (snapshotTimer) clearInterval(snapshotTimer);
        if (jsonStatus.childPid !== undefined) {
          // If inner PID 1 somehow survived bwrap monitor exit, zap its PID namespace only if start matches.
          safeKillVerifiedPid(jsonStatus.childPid, jsonStatus.childPidStart, 'SIGKILL');
        }
        // bwrap is reaped here, so its PID and group id may already name someone else: signal
        // start-time-verified PIDs only, never the group id (GOAL-77).
        tracker.sweep();
        pipeTimer = setTimeout(() => {
          pipesHeld = true;
          child.stdout?.destroy();
          child.stderr?.destroy();
          if (statusStream && 'destroy' in statusStream && typeof statusStream.destroy === 'function') {
            statusStream.destroy();
          }
        }, options.groupGoneTimeoutMs);
      });
    }

    const hardKill = (): void => {
      if (jsonStatus.childPid !== undefined) {
        // SIGKILL to PID 1 of --unshare-pid triggers kernel zap_pid_ns_processes across all descendants.
        safeKillVerifiedPid(jsonStatus.childPid, jsonStatus.childPidStart, 'SIGKILL');
      }
      if (bwrapPid > 0 && !bwrapReaped) {
        // Before the exit event bwrap is unreaped, so its PID and process-group id still
        // belong to it. After it, only the start-time-verified tracker sweep below is safe.
        safeKillGroup(bwrapPid, 'SIGKILL');
        safeKillPid(bwrapPid, 'SIGKILL');
      }
      tracker.sweep();
    };

    const escalate = (reason: 'timeout' | 'cancel'): void => {
      if (killReason !== 'none') return;
      killReason = reason;
      // Graceful SIGTERM phase: signal inner command tree (NOT outer bwrap monitor, so
      // --die-with-parent does not immediately SIGKILL PID 1 before the grace window).
      const innerPids = tracker.findInnerChildPids(jsonStatus.childPid);
      for (const pid of innerPids) {
        safeKillPid(pid, 'SIGTERM');
      }
      sigkillTimer = setTimeout(hardKill, options.sigkillGraceMs);
    };

    const timeoutTimer = setTimeout(() => escalate('timeout'), options.timeoutMs);
    const onAbort = (): void => escalate('cancel');
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (res: SandboxResult & { readonly jsonStatus: JsonStatusState }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (pipeTimer) clearTimeout(pipeTimer);
      if (snapshotTimer) clearInterval(snapshotTimer);
      if (liveEntry) liveSandboxes.delete(liveEntry);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };

    child.on('error', (err) => {
      finish({
        exitCode: null,
        signal: null,
        stdout: stdoutText(),
        stderr: stderrText(),
        killReason: 'spawn-error',
        spawnErrorMessage: err.message,
        ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
        ...(stderrTruncated ? { stderrTruncated: true } : {}),
        jsonStatus,
      });
    });

    child.on('close', (code, sig) => {
      if (jsonBuffer.trim().length > 0) {
        try {
          const parsed = JSON.parse(jsonBuffer.trim()) as Record<string, unknown>;
          // Never pair a late child-pid with a previously pinned start time after reap.
          if (typeof parsed['exit-code'] === 'number' && Number.isInteger(parsed['exit-code'])) {
            jsonStatus.exitCode = parsed['exit-code'];
          }
        } catch {
          // ignore
        }
      }
      const reasonAtClose = killReason;
      clearTimeout(timeoutTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (pipeTimer) clearTimeout(pipeTimer);
      if (snapshotTimer) clearInterval(snapshotTimer);
      options.signal?.removeEventListener('abort', onAbort);

      const finalize = (groupSurvived: boolean): void => {
        let finalKillReason: SandboxKillReason = reasonAtClose;
        let finalExitCode: number | null = code;
        let sandboxErrorMessage: string | undefined;

        if (reasonAtClose === 'none') {
          if (jsonStatus.exitCode !== undefined) {
            finalExitCode = jsonStatus.exitCode;
            if (groupSurvived) {
              finalKillReason = 'sandbox-error';
              sandboxErrorMessage = 'could not confirm sandbox teardown within the cleanup timeout';
            }
          } else {
            finalKillReason = 'sandbox-error';
            const errMsg = stderrText().trim();
            sandboxErrorMessage = errMsg.length > 0 ? errMsg : 'bwrap exited before reporting inner command exit-code';
          }
        }

        finish({
          exitCode: finalExitCode,
          signal: sig,
          stdout: stdoutText(),
          stderr: stderrText(),
          killReason: finalKillReason,
          ...(sandboxErrorMessage !== undefined ? { sandboxErrorMessage } : {}),
          ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
          ...(stderrTruncated ? { stderrTruncated: true } : {}),
          ...(groupSurvived ? { processGroupSurvived: true } : {}),
          jsonStatus,
        });
      };

      if (bwrapPid <= 0) {
        finalize(false);
        return;
      }

      if (jsonStatus.childPid !== undefined) {
        safeKillVerifiedPid(jsonStatus.childPid, jsonStatus.childPidStart, 'SIGKILL');
      }
      // 'close' follows the reap; see the 'exit' handler for why the group id is not signalled.
      void waitForSandboxGone(tracker, options.groupGoneTimeoutMs).then((gone) => {
        finalize(!gone || pipesHeld);
      });
    });
  });
}

function buildPreflightHints(input: {
  platform: NodeJS.Platform;
  bwrapPath: string | null;
  probeStderr: string;
  apparmorRestrictUnprivilegedUserns: string | null;
  unprivilegedUsernsClone: string | null;
  maxUserNamespaces: string | null;
}): string[] {
  if (input.platform !== 'linux') {
    return ['bubblewrap sandboxing requires Linux'];
  }
  if (input.bwrapPath === null) {
    return ['Install bubblewrap (e.g. sudo apt-get install -y bubblewrap).'];
  }
  const hints: string[] = [];
  if (
    input.apparmorRestrictUnprivilegedUserns === '1' ||
    /apparmor|uid map|RTM_NEWADDR|Permission denied/i.test(input.probeStderr)
  ) {
    hints.push(
      'Ubuntu 24.04 AppArmor may restrict unprivileged user namespaces for bwrap: load the bwrap-userns-restrict AppArmor profile (or /etc/apparmor.d/bwrap with userns,) via apparmor_parser -r.',
    );
  }
  if (input.unprivilegedUsernsClone === '0') {
    hints.push(
      'Kernel unprivileged user namespaces are disabled (kernel.unprivileged_userns_clone=0): enable kernel.unprivileged_userns_clone=1.',
    );
  }
  if (input.maxUserNamespaces === '0') {
    hints.push('User namespaces are disabled (user.max_user_namespaces=0): raise user.max_user_namespaces above 0.');
  }
  if (/Operation not permitted|Creating new namespace failed|uid map|RTM_NEWADDR|user namespace/i.test(input.probeStderr)) {
    hints.push(
      'If running inside LXC/Proxmox or a container, enable unprivileged user-namespace nesting (features: nesting=1).',
    );
  }
  if (hints.length === 0) {
    hints.push('Verify bwrap can create user, PID, and network namespaces on this Linux host.');
  }
  return hints;
}

export interface BwrapSandboxAdapterOptions {
  readonly bwrapBinary?: string;
  readonly probeTimeoutMs?: number;
  readonly sigkillGraceMs?: number;
  readonly groupGoneTimeoutMs?: number;
  readonly sysctlReader?: (sysctlPath: string) => string | null;
}

export class BwrapSandboxAdapter implements SandboxAdapter {
  readonly kind = 'bwrap';
  private readonly bwrapBinary: string;
  private readonly probeTimeoutMs: number;
  private readonly sigkillGraceMs: number;
  private readonly groupGoneTimeoutMs: number;
  private readonly sysctlReader: (sysctlPath: string) => string | null;

  constructor(options: BwrapSandboxAdapterOptions = {}) {
    this.bwrapBinary = options.bwrapBinary ?? DEFAULT_BWRAP_BINARY;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.sigkillGraceMs = options.sigkillGraceMs ?? DEFAULT_SIGKILL_GRACE_MS;
    this.groupGoneTimeoutMs = options.groupGoneTimeoutMs ?? DEFAULT_GROUP_GONE_TIMEOUT_MS;
    this.sysctlReader = options.sysctlReader ?? readSysctl;
  }

  async preflight(): Promise<PreflightResult> {
    const apparmorRestrictUnprivilegedUserns = this.sysctlReader(
      '/proc/sys/kernel/apparmor_restrict_unprivileged_userns',
    );
    const unprivilegedUsernsClone = this.sysctlReader('/proc/sys/kernel/unprivileged_userns_clone');
    const maxUserNamespaces = this.sysctlReader('/proc/sys/user/max_user_namespaces');

    if (process.platform !== 'linux') {
      const diagnostics: SandboxPreflightDiagnostics = {
        platform: process.platform,
        bwrapPath: null,
        probeCommand: [],
        probeExitCode: null,
        probeSignal: null,
        probeStderr: '',
        apparmorRestrictUnprivilegedUserns,
        unprivilegedUsernsClone,
        maxUserNamespaces,
        hints: buildPreflightHints({
          platform: process.platform,
          bwrapPath: null,
          probeStderr: '',
          apparmorRestrictUnprivilegedUserns,
          unprivilegedUsernsClone,
          maxUserNamespaces,
        }),
      };
      return {
        ok: false,
        adapter: this.kind,
        code: 'SANDBOX_UNAVAILABLE',
        message: 'bubblewrap sandbox is unavailable on non-Linux platforms',
        diagnostics,
      };
    }

    const bwrapPath = resolveExecutableOnPath(this.bwrapBinary);
    if (bwrapPath === null) {
      const diagnostics: SandboxPreflightDiagnostics = {
        platform: process.platform,
        bwrapPath: null,
        probeCommand: [],
        probeExitCode: null,
        probeSignal: null,
        probeStderr: '',
        apparmorRestrictUnprivilegedUserns,
        unprivilegedUsernsClone,
        maxUserNamespaces,
        hints: buildPreflightHints({
          platform: process.platform,
          bwrapPath: null,
          probeStderr: '',
          apparmorRestrictUnprivilegedUserns,
          unprivilegedUsernsClone,
          maxUserNamespaces,
        }),
      };
      return {
        ok: false,
        adapter: this.kind,
        code: 'SANDBOX_UNAVAILABLE',
        message: `bubblewrap binary '${this.bwrapBinary}' was not found or is not executable`,
        diagnostics,
      };
    }

    const probeArgs: string[] = [];
    const seenTargets = new Set<string>();
    appendSystemRootMounts(probeArgs, seenTargets);
    appendMinimalEtcMounts(probeArgs, seenTargets, false);
    probeArgs.push('--tmpfs', '/tmp');
    for (const prefix of resolveToolchainPrefixes(process.execPath, { allowWorkerClaude: false })) {
      if (!seenTargets.has(prefix)) {
        seenTargets.add(prefix);
        probeArgs.push('--ro-bind', prefix, prefix);
      }
    }
    probeArgs.push(
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--unshare-user',
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--unshare-net',
      '--die-with-parent',
      '--new-session',
      '--json-status-fd',
      '3',
      '--',
      process.execPath,
      '-e',
      'process.exit(0)',
    );

    const probeEnv: NodeJS.ProcessEnv = {
      PATH: buildSandboxPath(process.execPath),
      HOME: '/tmp',
      TMPDIR: '/tmp',
      LANG: 'C',
    };

    const probeResult = await spawnBwrapProcess(bwrapPath, probeArgs, tmpdir(), probeEnv, {
      timeoutMs: this.probeTimeoutMs,
      sigkillGraceMs: 250,
      groupGoneTimeoutMs: 1_000,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: DEFAULT_MAX_STDERR_BYTES,
    });

    const probeOk =
      probeResult.killReason === 'none' &&
      probeResult.exitCode === 0 &&
      probeResult.jsonStatus.exitCode === 0;

    if (!probeOk) {
      const probeStderr =
        probeResult.stderr.trim() ||
        probeResult.sandboxErrorMessage ||
        probeResult.spawnErrorMessage ||
        `bwrap probe failed (killReason=${probeResult.killReason}, exitCode=${String(probeResult.exitCode)})`;
      const diagnostics: SandboxPreflightDiagnostics = {
        platform: process.platform,
        bwrapPath,
        probeCommand: [bwrapPath, ...probeArgs],
        probeExitCode: probeResult.exitCode,
        probeSignal: probeResult.signal,
        probeStderr,
        apparmorRestrictUnprivilegedUserns,
        unprivilegedUsernsClone,
        maxUserNamespaces,
        hints: buildPreflightHints({
          platform: process.platform,
          bwrapPath,
          probeStderr,
          apparmorRestrictUnprivilegedUserns,
          unprivilegedUsernsClone,
          maxUserNamespaces,
        }),
      };
      return {
        ok: false,
        adapter: this.kind,
        code: 'SANDBOX_UNAVAILABLE',
        message: `bubblewrap preflight probe failed: ${probeStderr}`,
        diagnostics,
      };
    }

    const versionRes = await this.readBwrapVersion(bwrapPath);
    return {
      ok: true,
      adapter: this.kind,
      bwrapPath,
      ...(versionRes !== undefined ? { bwrapVersion: versionRes } : {}),
      proof: createSandboxPreflightProof({
        adapter: this.kind,
        capabilities: { userns: true, pidns: true, netns: true },
      }),
    };
  }

  private readBwrapVersion(bwrapPath: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      let out = '';
      let settled = false;
      const done = (value: string | undefined): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        const child = spawn(bwrapPath, ['--version'], {
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        });
        const timer = setTimeout(() => {
          safeKillPid(child.pid ?? -1, 'SIGKILL');
          done(undefined);
        }, 1_500);
        child.stdout?.on('data', (chunk: Buffer) => {
          if (out.length < 256) out += chunk.toString('utf8');
        });
        child.on('error', () => {
          clearTimeout(timer);
          done(undefined);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          const trimmed = out.trim();
          done(code === 0 && trimmed.length > 0 ? trimmed : undefined);
        });
      } catch {
        done(undefined);
      }
    });
  }

  async runWorker(profile: WorkerSandboxProfile, request: SandboxExecRequest): Promise<SandboxResult> {
    const preflight = await this.preflight();
    if (!preflight.ok) {
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: preflight.message,
        killReason: 'sandbox-unavailable',
        diagnostics: preflight.diagnostics,
      };
    }

    let staged: { stageDir: string; cleanup: () => void } | undefined;
    let bwrapArgs: string[];
    let cleanEnv: NodeJS.ProcessEnv;
    try {
      if (profile.homeSeedFiles && profile.homeSeedFiles.length > 0) {
        staged = stageHomeSeedFiles(profile.homeSeedFiles);
      }
      bwrapArgs = buildWorkerBwrapArgs(profile, request, {
        ...(staged ? { stagedHomeDir: staged.stageDir } : {}),
      });
      cleanEnv = buildWorkerEnv(profile, request.command);
    } catch (err) {
      staged?.cleanup();
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        killReason: 'spawn-error',
        spawnErrorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    try {
      const bwrapPath = preflight.bwrapPath ?? resolveExecutableOnPath(this.bwrapBinary) ?? this.bwrapBinary;
      const { jsonStatus: _ignored, ...result } = await spawnBwrapProcess(
        bwrapPath,
        bwrapArgs,
        realpathSync(request.cwd),
        cleanEnv,
        {
          timeoutMs: request.timeoutMs,
          sigkillGraceMs: request.sigkillGraceMs ?? this.sigkillGraceMs,
          groupGoneTimeoutMs: this.groupGoneTimeoutMs,
          maxStdoutBytes: request.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
          maxStderrBytes: request.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
          stdin: request.stdin,
          signal: request.signal,
        },
      );
      return result;
    } finally {
      staged?.cleanup();
    }
  }

  async runVerifier(profile: VerifierSandboxProfile, request: SandboxExecRequest): Promise<SandboxResult> {
    const preflight = await this.preflight();
    if (!preflight.ok) {
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: preflight.message,
        killReason: 'sandbox-unavailable',
        diagnostics: preflight.diagnostics,
      };
    }

    let bwrapArgs: string[];
    let cleanEnv: NodeJS.ProcessEnv;
    try {
      bwrapArgs = buildVerifierBwrapArgs(profile, request);
      cleanEnv = buildVerifierEnv(profile, request.command);
    } catch (err) {
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        killReason: 'spawn-error',
        spawnErrorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    const bwrapPath = preflight.bwrapPath ?? resolveExecutableOnPath(this.bwrapBinary) ?? this.bwrapBinary;
    const { jsonStatus: _ignored, ...result } = await spawnBwrapProcess(
      bwrapPath,
      bwrapArgs,
      realpathSync(request.cwd),
      cleanEnv,
      {
        timeoutMs: request.timeoutMs,
        sigkillGraceMs: request.sigkillGraceMs ?? this.sigkillGraceMs,
        groupGoneTimeoutMs: this.groupGoneTimeoutMs,
        maxStdoutBytes: request.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
        maxStderrBytes: request.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
        stdin: request.stdin,
        signal: request.signal,
      },
    );
    return result;
  }
}

export async function assertSandboxAvailable(adapter: SandboxAdapter): Promise<SandboxPreflightProof> {
  const result = await adapter.preflight();
  if (!result.ok) {
    throw new RunApprovalError('SANDBOX_UNAVAILABLE', result.message, result.diagnostics);
  }
  return result.proof;
}
