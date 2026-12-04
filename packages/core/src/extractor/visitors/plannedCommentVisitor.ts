// packages/core/src/extractor/visitors/plannedCommentVisitor.ts
// Language-level JSDoc / leading-comment detector for `@chomp-planned` (`chompPlanned`) blueprint stubs.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export interface PlannedMarkerMetadata {
  planned: true;
  planSummary?: string;
  planSpecPath?: string;
}

/**
 * Pure filesystem reader for `<repoRoot>/.git/HEAD` (including git worktree `.git` pointer files).
 * Avoids spawning any child process in Layer 0 while resolving the active git branch name when
 * `repoRoot` is a git repository root. Returns `undefined` when `<repoRoot>/.git` does not exist
 * (e.g. standalone test fixture directories).
 *
 * @param repoRoot Candidate repository root directory.
 * @returns Active branch name (e.g. `"plan/billing"`, `"feat/billing"`, `"main"`, or `"HEAD"` on detached HEAD), or `undefined`.
 *
 * @example
 * const branch = readLightweightGitHeadBranch('/path/to/repo');
 */
export function readLightweightGitHeadBranch(repoRoot: string): string | undefined {
  const dotGitPath = path.join(path.resolve(repoRoot), '.git');
  if (!fs.existsSync(dotGitPath)) return undefined;
  try {
    const stat = fs.statSync(dotGitPath);
    let gitDir = dotGitPath;
    if (stat.isFile()) {
      const ptr = fs.readFileSync(dotGitPath, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(ptr);
      if (!match) return undefined;
      gitDir = path.resolve(repoRoot, match[1].trim());
    }
    const headPath = path.join(gitDir, 'HEAD');
    if (!fs.existsSync(headPath)) return undefined;
    const headRaw = fs.readFileSync(headPath, 'utf8').trim();
    const refMatch = /^ref:\s*(?:refs\/heads\/)?(.+)$/i.exec(headRaw);
    if (refMatch && refMatch[1].trim()) {
      return refMatch[1].trim();
    }
    return headRaw ? 'HEAD' : undefined;
  } catch {
    return undefined;
  }
}

const PLANNED_TAG_LINE_RE =
  /^(?:@chomp-planned|@chompPlanned|chompPlanned)(?:\s*[:\-–—]\s*|\s+|$)(.*)$/i;
const SPEC_TAG_LINE_RE =
  /^(?:@spec|@chomp-spec|@chompSpec)(?:\s*[:\-–—]\s*|\s+)(.+)$/i;

function cleanSpecPathText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const firstToken = raw
    .replace(/\*+\/\s*$/, '')
    .split(/\r?\n/)[0]
    ?.replace(/^\s*\*\s?/, '')
    .trim()
    .split(/\s+/)[0]
    ?.replace(/^['"`]+|['"`]+$/g, '')
    .trim();
  return firstToken && firstToken.length > 0 ? firstToken : undefined;
}

function inspectSingleAstNodeForSpecPath(
  target: ts.Node,
  sourceFile: ts.SourceFile
): string | undefined {
  const fullText = sourceFile.text;
  const ranges = ts.getLeadingCommentRanges(fullText, target.getFullStart());
  if (!ranges || ranges.length === 0) return undefined;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i];
    const slice = fullText.slice(range.pos, range.end);
    const body = slice
      .replace(/^\/\*+/, '')
      .replace(/\*+\/$/, '')
      .replace(/^\/\/+/, '');
    for (const rawLine of body.split(/\r?\n/)) {
      const stripped = rawLine.replace(/^\s*\*\s?/, '').trim();
      const m = SPEC_TAG_LINE_RE.exec(stripped);
      if (m) {
        const specPath = cleanSpecPathText(m[1]);
        if (specPath) return specPath;
      }
    }
  }
  return undefined;
}

/**
 * Extracts an optional `@spec <path>` / `@chomp-spec <path>` reference attached to `node`
 * (preserved even after `@chomp-planned` is removed upon graduation).
 */
