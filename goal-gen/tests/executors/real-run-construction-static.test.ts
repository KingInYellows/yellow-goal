/**
 * ADR-0020 / TBX-R1 static regression: `createRealRunExecutor` is the single construction site for
 * a real-run worker (`AgxClaudeCodeExecutor`), and `realRun` mode branches are completely removed
 * from `backend/src/`. `workerCommand` is a constructor-only test seam, so this scan ensures no
 * other production module passes it either.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const srcRoot = path.join(__dirname, '..', '..', 'backend', 'src');
const DEFINING_MODULE = 'executors/agx-claude-code-executor.ts';
const LEGACY_MODULE = 'executors/claude-code-executor.ts';
const CONSTRUCTION_SITE = 'executors/real-run-executor.ts';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [path.relative(srcRoot, full).split(path.sep).join('/')] : [];
  });
}

/** An object-literal key or shorthand, including quoted and quoted computed keys. */
const optionKey = (name: string) => new RegExp(String.raw`\b${name}\s*[:,}]|(["'])${name}\1\s*:|\[\s*(["'])${name}\2\s*\]\s*:`);

describe('real-run option key scan', () => {
  it.each(['realRun', 'workerCommand'])('recognizes supported key forms for %s', (name) => {
    for (const source of [
      `{ ${name}: config }`,
      `{ ${name} }`,
      `{ ${name}, other }`,
      `{ "${name}": config }`,
      `{ '${name}': config }`,
      `{ ["${name}"]: config }`,
      `{ [ '${name}' ] : config }`,
    ]) expect(source).toMatch(optionKey(name));
    expect(`{ ["${name}Suffix"]: config }`).not.toMatch(optionKey(name));
  });
});

describe('only real-run-executor.ts configures a real-run worker (ADR-0020 / TBX-R1)', () => {
  const files = sourceFiles(srcRoot);

  it('scans the defining module, legacy module, and construction site', () => {
    expect(files).toContain(DEFINING_MODULE);
    expect(files).toContain(LEGACY_MODULE);
    expect(files).toContain(CONSTRUCTION_SITE);
  });

  it('no production module under backend/src/ contains any realRun option or reference', () => {
    const keyOffenders = files.filter((file) => optionKey('realRun').test(readFileSync(path.join(srcRoot, file), 'utf8')));
    expect(keyOffenders).toEqual([]);
    const refOffenders = files.filter((file) => readFileSync(path.join(srcRoot, file), 'utf8').includes('realRun'));
    expect(refOffenders).toEqual([]);
  });

  it('only real-run-executor.ts imports or constructs AgxClaudeCodeExecutor', () => {
    const importers = files
      .filter((file) => file !== DEFINING_MODULE && file !== CONSTRUCTION_SITE)
      .filter((file) => {
        const source = readFileSync(path.join(srcRoot, file), 'utf8');
        return (
          /(?:from|import\s*\(|require\s*\()\s*['"][^'"]*agx-claude-code-executor['"]/.test(source) ||
          /\bnew\s+AgxClaudeCodeExecutor\b/.test(source)
        );
      });
    expect(importers).toEqual([]);
    const constructionSource = readFileSync(path.join(srcRoot, CONSTRUCTION_SITE), 'utf8');
    expect(constructionSource).toMatch(/\bnew\s+AgxClaudeCodeExecutor\b/);
  });

  it('only the executor modules and construction site pass/forward `workerCommand`', () => {
    const allowed = new Set([DEFINING_MODULE, LEGACY_MODULE, CONSTRUCTION_SITE]);
    const offenders = files
      .filter((file) => !allowed.has(file))
      .filter((file) => optionKey('workerCommand').test(readFileSync(path.join(srcRoot, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('the construction site passes workerCommand and does not pass realRun', () => {
    const source = readFileSync(path.join(srcRoot, CONSTRUCTION_SITE), 'utf8');
    expect(source).not.toMatch(optionKey('realRun'));
    expect(source).toMatch(optionKey('workerCommand'));
  });
});