export function extractSpecMarkerPath(
  node: ts.Node,
  sourceFile: ts.SourceFile
): string | undefined {
  const direct = inspectSingleAstNodeForSpecPath(node, sourceFile);
  if (direct) return direct;
  if (
    node.parent &&
    ts.isExpressionStatement(node.parent) &&
    node.parent.expression === node
  ) {
    const fromStmt = inspectSingleAstNodeForSpecPath(node.parent, sourceFile);
    if (fromStmt) return fromStmt;
  }
  if (
    node.parent &&
    ts.isVariableDeclarationList(node.parent) &&
    node.parent.declarations.length === 1 &&
    node.parent.parent &&
    ts.isVariableStatement(node.parent.parent)
  ) {
    return inspectSingleAstNodeForSpecPath(node.parent.parent, sourceFile);
  }
  return undefined;
}

function cleanSummaryText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/\*+\/\s*$/, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*\s?/, '').trim())
    .filter((line) => Boolean(line) && !line.startsWith('@'))
    .join(' ')
    .replace(/^[:\-–—]\s*/, '')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function inspectSingleAstNodeForPlannedMarker(
  target: ts.Node,
  sourceFile: ts.SourceFile
): PlannedMarkerMetadata | null {
  const fullText = sourceFile.text;
  const ranges = ts.getLeadingCommentRanges(fullText, target.getFullStart());
  if (!ranges || ranges.length === 0) return null;

  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i];
    const slice = fullText.slice(range.pos, range.end);
    const body = slice
      .replace(/^\/\*+/, '')
      .replace(/\*+\/$/, '')
      .replace(/^\/\/+/, '');
    const lines = body.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const stripped = lines[idx].replace(/^\s*\*\s?/, '').trim();
      if (!stripped) continue;
      const match = PLANNED_TAG_LINE_RE.exec(stripped);
      if (match) {
        const summaryParts: string[] = [];
        if (match[1]?.trim()) {
          summaryParts.push(match[1].trim());
        }
        for (let nextIdx = idx + 1; nextIdx < lines.length; nextIdx++) {
          const cont = lines[nextIdx].replace(/^\s*\*\s?/, '').trim();
          if (!cont || cont.startsWith('@')) break;
          summaryParts.push(cont);
        }
        const planSummary = cleanSummaryText(summaryParts.join(' '));
        const planSpecPath = inspectSingleAstNodeForSpecPath(target, sourceFile);
        return {
          planned: true,
          ...(planSummary ? { planSummary } : {}),
          ...(planSpecPath ? { planSpecPath } : {}),
        };
      }
    }
  }

  return null;
}

/**
 * Inspects JSDoc tags and leading comments attached to `node` (or its statement wrapper for
 * single-declaration `VariableDeclaration` and top-level `CallExpression` route statements)
 * for `@chomp-planned [optional summary]` or `chompPlanned` markers.
 */
export function extractPlannedMarkerMetadata(
  node: ts.Node,
  sourceFile: ts.SourceFile
): PlannedMarkerMetadata | null {
  // Never treat type-only declarations or imports as executable `@chomp-planned` contracts
  // (e.g. when a `Props` interface is inserted below a scaffolded `@chomp-planned` JSDoc).
  if (
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isImportDeclaration(node) ||
    ts.isEnumDeclaration(node)
  ) {
    return null;
  }
  const direct = inspectSingleAstNodeForPlannedMarker(node, sourceFile);
  if (direct) return direct;

  if (
    node.parent &&
    ts.isExpressionStatement(node.parent) &&
    node.parent.expression === node
  ) {
    const fromStmt = inspectSingleAstNodeForPlannedMarker(node.parent, sourceFile);
    if (fromStmt) return fromStmt;
  }

  if (
    node.parent &&
    ts.isVariableDeclarationList(node.parent) &&
    node.parent.declarations.length === 1 &&
    node.parent.parent &&
    ts.isVariableStatement(node.parent.parent)
  ) {
    const fromVarStmt = inspectSingleAstNodeForPlannedMarker(
      node.parent.parent,
      sourceFile
    );
    if (fromVarStmt) return fromVarStmt;
  }

  return null;
}
