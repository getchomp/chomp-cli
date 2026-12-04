import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import ts from "typescript";
import {
  CORE_EXTRACTOR_VERSION,
  analyzeTarget,
  computeStructuralHealthMetrics,
  type RepresentationGraph,
  type StructuralNode,
} from "@getchomp/core";
import { createSQLiteStorage, type ChompStorage } from "@getchomp/db";
import {
  resolveActiveUiBaseUrl,
  resolveRepoGitBranch,
  resolveRepoName,
} from "./pluginRunner.js";
import { manageGuidedStories, type StoriesScope } from "./storiesTool.js";

export type PlanArchitectureAction = "status" | "scaffold" | "start" | "graduate";
export type PlannedContractKind = "function" | "class" | "component" | "route";

export interface PlanScaffoldPackageSpec {
  /** Workspace-relative directory path (e.g. "packages/billing" or "apps/worker"). */
  path: string;
  /** Package manifest name (e.g. "@acme/billing"). */
  name: string;
  /** Architectural summary stored in package.json#chomp.summary. */
  summary?: string;
  /** Optional repo-relative spec document path stored in package.json#chomp.spec (e.g. ".kiro/specs/billing/requirements.md"). */
  specPath?: string;
  /** Planned workspace package dependencies (e.g. ["@acme/core", "@acme/db"]). */
  workspaceDependencies?: string[];
}

export interface PlanContractParamSpec {
  name: string;
  type: string;
}

export interface PlanPlannedCallSpec {
  /** Module specifier to import from (e.g. "@acme/db" or "./repository.js"). */
  importFrom: string;
  /** Target exported symbol name to invoke in the planned call stub. */
  symbolName: string;
}

export interface PlanClassMethodSpec {
  name: string;
  summary?: string;
  specPath?: string;
  params?: PlanContractParamSpec[];
  returnType?: string;
  plannedCalls?: PlanPlannedCallSpec[];
}

export interface PlanScaffoldContractSpec {
  /** Optional owning package directory path (e.g. "packages/billing"). */
  packagePath?: string;
  /** Repo-relative or package-relative TypeScript source path (e.g. "packages/billing/src/index.ts" or "src/index.ts"). */
  filePath: string;
  /** Exported symbol name (e.g. "createCheckoutSession", "BillingService", "GET"). */
  symbolName: string;
  /** Stub declaration shape (defaults to "function"). */
  kind?: PlannedContractKind;
  /** Architectural intent written to the leading `@chomp-planned` JSDoc marker. */
  summary?: string;
  /** Optional repo-relative spec document path written as `@spec <path>` in the leading JSDoc. */
  specPath?: string;
  /** Typed parameter list so syntactic L1 Port Valves (`inputTypes`) hydrate immediately. */
  params?: PlanContractParamSpec[];
  /** Explicit TypeScript return type annotation (`outputType`). */
  returnType?: string;
  /** Optional planned public methods when `kind === "class"`. */
  methods?: PlanClassMethodSpec[];
  /** Planned downstream calls emitted as deterministic AST call stubs (`sk1/CALL/Import/Id`). */
  plannedCalls?: PlanPlannedCallSpec[];
}

export interface GraduateContractSelector {
  filePath?: string;
  symbolName: string;
}

export interface PlanGuidedFlowSummary {
  id: string;
  title: string;
  scope: StoriesScope;
  filePath: string;
  stepCount: number;
  flowUrl?: string;
}

export interface PlanArchitectureInput {
  repoPath: string;
  action: PlanArchitectureAction;
  /** Optional explicit SQLite DB path (defaults to `<repoPath>/.chomp/graph.db`). */
  dbPath?: string;
  /** Optional canonical repository ID when resolved by MCP context. */
  repoId?: string;
  /** Optional canonical repository display name when resolved by MCP context. */
  repoName?: string;
  /**
   * Optional plan slug (e.g. "core-formula-engine") used to derive canonical
   * `plan/<slug>` (plan branch) and `feat/<slug>` (implementation branch) names,
   * auto-discover `.kiro/specs/<slug>/requirements.md`, and seed a Guided flow.
   */
  slug?: string;
  /** Optional repo-relative spec document path (e.g. ".kiro/specs/core-formula-engine/requirements.md"). */
  specPath?: string;
  /** Optional human-readable plan title used when seeding the Guided flow. */
  title?: string;
  /** Optional git branch to create/switch before scaffolding (normalized to carry the `plan/` flag prefix). */
  createBranch?: string;
  /** Optional implementation branch name for `action: "start"` (defaults to `feat/<slug>`). */
  implementationBranch?: string;
  /** When true on `action: "scaffold"` (default: true), upserts a Guided flow in `.chomp/stories.json`. */
  createGuidedFlow?: boolean;
  /** Target manifest scope for the auto-seeded Guided flow (`"local"` default or `"repo"`). */
  guidedFlowScope?: StoriesScope;
  /** Packages to scaffold (`action: "scaffold"`) or graduate (`action: "graduate"`). */
  packages?: Array<PlanScaffoldPackageSpec | string>;
  /** Contracts to scaffold (`action: "scaffold"`) or graduate (`action: "graduate"`). */
  contracts?: Array<PlanScaffoldContractSpec | GraduateContractSelector | string>;
  /**
   * When true on `action: "graduate"` (default when no explicit targets are passed),
   * automatically strips `@chomp-planned` from contracts whose bodies now contain real
   * implementation logic and graduates `"chomp.planned"` packages once all their stubs are implemented.
   */
  autoGraduateImplemented?: boolean;
  /** Optional custom storage factory for testing. */
  storageFactory?: (dbPath: string) => ChompStorage;
  /** Optional hook invoked after `.chomp/graph.db` is saved so callers can invalidate caches. */
  onGraphPersisted?: (dbPath: string) => void;
}

export interface PlannedPackageStatusItem {
  boundaryId: string;
  name: string;
  packageLabel: string;
  packagePath: string;
  planned: boolean;
  isEmptyScaffold: boolean;
  planSummary?: string;
  planSpecPath?: string;
  plannedContractCount: number;
  implementedContractCount: number;
  workspaceDependencies: string[];
  readyToGraduate: boolean;
}

export interface PlannedContractStatusItem {
  id: string;
  name: string;
  symbolName: string;
  entityType: string;
  packageName: string;
  filePath: string;
  lineNumber?: number;
  planSummary?: string;
  planSpecPath?: string;
  readyToGraduate: boolean;
  outgoingCalls: string[];
}

export interface PlannedWorkspaceLinkItem {
  sourcePackage: string;
  targetPackage: string;
  resolvedCallCount: number;
  status: "PLANNED_MANIFEST_ONLY" | "PLANNED_STUB_CALLS" | "IMPLEMENTED_CALLS";
}

export interface PlanArchitectureResult {
  action: PlanArchitectureAction;
  repoPath: string;
  dbPath: string;
  slug?: string;
  planBranch?: string;
  implementationBranch?: string;
  specPath?: string;
  activeBranch?: string;
  createdOrSwitchedBranch?: string;
  warning?: string;
  healthStatus: "PASS" | "WARN" | "PLANNED";
  summary: {
    plannedPackageCount: number;
    emptyScaffoldPackageCount: number;
    plannedContractCount: number;
    readyToGraduateContractCount: number;
    plannedWorkspaceLinkCount: number;
  };
  guidedFlow?: PlanGuidedFlowSummary;
  scaffolded?: {
    packagesWritten: string[];
    filesWritten: string[];
    contractsWritten: string[];
    skippedExistingContracts: string[];
  };
  graduated?: {
    contractsGraduated: Array<{ symbolName: string; filePath: string }>;
    packagesGraduated: string[];
    detachedCommentsCleaned?: string[];
    filesModified: string[];
  };
  plannedPackages: PlannedPackageStatusItem[];
  plannedContracts: PlannedContractStatusItem[];
  plannedWorkspaceLinks: PlannedWorkspaceLinkItem[];
}

const PLANNED_TAG_LINE_RE =
  /^(?:@chomp-planned|@chompPlanned|chompPlanned)(?:\s*[:\-–—]|\s+|$)/i;

function commentHasLeadingPlannedTag(rawComment: string): boolean {
  const body = rawComment
    .replace(/^\/\*+/, "")
    .replace(/\*+\/$/, "")
    .replace(/^\/\/+/, "");
  return body
    .split(/\r?\n/)
    .some((line) => PLANNED_TAG_LINE_RE.test(line.replace(/^\s*\*\s?/, "").trim()));
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_CEILING_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_PREFIX;
  return env;
}

function toPosixRel(p: string): string {
  return p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function resolveSafeRepoPath(repoRoot: string, relInput: string): {
  absPath: string;
  relPath: string;
} {
  const cleaned = toPosixRel(relInput);
  if (!cleaned) {
    return { absPath: resolve(repoRoot), relPath: "." };
  }
  const absPath = resolve(repoRoot, cleaned);
  const rel = relative(resolve(repoRoot), absPath).replace(/\\/g, "/");
  if (rel.startsWith("..") || resolve(repoRoot, rel) !== absPath) {
    throw new Error(
      `Refusing to access path '${relInput}' outside repository root '${repoRoot}'.`,
    );
  }
  return { absPath, relPath: rel || "." };
}

function loadExcludeWorkspaces(repoRoot: string): string[] {
  const cfgPath = resolve(repoRoot, "chomp.config.json");
  if (!existsSync(cfgPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
    return Array.isArray(parsed?.excludeWorkspaces)
      ? parsed.excludeWorkspaces.filter((x: unknown): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function readGitCommitSha(repoRoot: string): string | undefined {
  if (!existsSync(resolve(repoRoot, ".git"))) return undefined;
  try {
    const sha = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: cleanGitEnv(),
    }).trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

function inspectWorkingTreeState(repoRoot: string): {
  workingTreeDirty: boolean;
  dirtyFiles: string[];
} {
  if (!existsSync(resolve(repoRoot, ".git"))) {
    return { workingTreeDirty: false, dirtyFiles: [] };
  }
  try {
    const out = execFileSync(
      "git",
      ["-C", repoRoot, "status", "--porcelain", "--untracked-files=normal"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: cleanGitEnv() },
    );
    const dirtyFiles = out
      .split(/\r?\n/)
      .filter((l) => l.length > 3)
      .map((l) => l.slice(3).trim())
      .filter((p) => Boolean(p) && !p.startsWith(".chomp/") && p !== ".chomp");
    return {
      workingTreeDirty: dirtyFiles.length > 0,
      dirtyFiles: dirtyFiles.slice(0, 50),
    };
  } catch {
    return { workingTreeDirty: false, dirtyFiles: [] };
  }
}

function ensureLocalGitExcludeHasChomp(repoRoot: string): void {
  const gitEntry = resolve(repoRoot, ".git");
  if (!existsSync(gitEntry)) return;
  try {
    const stat = statSync(gitEntry);
    let gitDir = gitEntry;
    if (stat.isFile()) {
      const ptr = readFileSync(gitEntry, "utf8").trim();
      const m = /^gitdir:\s*(.+)$/i.exec(ptr);
      if (m) {
        gitDir = resolve(repoRoot, m[1].trim());
      }
    }
    const excludePath = resolve(gitDir, "info", "exclude");
    mkdirSync(dirname(excludePath), { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (!lines.includes(".chomp/") && !lines.includes(".chomp")) {
      const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
      writeFileSync(excludePath, `${existing}${sep}.chomp/\n`, "utf8");
    }
  } catch {
    // Non-fatal in read-only git sandboxes
  }
}

export function normalizePlanSlug(raw: string): string {
  return raw
    .trim()
    .replace(/^refs\/heads\//i, "")
    .replace(/^(?:plan|plans|feat|feature|blueprint|spec)\//i, "")
    .replace(/\s+/g, "-")
    .replace(/^[-/]+|[-/]+$/g, "");
}

export function formatPlanBranchName(rawSlugOrBranch: string): string {
  const slug = normalizePlanSlug(rawSlugOrBranch);
  if (!slug) {
    throw new Error(`Invalid plan branch slug '${rawSlugOrBranch}'.`);
  }
  return `plan/${slug}`;
}

export function formatImplBranchName(rawSlugOrBranch: string): string {
  const slug = normalizePlanSlug(rawSlugOrBranch);
  if (!slug) {
    throw new Error(`Invalid implementation branch slug '${rawSlugOrBranch}'.`);
  }
  return `feat/${slug}`;
}

function gitLocalBranchExists(repoRoot: string, branchName: string): boolean {
  if (!existsSync(resolve(repoRoot, ".git"))) return false;
  try {
    execFileSync(
      "git",
      ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
      { stdio: "ignore", env: cleanGitEnv() },
    );
    return true;
  } catch {
    return false;
  }
}

function createOrSwitchGitBranch(
  repoRoot: string,
  branchName: string,
  fromRef?: string,
): string {
  const clean = branchName.trim();
  if (
    !clean ||
    clean.startsWith("-") ||
    clean.includes("..") ||
    /[\s~^:?*[\\]/.test(clean)
  ) {
    throw new Error(`Invalid git branch name '${branchName}'.`);
  }
  if (!existsSync(resolve(repoRoot, ".git"))) {
    throw new Error(
      `Cannot create or switch to git branch '${clean}': '${repoRoot}' is not a git repository.`,
    );
  }
  const env = cleanGitEnv();
  const branchExists = gitLocalBranchExists(repoRoot, clean);

  if (branchExists) {
    execFileSync("git", ["-C", repoRoot, "checkout", clean], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
  } else {
    const args = fromRef
      ? ["-C", repoRoot, "checkout", "-b", clean, fromRef]
      : ["-C", repoRoot, "checkout", "-b", clean];
    execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
  }
  return clean;
}

function discoverSpecPathForRepo(
  repoRoot: string,
  explicitSpecPath: string | undefined,
  slug: string | undefined,
): string | undefined {
  if (explicitSpecPath && explicitSpecPath.trim()) {
    const { relPath } = resolveSafeRepoPath(repoRoot, explicitSpecPath.trim());
    return relPath === "." ? undefined : relPath;
  }
  if (!slug) return undefined;
  const cleanSlug = normalizePlanSlug(slug);
  if (!cleanSlug) return undefined;
  const candidates = [
    `.kiro/specs/${cleanSlug}/requirements.md`,
    `.kiro/specs/${cleanSlug}/design.md`,
    `.kiro/specs/${cleanSlug}/tasks.md`,
    `.project/specs/${cleanSlug}/requirements.md`,
    `.project/blueprints/${cleanSlug}.md`,
    `specs/${cleanSlug}/requirements.md`,
  ];
  for (const cand of candidates) {
    try {
      const { absPath, relPath } = resolveSafeRepoPath(repoRoot, cand);
      if (existsSync(absPath)) {
        return relPath;
      }
    } catch {
      // Ignore invalid candidate paths
    }
  }
  return undefined;
}

function workspacePatternCoversPath(pattern: string, pkgRelPath: string): boolean {
  const normPat = toPosixRel(pattern);
  const normPkg = toPosixRel(pkgRelPath);
  if (!normPat || !normPkg) return false;
  if (normPat === normPkg) return true;
  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    return normPkg.startsWith(`${prefix}/`);
  }
  if (normPat.endsWith("/*")) {
    const prefix = normPat.slice(0, -2);
    const segments = normPkg.split("/");
    const prefixSegments = prefix.split("/");
    return (
      segments.length === prefixSegments.length + 1 &&
      normPkg.startsWith(`${prefix}/`)
    );
  }
  return false;
}

function deriveWorkspaceGlobForPath(pkgRelPath: string): string {
  const segments = toPosixRel(pkgRelPath).split("/").filter(Boolean);
  if (segments.length === 2 && (segments[0] === "packages" || segments[0] === "apps")) {
    return `${segments[0]}/*`;
  }
  if (segments.length >= 2) {
    return `${segments.slice(0, -1).join("/")}/*`;
  }
  return toPosixRel(pkgRelPath);
}

function ensureWorkspaceCoversPackage(
  repoRoot: string,
  pkgRelPath: string,
  filesWritten: Set<string>,
): void {
  const normPkg = toPosixRel(pkgRelPath);
  if (!normPkg || normPkg === ".") return;
  const desiredGlob = deriveWorkspaceGlobForPath(normPkg);

  const pnpmWsPath = resolve(repoRoot, "pnpm-workspace.yaml");
  if (existsSync(pnpmWsPath)) {
    const raw = readFileSync(pnpmWsPath, "utf8");
    const existingPatterns: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/.exec(line);
      if (m) existingPatterns.push(m[1].trim());
    }
    if (existingPatterns.some((p) => workspacePatternCoversPath(p, normPkg))) {
      return;
    }
    const sep = raw.endsWith("\n") ? "" : "\n";
    const next = /packages\s*:/m.test(raw)
      ? `${raw}${sep}  - "${desiredGlob}"\n`
      : `${raw}${sep}packages:\n  - "${desiredGlob}"\n`;
    writeFileSync(pnpmWsPath, next, "utf8");
    filesWritten.add("pnpm-workspace.yaml");
    return;
  }

  const rootPkgPath = resolve(repoRoot, "package.json");
  if (existsSync(rootPkgPath)) {
    try {
      const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
      if (Array.isArray(rootPkg.workspaces)) {
        if (!rootPkg.workspaces.some((p: string) => workspacePatternCoversPath(String(p), normPkg))) {
          rootPkg.workspaces.push(desiredGlob);
          writeFileSync(rootPkgPath, JSON.stringify(rootPkg, null, 2) + "\n", "utf8");
          filesWritten.add("package.json");
        }
        return;
      }
      if (rootPkg.workspaces && Array.isArray(rootPkg.workspaces.packages)) {
        if (
          !rootPkg.workspaces.packages.some((p: string) =>
            workspacePatternCoversPath(String(p), normPkg),
          )
        ) {
          rootPkg.workspaces.packages.push(desiredGlob);
          writeFileSync(rootPkgPath, JSON.stringify(rootPkg, null, 2) + "\n", "utf8");
          filesWritten.add("package.json");
        }
        return;
      }
    } catch {
      // Fall through to creating pnpm-workspace.yaml
    }
  }

  const globs = new Set<string>();
  if (existsSync(resolve(repoRoot, "packages"))) globs.add("packages/*");
  if (existsSync(resolve(repoRoot, "apps"))) globs.add("apps/*");
  globs.add(desiredGlob);
  const yaml = `packages:\n${[...globs].map((g) => `  - "${g}"`).join("\n")}\n`;
  writeFileSync(pnpmWsPath, yaml, "utf8");
  filesWritten.add("pnpm-workspace.yaml");
}

const IGNORED_PACKAGE_SCAN_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".turbo",
  "coverage",
  ".chomp",
  ".git",
]);

function hasExistingNonStubPackageSources(pkgDir: string): boolean {
  if (!existsSync(pkgDir)) return false;
  const walk = (dir: string): boolean => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_PACKAGE_SCAN_DIRS.has(entry.name)) continue;
        if (walk(join(dir, entry.name))) return true;
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (/\.(?:css|scss|sass|less|vue|svelte|astro|mdx)$/.test(lower)) {
        return true;
      }
      if (lower.endsWith(".d.ts")) continue;
      if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(lower)) continue;
      if (!/\.[cm]?[jt]sx?$/.test(lower)) continue;
      const absFile = join(dir, entry.name);
      let text = "";
      try {
        text = readFileSync(absFile, "utf8");
      } catch {
        continue;
      }
      if (!text.trim()) continue;
      const inspected = inspectFileDeclarations(text, entry.name);
      for (const decl of inspected.declarations.values()) {
        if (!decl.hasPlannedMarker && !decl.isStub) {
          return true;
        }
      }
      if (inspected.hasNonStubTopLevelCode) {
        return true;
      }
    }
    return false;
  };
  return walk(pkgDir);
}

function scaffoldPackageManifestAndConfig(
  repoRoot: string,
  spec: PlanScaffoldPackageSpec,
  defaultSpecPath: string | undefined,
  filesWritten: Set<string>,
  packagesWritten: string[],
): void {
  const { absPath: pkgDir, relPath: pkgRel } = resolveSafeRepoPath(repoRoot, spec.path);
  const manifestPath = resolve(pkgDir, "package.json");
  const hadExistingManifest = existsSync(manifestPath);
  const hadRealSourcesBeforeScaffold =
    existsSync(pkgDir) && hasExistingNonStubPackageSources(pkgDir);
  ensureWorkspaceCoversPackage(repoRoot, pkgRel, filesWritten);

  const effectiveSpecPath = spec.specPath?.trim()
    ? resolveSafeRepoPath(repoRoot, spec.specPath.trim()).relPath
    : defaultSpecPath;

  mkdirSync(resolve(pkgDir, "src"), { recursive: true });
  let manifest: Record<string, any> = {};
  if (hadExistingManifest) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      manifest = {};
    }
  }

  const nextManifest: Record<string, any> = {
    name: spec.name.trim(),
    version: typeof manifest.version === "string" ? manifest.version : "0.0.0",
    private: typeof manifest.private === "boolean" ? manifest.private : true,
    type: typeof manifest.type === "string" ? manifest.type : "module",
    main: typeof manifest.main === "string" ? manifest.main : "./src/index.ts",
    types: typeof manifest.types === "string" ? manifest.types : "./src/index.ts",
    ...manifest,
  };
  nextManifest.name = spec.name.trim();

  const prevChomp =
    manifest.chomp && typeof manifest.chomp === "object" && !Array.isArray(manifest.chomp)
      ? manifest.chomp
      : {};
  const shouldMarkPackagePlanned =
    !hadExistingManifest ||
    prevChomp.planned === true ||
    !hadRealSourcesBeforeScaffold;
  const nextChomp: Record<string, any> = {
    ...prevChomp,
    ...(shouldMarkPackagePlanned ? { planned: true } : {}),
    ...(spec.summary && spec.summary.trim() ? { summary: spec.summary.trim() } : {}),
    ...(effectiveSpecPath && effectiveSpecPath !== "." ? { spec: effectiveSpecPath } : {}),
  };
  if (!shouldMarkPackagePlanned) {
    delete nextChomp.planned;
  }
  if (Object.keys(nextChomp).length > 0) {
    nextManifest.chomp = nextChomp;
  } else {
    delete nextManifest.chomp;
  }

  if (spec.workspaceDependencies && spec.workspaceDependencies.length > 0) {
    const deps: Record<string, string> =
      nextManifest.dependencies && typeof nextManifest.dependencies === "object"
        ? { ...nextManifest.dependencies }
        : {};
    const devDeps: Record<string, string> =
      nextManifest.devDependencies && typeof nextManifest.devDependencies === "object"
        ? nextManifest.devDependencies
        : {};
    const peerDeps: Record<string, string> =
      nextManifest.peerDependencies && typeof nextManifest.peerDependencies === "object"
        ? nextManifest.peerDependencies
        : {};
    for (const rawDep of spec.workspaceDependencies) {
      const dep = rawDep.trim();
      if (!dep) continue;
      if (!(dep in deps) && !(dep in devDeps) && !(dep in peerDeps)) {
        deps[dep] = "workspace:*";
      }
    }
    nextManifest.dependencies = deps;
  }

  writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2) + "\n", "utf8");
  filesWritten.add(posix.join(pkgRel === "." ? "" : pkgRel, "package.json"));
  packagesWritten.push(spec.name.trim());

  const tsconfigPath = resolve(pkgDir, "tsconfig.json");
  if (!existsSync(tsconfigPath)) {
    const rootTsconfig = resolve(repoRoot, "tsconfig.json");
    const relToRoot = relative(pkgDir, rootTsconfig).replace(/\\/g, "/");
    const tsconfigObj = existsSync(rootTsconfig)
      ? {
          extends: relToRoot.startsWith(".") ? relToRoot : `./${relToRoot}`,
          include: ["src"],
        }
      : {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            skipLibCheck: true,
          },
          include: ["src"],
        };
    writeFileSync(tsconfigPath, JSON.stringify(tsconfigObj, null, 2) + "\n", "utf8");
    filesWritten.add(posix.join(pkgRel === "." ? "" : pkgRel, "tsconfig.json"));
  }
}

function sanitizeSummaryForJsDoc(summary: string | undefined): string {
  if (!summary) return "";
  return summary.replace(/\*\//g, "* /").replace(/\s+/g, " ").trim();
}

function formatParamsSignature(params?: PlanContractParamSpec[]): string {
  if (!params || params.length === 0) return "";
  return params
    .map((p) => `${p.name.trim()}: ${(p.type || "unknown").trim()}`)
    .join(", ");
}

function extractSimpleIdentifierParamNames(params?: PlanContractParamSpec[]): string[] {
  if (!params) return [];
  const names: string[] = [];
  for (const p of params) {
    const raw = p.name.trim().replace(/^\.\.\./, "").replace(/\?$/, "").trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(raw)) {
      names.push(raw);
    }
  }
  return names;
}

function renderStubBodyLines(
  qualifiedName: string,
  params: PlanContractParamSpec[] | undefined,
  plannedCalls: PlanPlannedCallSpec[] | undefined,
  indent: string,
): string[] {
  const lines: string[] = [];
  for (const paramName of extractSimpleIdentifierParamNames(params)) {
    lines.push(`${indent}void ${paramName};`);
  }
  const validCalls = (plannedCalls ?? []).filter(
    (c) => Boolean(c.symbolName?.trim()) && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c.symbolName.trim()),
  );
  if (validCalls.length > 0) {
    lines.push(`${indent}if (Boolean(false)) {`);
    for (const c of validCalls) {
      const sym = c.symbolName.trim();
      lines.push(
        `${indent}  void ${sym}(...([] as unknown as Parameters<typeof ${sym}>));`,
      );
    }
    lines.push(`${indent}}`);
  }
  lines.push(
    `${indent}throw new Error(${JSON.stringify(`Planned contract not yet implemented: ${qualifiedName}`)});`,
  );
  return lines;
}

function formatPlannedJsDoc(
  summary: string | undefined,
  specPath: string | undefined,
  indent = "",
): string {
  const cleanSummary = sanitizeSummaryForJsDoc(summary);
  const cleanSpec = specPath ? toPosixRel(specPath).replace(/\s+/g, "") : "";
  if (!cleanSpec || cleanSpec === ".") {
    return cleanSummary
      ? `${indent}/** @chomp-planned ${cleanSummary} */`
      : `${indent}/** @chomp-planned */`;
  }
  const plannedLine = cleanSummary
    ? `${indent} * @chomp-planned ${cleanSummary}`
    : `${indent} * @chomp-planned`;
  return [
    `${indent}/**`,
    plannedLine,
    `${indent} * @spec ${cleanSpec}`,
    `${indent} */`,
  ].join("\n");
}

function renderContractStubDeclaration(
  spec: PlanScaffoldContractSpec,
  defaultSpecPath?: string,
): string {
  const sym = spec.symbolName.trim();
  const effectiveSpec = spec.specPath?.trim() || defaultSpecPath;
  const jsDoc = formatPlannedJsDoc(spec.summary, effectiveSpec, "");

  if (spec.kind === "class") {
    const classLines: string[] = [jsDoc, `export class ${sym} {`];
    const methods: PlanClassMethodSpec[] =
      spec.methods && spec.methods.length > 0
        ? spec.methods
        : spec.plannedCalls && spec.plannedCalls.length > 0
          ? [
              {
                name: "execute",
                summary: spec.summary,
                specPath: effectiveSpec,
                params: spec.params,
                returnType: spec.returnType,
                plannedCalls: spec.plannedCalls,
              },
            ]
          : [];
    for (let i = 0; i < methods.length; i++) {
      const m = methods[i];
      const mName = m.name.trim();
      const mDoc = formatPlannedJsDoc(
        m.summary,
        m.specPath?.trim() || effectiveSpec,
        "  ",
      );
      const mParams = formatParamsSignature(m.params);
      const mRet = m.returnType?.trim() ? `: ${m.returnType.trim()}` : "";
      if (i > 0) classLines.push("");
      classLines.push(mDoc);
      classLines.push(`  ${mName}(${mParams})${mRet} {`);
      classLines.push(
        ...renderStubBodyLines(`${sym}.${mName}`, m.params, m.plannedCalls, "    "),
      );
      classLines.push("  }");
    }
    classLines.push("}");
    return classLines.join("\n");
  }

  const paramSig = formatParamsSignature(spec.params);
  const retSig = spec.returnType?.trim() ? `: ${spec.returnType.trim()}` : "";
  const bodyLines = renderStubBodyLines(sym, spec.params, spec.plannedCalls, "  ");
  return [
    jsDoc,
    `export function ${sym}(${paramSig})${retSig} {`,
    ...bodyLines,
    `}`,
  ].join("\n");
}

interface ParsedFileDeclarationInfo {
  symbolName: string;
  nodeStart: number;
  nodeEnd: number;
  fullStartWithPlannedDoc: number;
  hasPlannedMarker: boolean;
  plannedCommentRanges: Array<{ pos: number; end: number; raw: string }>;
  isStub: boolean;
  guardRanges: Array<{ pos: number; end: number }>;
  lineNumber: number;
}

function isPlannedCallGuardStatement(stmt: ts.Statement, sf: ts.SourceFile): boolean {
  if (!ts.isIfStatement(stmt)) return false;
  const condText = stmt.expression.getText(sf).replace(/\s+/g, "");
  return condText === "false" || condText === "Boolean(false)";
}

function isVoidParamStatement(stmt: ts.Statement): boolean {
  if (!ts.isExpressionStatement(stmt)) return false;
  if (!ts.isVoidExpression(stmt.expression)) return false;
  return ts.isIdentifier(stmt.expression.expression);
}

function evaluateBodyIsStub(
  body: ts.Block | ts.ConciseBody | undefined,
  sf: ts.SourceFile,
): { isStub: boolean; guardRanges: Array<{ pos: number; end: number }> } {
  if (!body) return { isStub: true, guardRanges: [] };
  if (!ts.isBlock(body)) {
    return { isStub: false, guardRanges: [] };
  }
  const guardRanges: Array<{ pos: number; end: number }> = [];
  const meaningful: ts.Statement[] = [];
  for (const stmt of body.statements) {
    if (isPlannedCallGuardStatement(stmt, sf)) {
      guardRanges.push({ pos: stmt.getFullStart(), end: stmt.getEnd() });
      continue;
    }
    if (isVoidParamStatement(stmt)) {
      continue;
    }
    meaningful.push(stmt);
  }
  if (meaningful.length === 0) {
    return { isStub: true, guardRanges };
  }
  if (meaningful.length === 1 && ts.isThrowStatement(meaningful[0])) {
    return { isStub: true, guardRanges };
  }
  return { isStub: false, guardRanges };
}

function collectPlannedCommentRanges(
  sourceText: string,
  node: ts.Node,
): Array<{ pos: number; end: number; raw: string }> {
  const ranges = ts.getLeadingCommentRanges(sourceText, node.getFullStart()) ?? [];
  const matches: Array<{ pos: number; end: number; raw: string }> = [];
  for (const r of ranges) {
    const raw = sourceText.slice(r.pos, r.end);
    if (commentHasLeadingPlannedTag(raw)) {
      matches.push({ pos: r.pos, end: r.end, raw });
    }
  }
  return matches;
}

function collectAllPlannedCommentRangesInText(
  sourceText: string,
): Array<{ pos: number; end: number; raw: string }> {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    sourceText,
  );
  const found: Array<{ pos: number; end: number; raw: string }> = [];
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const pos = scanner.getTokenPos();
      const end = scanner.getTextPos();
      const raw = sourceText.slice(pos, end);
      if (commentHasLeadingPlannedTag(raw)) {
        found.push({ pos, end, raw });
      }
    }
    token = scanner.scan();
  }
  return found;
}

function inspectFileDeclarations(
  sourceText: string,
  filePath: string,
): {
  declarations: Map<string, ParsedFileDeclarationInfo>;
  detachedPlannedComments: Array<{ pos: number; end: number; raw: string }>;
  hasNonStubTopLevelCode: boolean;
  importsByModule: Map<string, Set<string>>;
  lastImportEnd: number;
} {
  const scriptKind = filePath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : filePath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const declarations = new Map<string, ParsedFileDeclarationInfo>();
  const importsByModule = new Map<string, Set<string>>();
  let lastImportEnd = 0;
  let hasNonStubTopLevelCode = false;

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const mod = stmt.moduleSpecifier.text;
      let syms = importsByModule.get(mod);
      if (!syms) {
        syms = new Set<string>();
        importsByModule.set(mod, syms);
      }
      const clause = stmt.importClause;
      if (clause?.name) syms.add(clause.name.text);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          syms.add(el.name.text);
        }
      }
      lastImportEnd = Math.max(lastImportEnd, stmt.getEnd());
      continue;
    }

    if (ts.isFunctionDeclaration(stmt)) {
      const sym = stmt.name ? stmt.name.text : "default";
      const plannedComments = collectPlannedCommentRanges(sourceText, stmt);
      const { isStub, guardRanges } = evaluateBodyIsStub(stmt.body, sf);
      if (!isStub && plannedComments.length === 0) {
        hasNonStubTopLevelCode = true;
      }
      const lineNumber =
        sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      declarations.set(sym, {
        symbolName: sym,
        nodeStart: stmt.getStart(sf),
        nodeEnd: stmt.getEnd(),
        fullStartWithPlannedDoc:
          plannedComments.length > 0 ? plannedComments[0].pos : stmt.getStart(sf),
        hasPlannedMarker: plannedComments.length > 0,
        plannedCommentRanges: plannedComments,
        isStub,
        guardRanges,
        lineNumber,
      });
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const sym = stmt.name.text;
      const classPlannedComments = collectPlannedCommentRanges(sourceText, stmt);
      const allPlannedComments = [...classPlannedComments];
      const allGuardRanges: Array<{ pos: number; end: number }> = [];
      const methods = stmt.members.filter(ts.isMethodDeclaration);
      let allMethodsImplemented = methods.length > 0;
      for (const m of methods) {
        const mComments = collectPlannedCommentRanges(sourceText, m);
        allPlannedComments.push(...mComments);
        const evalRes = evaluateBodyIsStub(m.body, sf);
        allGuardRanges.push(...evalRes.guardRanges);
        if (evalRes.isStub) {
          allMethodsImplemented = false;
        }
        if (m.name && ts.isIdentifier(m.name)) {
          const mSym = `${sym}.${m.name.text}`;
          const mLine = sf.getLineAndCharacterOfPosition(m.getStart(sf)).line + 1;
          declarations.set(mSym, {
            symbolName: mSym,
            nodeStart: m.getStart(sf),
            nodeEnd: m.getEnd(),
            fullStartWithPlannedDoc:
              mComments.length > 0 ? mComments[0].pos : m.getStart(sf),
            hasPlannedMarker: mComments.length > 0 || classPlannedComments.length > 0,
            plannedCommentRanges: mComments,
            isStub: evalRes.isStub,
            guardRanges: evalRes.guardRanges,
            lineNumber: mLine,
          });
        }
      }
      if (allMethodsImplemented && allPlannedComments.length === 0) {
        hasNonStubTopLevelCode = true;
      }
      const lineNumber =
        sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      declarations.set(sym, {
        symbolName: sym,
        nodeStart: stmt.getStart(sf),
        nodeEnd: stmt.getEnd(),
        fullStartWithPlannedDoc:
          classPlannedComments.length > 0
            ? classPlannedComments[0].pos
            : stmt.getStart(sf),
        hasPlannedMarker: allPlannedComments.length > 0,
        plannedCommentRanges: allPlannedComments,
        isStub: !allMethodsImplemented,
        guardRanges: allGuardRanges,
        lineNumber,
      });
    } else if (ts.isVariableStatement(stmt)) {
      const stmtPlannedComments = collectPlannedCommentRanges(sourceText, stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const sym = decl.name.text;
        let body: ts.Block | ts.ConciseBody | undefined;
        if (
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          body = decl.initializer.body;
        }
        const { isStub, guardRanges } = body
          ? evaluateBodyIsStub(body, sf)
          : { isStub: false, guardRanges: [] };
        if (!isStub && stmtPlannedComments.length === 0) {
          hasNonStubTopLevelCode = true;
        }
        const lineNumber =
          sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line + 1;
        declarations.set(sym, {
          symbolName: sym,
          nodeStart: stmt.getStart(sf),
          nodeEnd: stmt.getEnd(),
          fullStartWithPlannedDoc:
            stmtPlannedComments.length > 0
              ? stmtPlannedComments[0].pos
              : stmt.getStart(sf),
          hasPlannedMarker: stmtPlannedComments.length > 0,
          plannedCommentRanges: stmtPlannedComments,
          isStub,
          guardRanges,
          lineNumber,
        });
      }
    } else if (
      !ts.isExportDeclaration(stmt) &&
      !ts.isInterfaceDeclaration(stmt) &&
      !ts.isTypeAliasDeclaration(stmt) &&
      !ts.isEmptyStatement(stmt)
    ) {
      hasNonStubTopLevelCode = true;
    }
  }

  const attachedPositions = new Set<number>();
  for (const d of declarations.values()) {
    for (const c of d.plannedCommentRanges) {
      attachedPositions.add(c.pos);
    }
  }
  const detachedPlannedComments = collectAllPlannedCommentRangesInText(sourceText).filter(
    (c) => !attachedPositions.has(c.pos),
  );

  return {
    declarations,
    detachedPlannedComments,
    hasNonStubTopLevelCode,
    importsByModule,
    lastImportEnd,
  };
}

function resolveContractRepoRelPath(
  repoRoot: string,
  spec: PlanScaffoldContractSpec,
): { absPath: string; relPath: string; pkgRelPath?: string } {
  const rawFile = toPosixRel(spec.filePath);
  const rawPkg = spec.packagePath ? toPosixRel(spec.packagePath) : undefined;
  let combined = rawFile;
  if (rawPkg && rawPkg !== ".") {
    if (rawFile !== rawPkg && !rawFile.startsWith(`${rawPkg}/`)) {
      combined = posix.join(rawPkg, rawFile);
    }
  }
  const resolved = resolveSafeRepoPath(repoRoot, combined);
  return { ...resolved, pkgRelPath: rawPkg };
}

function maybeEnsurePackageBarrelReExport(
  repoRoot: string,
  pkgRelPath: string | undefined,
  contractRelPath: string,
  filesWritten: Set<string>,
): void {
  if (!pkgRelPath || pkgRelPath === ".") return;
  const { absPath: pkgDir, relPath: normPkg } = resolveSafeRepoPath(repoRoot, pkgRelPath);
  const manifestPath = resolve(pkgDir, "package.json");
  if (!existsSync(manifestPath)) return;
  let manifest: Record<string, any> = {};
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return;
  }
  if (manifest?.chomp?.planned !== true) return;

  const indexRel = posix.join(normPkg, "src/index.ts");
  if (contractRelPath === indexRel || contractRelPath === posix.join(normPkg, "src/index.tsx")) {
    return;
  }
  if (!contractRelPath.startsWith(`${normPkg}/src/`)) return;

  const subRelFromSrc = contractRelPath
    .slice(`${normPkg}/src/`.length)
    .replace(/\.(?:tsx|ts|jsx|js)$/, "");
  if (!subRelFromSrc || subRelFromSrc === "index") return;

  const indexAbs = resolve(repoRoot, indexRel);
  const exportLine = `export * from "./${subRelFromSrc}.js";`;
  const existing = existsSync(indexAbs) ? readFileSync(indexAbs, "utf8") : "";
  if (existing.includes(exportLine) || existing.includes(`"./${subRelFromSrc}"`)) {
    return;
  }
  mkdirSync(dirname(indexAbs), { recursive: true });
  const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  writeFileSync(indexAbs, `${existing}${sep}${exportLine}\n`, "utf8");
  filesWritten.add(indexRel);
}

function scaffoldContractFiles(
  repoRoot: string,
  contracts: PlanScaffoldContractSpec[],
  defaultSpecPath: string | undefined,
  filesWritten: Set<string>,
): {
  contractsWritten: string[];
  skippedExistingContracts: string[];
} {
  const byFile = new Map<
    string,
    {
      absPath: string;
      relPath: string;
      pkgRelPaths: Set<string>;
      specs: PlanScaffoldContractSpec[];
    }
  >();

  for (const spec of contracts) {
    if (!spec.symbolName?.trim() || !spec.filePath?.trim()) continue;
    const { absPath, relPath, pkgRelPath } = resolveContractRepoRelPath(repoRoot, spec);
    let group = byFile.get(relPath);
    if (!group) {
      group = { absPath, relPath, pkgRelPaths: new Set(), specs: [] };
      byFile.set(relPath, group);
    }
    if (pkgRelPath) group.pkgRelPaths.add(pkgRelPath);
    group.specs.push(spec);
  }

  const contractsWritten: string[] = [];
  const skippedExistingContracts: string[] = [];

  for (const group of byFile.values()) {
    let sourceText = existsSync(group.absPath)
      ? readFileSync(group.absPath, "utf8")
      : "";
    const inspected = inspectFileDeclarations(sourceText, group.relPath);
    const localSymbolsInFile = new Set<string>(inspected.declarations.keys());
    for (const s of group.specs) {
      localSymbolsInFile.add(s.symbolName.trim());
    }

    // Collect needed imports across all specs targeting this file
    const missingImports = new Map<string, Set<string>>();
    const recordNeededCallImports = (calls?: PlanPlannedCallSpec[]) => {
      for (const call of calls ?? []) {
        const mod = call.importFrom?.trim();
        const sym = call.symbolName?.trim();
        if (!mod || !sym) continue;
        if (
          (mod === "." || mod === "./index" || mod === "./index.js") &&
          localSymbolsInFile.has(sym)
        ) {
          continue;
        }
        const alreadyImported = inspected.importsByModule.get(mod)?.has(sym) ?? false;
        if (alreadyImported) continue;
        let set = missingImports.get(mod);
        if (!set) {
          set = new Set<string>();
          missingImports.set(mod, set);
        }
        set.add(sym);
      }
    };

    const blocksToAppend: string[] = [];
    const replacements: Array<{ start: number; end: number; text: string }> = [];

    for (const spec of group.specs) {
      const sym = spec.symbolName.trim();
      const existingDecl = inspected.declarations.get(sym);
      if (existingDecl && !existingDecl.hasPlannedMarker) {
        skippedExistingContracts.push(`${group.relPath}#${sym}`);
        continue;
      }

      recordNeededCallImports(spec.plannedCalls);
      for (const m of spec.methods ?? []) {
        recordNeededCallImports(m.plannedCalls);
      }

      const rendered = renderContractStubDeclaration(spec, defaultSpecPath);
      if (existingDecl && existingDecl.hasPlannedMarker) {
        replacements.push({
          start: existingDecl.fullStartWithPlannedDoc,
          end: existingDecl.nodeEnd,
          text: rendered,
        });
      } else {
        blocksToAppend.push(rendered);
      }
      contractsWritten.push(`${group.relPath}#${sym}`);
    }

    if (
      replacements.length === 0 &&
      blocksToAppend.length === 0 &&
      missingImports.size === 0
    ) {
      continue;
    }

    // Apply in-place planned-stub replacements from bottom to top so offsets stay valid
    replacements.sort((a, b) => b.start - a.start);
    for (const rep of replacements) {
      sourceText =
        sourceText.slice(0, rep.start) + rep.text + sourceText.slice(rep.end);
    }

    // Insert missing import lines at the top of the file (or after existing imports)
    if (missingImports.size > 0) {
      const importLines = [...missingImports.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(
          ([mod, syms]) =>
            `import { ${[...syms].sort().join(", ")} } from ${JSON.stringify(mod)};`,
        )
        .join("\n");
      if (sourceText.trim().length === 0) {
        sourceText = `${importLines}\n`;
      } else {
        const reInspected = inspectFileDeclarations(sourceText, group.relPath);
        if (reInspected.lastImportEnd > 0) {
          sourceText =
            sourceText.slice(0, reInspected.lastImportEnd) +
            `\n${importLines}` +
            sourceText.slice(reInspected.lastImportEnd);
        } else {
          sourceText = `${importLines}\n\n${sourceText}`;
        }
      }
    }

    if (blocksToAppend.length > 0) {
      const trimmed = sourceText.trimEnd();
      sourceText =
        trimmed.length > 0
          ? `${trimmed}\n\n${blocksToAppend.join("\n\n")}\n`
          : `${blocksToAppend.join("\n\n")}\n`;
    } else if (!sourceText.endsWith("\n")) {
      sourceText += "\n";
    }

    mkdirSync(dirname(group.absPath), { recursive: true });
    writeFileSync(group.absPath, sourceText, "utf8");
    filesWritten.add(group.relPath);

    for (const pkgRel of group.pkgRelPaths) {
      maybeEnsurePackageBarrelReExport(repoRoot, pkgRel, group.relPath, filesWritten);
    }
  }

  return { contractsWritten, skippedExistingContracts };
}

function stripPlannedCommentRaw(rawComment: string): string {
  if (rawComment.startsWith("//")) {
    return "";
  }
  const inner = rawComment
    .replace(/^\/\*\*?/, "")
    .replace(/\*\/$/, "");
  const keptLines = inner
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*\s?/, "").trim())
    .filter((line) => Boolean(line) && !PLANNED_TAG_LINE_RE.test(line));
  if (keptLines.length === 0) {
    return "";
  }
  if (keptLines.length === 1) {
    return `/** ${keptLines[0]} */`;
  }
  return `/**\n${keptLines.map((l) => ` * ${l}`).join("\n")}\n */`;
}

function removeEditSlicesFromSource(
  sourceText: string,
  edits: Array<{ pos: number; end: number; replacement: string }>,
): string {
  const sorted = [...edits].sort((a, b) => b.pos - a.pos);
  let next = sourceText;
  let lastPos = Infinity;
  for (const edit of sorted) {
    if (edit.end > lastPos) continue;
    let start = edit.pos;
    let end = edit.end;
    if (edit.replacement === "") {
      // Also trim the single trailing newline + leading horizontal indent when deleting a standalone comment/guard line
      while (start > 0 && (next[start - 1] === " " || next[start - 1] === "\t")) {
        start--;
      }
      if (end < next.length && next[end] === "\r") end++;
      if (end < next.length && next[end] === "\n") end++;
    }
    next = next.slice(0, start) + edit.replacement + next.slice(end);
    lastPos = start;
  }
  return next;
}

function normalizePkgShortLabel(rawName: string): string {
  return rawName
    .replace(/^Deployment Unit:\s*/i, "")
    .trim()
    .replace(/^@[^/]+\//, "")
    .replace(/^(packages|apps)\//, "")
    .trim();
}

function stripNodeLabelPrefix(rawName: string): string {
  return rawName
    .replace(
      /^(Exported Function|Exported Constant|Public Method|Express Route|Next\.js Route|Next\.js Page|Next\.js Layout|Next\.js Middleware|Module Export|Class|Interface|Type|Middleware|Handler|Component|React Component|UI Component|MCP Tool|Deployment Unit):\s*/i,
      "",
    )
    .trim();
}

function getPrimaryFileAndLine(node: StructuralNode): {
  filePath?: string;
  lineNumber?: number;
} {
  const evList = Array.isArray(node.evidence)
    ? node.evidence
    : node.evidence
      ? [node.evidence]
      : [];
  const first = evList.find((e) => typeof e?.filePath === "string" && e.filePath.trim());
  return {
    filePath: first?.filePath ? toPosixRel(first.filePath) : undefined,
    lineNumber: typeof first?.lineNumber === "number" ? first.lineNumber : undefined,
  };
}

function buildPlanStatusReport(
  repoRoot: string,
  graph: RepresentationGraph,
): {
  healthStatus: "PASS" | "WARN" | "PLANNED";
  plannedPackages: PlannedPackageStatusItem[];
  plannedContracts: PlannedContractStatusItem[];
  plannedWorkspaceLinks: PlannedWorkspaceLinkItem[];
} {
  const health = computeStructuralHealthMetrics(graph);
  const nodeById = new Map<string, StructuralNode>();
  for (const n of graph.nodes) nodeById.set(n.id, n);

  const resolveOwningDu = (node: StructuralNode): StructuralNode | undefined => {
    let cur: StructuralNode | undefined = node;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.entityType === "DEPLOYMENT_UNIT") return cur;
      cur = cur.parentBoundaryId ? nodeById.get(cur.parentBoundaryId) : undefined;
    }
    return undefined;
  };

  // Cache AST declaration inspections per file
  const inspectedCache = new Map<
    string,
    ReturnType<typeof inspectFileDeclarations> | null
  >();
  const getInspectedFile = (relPath: string | undefined) => {
    if (!relPath) return null;
    if (inspectedCache.has(relPath)) return inspectedCache.get(relPath)!;
    try {
      const { absPath } = resolveSafeRepoPath(repoRoot, relPath);
      if (!existsSync(absPath)) {
        inspectedCache.set(relPath, null);
        return null;
      }
      const parsed = inspectFileDeclarations(readFileSync(absPath, "utf8"), relPath);
      inspectedCache.set(relPath, parsed);
      return parsed;
    } catch {
      inspectedCache.set(relPath, null);
      return null;
    }
  };

  const outCallsByNodeId = new Map<string, string[]>();
  const crossPkgCallCounts = new Map<string, { total: number; nonPlanned: number }>();

  for (const edge of graph.edges) {
    if (!edge.targetId) continue;
    if (
      edge.entityType !== "CALL" &&
      edge.entityType !== "RENDERS" &&
      edge.entityType !== "INTERCEPTS"
    ) {
      continue;
    }
    const src = nodeById.get(edge.sourceId);
    const tgt = nodeById.get(edge.targetId);
    if (!src || !tgt) continue;

    let list = outCallsByNodeId.get(src.id);
    if (!list) {
      list = [];
      outCallsByNodeId.set(src.id, list);
    }
    const tgtLabel = stripNodeLabelPrefix(tgt.name);
    if (!list.includes(tgtLabel)) list.push(tgtLabel);

    const srcDu = resolveOwningDu(src);
    const tgtDu = resolveOwningDu(tgt);
    if (srcDu && tgtDu && srcDu.id !== tgtDu.id) {
      const pairKey = `${srcDu.id}-->${tgtDu.id}`;
      const cur = crossPkgCallCounts.get(pairKey) ?? { total: 0, nonPlanned: 0 };
      cur.total++;
      if (!src.metadata?.planned && !tgt.metadata?.planned) {
        cur.nonPlanned++;
      }
      crossPkgCallCounts.set(pairKey, cur);
    }
  }

  const plannedContractsByDuId = new Map<string, number>();
  const implementedContractsByDuId = new Map<string, number>();
  const plannedContracts: PlannedContractStatusItem[] = [];

  for (const n of graph.nodes) {
    if ((n.scope ?? "USER") !== "USER") continue;
    const owningDu = resolveOwningDu(n);
    if (n.type === "CONTRACT") {
      if (n.metadata?.planned === true) {
        if (owningDu) {
          plannedContractsByDuId.set(
            owningDu.id,
            (plannedContractsByDuId.get(owningDu.id) ?? 0) + 1,
          );
        }
      } else if (owningDu) {
        implementedContractsByDuId.set(
          owningDu.id,
          (implementedContractsByDuId.get(owningDu.id) ?? 0) + 1,
        );
      }
    }

    if (
      n.metadata?.planned === true &&
      (n.type === "CONTRACT" || n.entityType === "CLASS")
    ) {
      const { filePath, lineNumber } = getPrimaryFileAndLine(n);
      const symbolName = stripNodeLabelPrefix(n.name);
      const inspected = getInspectedFile(filePath);
      const parentNode = n.parentBoundaryId
        ? nodeById.get(n.parentBoundaryId)
        : undefined;
      const parentClassName =
        parentNode?.entityType === "CLASS"
          ? stripNodeLabelPrefix(parentNode.name)
          : "";
      const qualifiedSym =
        parentClassName && !symbolName.startsWith(`${parentClassName}.`)
          ? `${parentClassName}.${symbolName}`
          : symbolName;
      const declInfo =
        inspected?.declarations.get(qualifiedSym) ??
        inspected?.declarations.get(symbolName);
      const readyToGraduate = declInfo ? !declInfo.isStub : false;
      const pkgName = owningDu
        ? owningDu.name.replace(/^Deployment Unit:\s*/i, "").trim()
        : "root";

      const contractSpecPath =
        typeof n.metadata?.planSpecPath === "string"
          ? n.metadata.planSpecPath
          : typeof owningDu?.metadata?.planSpecPath === "string"
            ? owningDu.metadata.planSpecPath
            : undefined;

      plannedContracts.push({
        id: n.id,
        name: n.name,
        symbolName: qualifiedSym,
        entityType: n.entityType,
        packageName: pkgName,
        filePath: filePath ?? "",
        ...(lineNumber !== undefined ? { lineNumber } : {}),
        ...(typeof n.metadata?.planSummary === "string"
          ? { planSummary: n.metadata.planSummary }
          : {}),
        ...(contractSpecPath ? { planSpecPath: contractSpecPath } : {}),
        readyToGraduate,
        outgoingCalls: outCallsByNodeId.get(n.id) ?? [],
      });
    }
  }

  const duByManifestName = new Map<string, StructuralNode>();
  const duByShortName = new Map<string, StructuralNode>();
  const userDus: StructuralNode[] = [];
  for (const n of graph.nodes) {
    if (n.entityType === "DEPLOYMENT_UNIT" && (n.scope ?? "USER") === "USER") {
      userDus.push(n);
      const rawPkgName = n.name.replace(/^Deployment Unit:\s*/i, "").trim();
      duByManifestName.set(rawPkgName.toLowerCase(), n);
      duByShortName.set(normalizePkgShortLabel(rawPkgName).toLowerCase(), n);
    }
  }

  const plannedPackages: PlannedPackageStatusItem[] = [];
  const plannedWorkspaceLinks: PlannedWorkspaceLinkItem[] = [];

  for (const du of userDus) {
    const rawPkgName = du.name.replace(/^Deployment Unit:\s*/i, "").trim();
    const pkgLabel = normalizePkgShortLabel(rawPkgName);
    const { filePath } = getPrimaryFileAndLine(du);
    const pkgPath = filePath || ".";
    const plannedContractCount = plannedContractsByDuId.get(du.id) ?? 0;
    const implementedContractCount = implementedContractsByDuId.get(du.id) ?? 0;
    const isManifestPlanned = du.metadata?.planned === true;
    const isEmptyScaffold =
      plannedContractCount === 0 && implementedContractCount === 0;
    const wsDeps = Array.isArray(du.metadata?.workspaceDependencies)
      ? du.metadata.workspaceDependencies.filter(
          (d: unknown): d is string => typeof d === "string",
        )
      : [];

    for (const depSpec of wsDeps) {
      const targetDu =
        duByManifestName.get(depSpec.toLowerCase()) ??
        duByShortName.get(normalizePkgShortLabel(depSpec).toLowerCase());
      if (!targetDu || targetDu.id === du.id) continue;
      const targetPkgName = targetDu.name
        .replace(/^Deployment Unit:\s*/i, "")
        .trim();
      const counts = crossPkgCallCounts.get(`${du.id}-->${targetDu.id}`) ?? {
        total: 0,
        nonPlanned: 0,
      };
      const targetManifestPlanned = targetDu.metadata?.planned === true;
      const linkStatus: PlannedWorkspaceLinkItem["status"] =
        counts.nonPlanned > 0
          ? "IMPLEMENTED_CALLS"
          : counts.total > 0
            ? "PLANNED_STUB_CALLS"
            : "PLANNED_MANIFEST_ONLY";
      if (
        linkStatus === "PLANNED_STUB_CALLS" ||
        (linkStatus === "PLANNED_MANIFEST_ONLY" &&
          (isManifestPlanned || targetManifestPlanned))
      ) {
        plannedWorkspaceLinks.push({
          sourcePackage: rawPkgName,
          targetPackage: targetPkgName,
          resolvedCallCount: counts.total,
          status: linkStatus,
        });
      }
    }

    if (isManifestPlanned || plannedContractCount > 0) {
      plannedPackages.push({
        boundaryId: du.id,
        name: rawPkgName,
        packageLabel: pkgLabel,
        packagePath: pkgPath,
        planned: isManifestPlanned,
        isEmptyScaffold,
        ...(typeof du.metadata?.planSummary === "string"
          ? { planSummary: du.metadata.planSummary }
          : {}),
        ...(typeof du.metadata?.planSpecPath === "string"
          ? { planSpecPath: du.metadata.planSpecPath }
          : {}),
        plannedContractCount,
        implementedContractCount,
        workspaceDependencies: wsDeps,
        readyToGraduate:
          isManifestPlanned &&
          implementedContractCount > 0 &&
          plannedContractCount === 0,
      });
    }
  }

  return {
    healthStatus: health.status,
    plannedPackages,
    plannedContracts,
    plannedWorkspaceLinks,
  };
}

async function persistGraphWithoutGlobalContextMutation(
  repoRoot: string,
  dbPath: string,
  graph: RepresentationGraph,
  storageFactory: (dbPath: string) => ChompStorage = createSQLiteStorage,
  onGraphPersisted?: (dbPath: string) => void,
  preferredRepoMeta?: { repoId?: string; repoName?: string },
): Promise<RepresentationGraph> {
  mkdirSync(dirname(dbPath), { recursive: true });
  ensureLocalGitExcludeHasChomp(repoRoot);

  const fallbackName = preferredRepoMeta?.repoName ?? resolveRepoName(repoRoot);
  const fallbackId =
    preferredRepoMeta?.repoId ??
    fallbackName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const commitSha = readGitCommitSha(repoRoot);
  const branchName = resolveRepoGitBranch(repoRoot, graph.branchName);

  const storage = storageFactory(dbPath);
  let savedGraph = graph;
  try {
    const existingRepos = await storage.listRepositories();
    const repoId = preferredRepoMeta?.repoId ?? existingRepos[0]?.id ?? fallbackId;
    const repoName =
      preferredRepoMeta?.repoName ?? existingRepos[0]?.name ?? fallbackName;
    await storage.saveRepresentationGraph(
      {
        id: repoId,
        name: repoName,
        path: repoRoot,
        extractorVersion: graph.extractorVersion,
        commitSha,
        branchName,
      },
      graph,
    );
    savedGraph = (await storage.getRepresentationGraph(repoId)) ?? graph;
  } finally {
    await storage.close();
  }

  if (basename(dirname(dbPath)) === ".chomp") {
    try {
      const treeState = inspectWorkingTreeState(repoRoot);
      writeFileSync(
        resolve(dirname(dbPath), "base_snapshot.json"),
        JSON.stringify(
          {
            commitSha: commitSha ?? null,
            analyzedAt: savedGraph.analyzedAt,
            extractorVersion: savedGraph.extractorVersion,
            workingTreeDirty: treeState.workingTreeDirty,
            dirtyFiles: treeState.dirtyFiles,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
    } catch {
      // Non-fatal if base_snapshot.json cannot be written
    }
  }

  onGraphPersisted?.(dbPath);
  return savedGraph;
}

function inferSlugFromBranchOrInput(
  explicitSlug: string | undefined,
  explicitCreateBranch: string | undefined,
  currentBranch: string | undefined,
): string | undefined {
  if (explicitSlug && explicitSlug.trim()) {
    const s = normalizePlanSlug(explicitSlug);
    if (s) return s;
  }
  if (explicitCreateBranch && explicitCreateBranch.trim()) {
    const s = normalizePlanSlug(explicitCreateBranch);
    if (s) return s;
  }
  if (
    currentBranch &&
    /^(?:plan|plans|feat|feature|blueprint)\//i.test(currentBranch.trim())
  ) {
    const s = normalizePlanSlug(currentBranch);
    if (s) return s;
  }
  return undefined;
}

function maybeSeedPlannedGuidedFlow(opts: {
  repoRoot: string;
  graph: RepresentationGraph;
  report: ReturnType<typeof buildPlanStatusReport>;
  slug?: string;
  title?: string;
  specPath?: string;
  activeBranch?: string;
  scope?: StoriesScope;
}): PlanGuidedFlowSummary | undefined {
  const { repoRoot, graph, report, slug, title, specPath, activeBranch } = opts;
  if (report.plannedContracts.length === 0) return undefined;
  const scope: StoriesScope = opts.scope ?? "local";
  ensureLocalGitExcludeHasChomp(repoRoot);

  const safeSlug = slug
    ? slug
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
    : "";
  const flowId = safeSlug ? `plan-${safeSlug}` : "planned-architecture";
  const flowTitle =
    title?.trim() || (slug ? `Plan: ${slug}` : "Planned architecture");
  const pkgCount = report.plannedPackages.filter((p) => p.planned).length;
  const nodeCount = report.plannedContracts.length;
  const specNote = specPath ? ` Linked spec: ${specPath}.` : "";
  const flowSummary =
    pkgCount > 0
      ? `Walks through ${nodeCount} planned ${nodeCount === 1 ? "node" : "nodes"} across ${pkgCount} planned ${pkgCount === 1 ? "package" : "packages"}.${specNote}`
      : `Walks through ${nodeCount} planned ${nodeCount === 1 ? "node" : "nodes"}.${specNote}`;

  const branches = slug
    ? [`plan/${slug}`, `feat/${slug}`]
    : activeBranch
      ? [activeBranch]
      : undefined;

  const steps = report.plannedContracts.slice(0, 12).map((c, idx) => ({
    id: `step-${idx + 1}`,
    nodeId: c.id,
    selector: {
      packageName: c.packageName,
      symbolName: c.symbolName,
      filePath: c.filePath,
    },
    title: c.symbolName,
    narrative:
      c.planSummary || `Planned in ${c.packageName} (${c.filePath}).`,
    badge: "Planned",
  }));

  const baseUrl = resolveActiveUiBaseUrl(repoRoot);
  const res = manageGuidedStories({
    repoPath: repoRoot,
    action: "upsert",
    scope,
    graph,
    activeBranch,
    baseUrl,
    flow: {
      id: flowId,
      title: flowTitle,
      summary: flowSummary,
      ...(branches ? { branches } : {}),
      steps,
    },
  });

  return {
    id: flowId,
    title: flowTitle,
    scope,
    filePath: res.filePath,
    stepCount: steps.length,
    ...(res.flowUrl ? { flowUrl: res.flowUrl } : {}),
  };
}

/**
 * Architectural Planning & Live Build Graduation tool (`chomp_plan_architecture`).
 *
 * Scaffolds planned packages (`package.json#chomp.planned`), typed `@chomp-planned`
 * TypeScript contract stubs, and deterministic planned call edges directly on disk,
 * enforces the two-branch `plan/<slug>` -> `feat/<slug>` workflow with optional
 * `.kiro/specs/<slug>/requirements.md` `@spec` linking and Guided flow seeding,
 * inspects readiness-to-graduate via AST body analysis, and graduates stubs cleanly
 * once implemented — updating `.chomp/graph.db` in place without touching `~/.chomp/context.json`.
 */
export async function planArchitecture(
  input: PlanArchitectureInput,
): Promise<PlanArchitectureResult> {
  const repoRoot = resolve(input.repoPath);
  const dbPath = input.dbPath
    ? resolve(input.dbPath)
    : resolve(repoRoot, ".chomp", "graph.db");
  const excludeWorkspaces = loadExcludeWorkspaces(repoRoot);
  const storageFactory = input.storageFactory ?? createSQLiteStorage;

  if (input.action === "status") {
    const commitSha = readGitCommitSha(repoRoot);
    const graph = analyzeTarget(
      repoRoot,
      CORE_EXTRACTOR_VERSION,
      commitSha,
      excludeWorkspaces,
    );
    const activeBranch = resolveRepoGitBranch(repoRoot, graph.branchName);
    const inferredSlug = inferSlugFromBranchOrInput(
      input.slug,
      undefined,
      activeBranch,
    );
    const discoveredSpec = discoverSpecPathForRepo(
      repoRoot,
      input.specPath,
      inferredSlug,
    );
    const report = buildPlanStatusReport(repoRoot, graph);
    return {
      action: "status",
      repoPath: repoRoot,
      dbPath,
      ...(inferredSlug
        ? {
            slug: inferredSlug,
            planBranch: `plan/${inferredSlug}`,
            implementationBranch: `feat/${inferredSlug}`,
          }
        : {}),
      ...(discoveredSpec ? { specPath: discoveredSpec } : {}),
      ...(activeBranch ? { activeBranch } : {}),
      healthStatus: report.healthStatus,
      summary: {
        plannedPackageCount: report.plannedPackages.filter((p) => p.planned).length,
        emptyScaffoldPackageCount: report.plannedPackages.filter(
          (p) => p.isEmptyScaffold,
        ).length,
        plannedContractCount: report.plannedContracts.length,
        readyToGraduateContractCount: report.plannedContracts.filter(
          (c) => c.readyToGraduate,
        ).length,
        plannedWorkspaceLinkCount: report.plannedWorkspaceLinks.length,
      },
      plannedPackages: report.plannedPackages,
      plannedContracts: report.plannedContracts,
      plannedWorkspaceLinks: report.plannedWorkspaceLinks,
    };
  }

  if (input.action === "scaffold") {
    const preBranch = resolveRepoGitBranch(repoRoot);
    const effectiveSlug = inferSlugFromBranchOrInput(
      input.slug,
      input.createBranch,
      preBranch,
    );

    let createdOrSwitchedBranch: string | undefined;
    if (input.createBranch && input.createBranch.trim()) {
      createdOrSwitchedBranch = createOrSwitchGitBranch(
        repoRoot,
        formatPlanBranchName(input.createBranch),
      );
    } else if (
      input.slug &&
      input.slug.trim() &&
      input.createBranch === undefined &&
      existsSync(resolve(repoRoot, ".git"))
    ) {
      createdOrSwitchedBranch = createOrSwitchGitBranch(
        repoRoot,
        formatPlanBranchName(input.slug),
      );
    }

    const defaultSpecPath = discoverSpecPathForRepo(
      repoRoot,
      input.specPath,
      effectiveSlug,
    );

    const filesWritten = new Set<string>();
    const packagesWritten: string[] = [];

    const pkgSpecs = (input.packages ?? []).filter(
      (p): p is PlanScaffoldPackageSpec =>
        Boolean(p && typeof p === "object" && "path" in p && "name" in p),
    );
    for (const pkgSpec of pkgSpecs) {
      scaffoldPackageManifestAndConfig(
        repoRoot,
        pkgSpec,
        defaultSpecPath,
        filesWritten,
        packagesWritten,
      );
    }

    const contractSpecs = (input.contracts ?? []).filter(
      (c): c is PlanScaffoldContractSpec =>
        Boolean(c && typeof c === "object" && "filePath" in c && "symbolName" in c),
    );
    const { contractsWritten, skippedExistingContracts } = scaffoldContractFiles(
      repoRoot,
      contractSpecs,
      defaultSpecPath,
      filesWritten,
    );

    const commitSha = readGitCommitSha(repoRoot);
    const rawGraph = analyzeTarget(
      repoRoot,
      CORE_EXTRACTOR_VERSION,
      commitSha,
      excludeWorkspaces,
    );
    const savedGraph = await persistGraphWithoutGlobalContextMutation(
      repoRoot,
      dbPath,
      rawGraph,
      storageFactory,
      input.onGraphPersisted,
      { repoId: input.repoId, repoName: input.repoName },
    );
    const activeBranch = resolveRepoGitBranch(repoRoot, savedGraph.branchName);
    const report = buildPlanStatusReport(repoRoot, savedGraph);

    const guidedFlow =
      (input.createGuidedFlow ?? true)
        ? maybeSeedPlannedGuidedFlow({
            repoRoot,
            graph: savedGraph,
            report,
            slug: effectiveSlug,
            title: input.title,
            specPath: defaultSpecPath,
            activeBranch,
            scope: input.guidedFlowScope,
          })
        : undefined;

    return {
      action: "scaffold",
      repoPath: repoRoot,
      dbPath,
      ...(effectiveSlug
        ? {
            slug: effectiveSlug,
            planBranch: `plan/${effectiveSlug}`,
            implementationBranch: `feat/${effectiveSlug}`,
          }
        : {}),
      ...(defaultSpecPath ? { specPath: defaultSpecPath } : {}),
      ...(activeBranch ? { activeBranch } : {}),
      ...(createdOrSwitchedBranch ? { createdOrSwitchedBranch } : {}),
      healthStatus: report.healthStatus,
      summary: {
        plannedPackageCount: report.plannedPackages.filter((p) => p.planned).length,
        emptyScaffoldPackageCount: report.plannedPackages.filter(
          (p) => p.isEmptyScaffold,
        ).length,
        plannedContractCount: report.plannedContracts.length,
        readyToGraduateContractCount: report.plannedContracts.filter(
          (c) => c.readyToGraduate,
        ).length,
        plannedWorkspaceLinkCount: report.plannedWorkspaceLinks.length,
      },
      ...(guidedFlow ? { guidedFlow } : {}),
      scaffolded: {
        packagesWritten,
        filesWritten: [...filesWritten].sort(),
        contractsWritten,
        skippedExistingContracts,
      },
      plannedPackages: report.plannedPackages,
      plannedContracts: report.plannedContracts,
      plannedWorkspaceLinks: report.plannedWorkspaceLinks,
    };
  }

  if (input.action === "start") {
    const currentBranch = resolveRepoGitBranch(repoRoot);
    const effectiveSlug = inferSlugFromBranchOrInput(
      input.slug,
      input.implementationBranch,
      currentBranch && /^plan\//i.test(currentBranch) ? currentBranch : undefined,
    );
    if (!effectiveSlug) {
      throw new Error(
        `Action 'start' requires 'slug' (e.g. 'core-formula-engine') or an active 'plan/<slug>' git branch so Chomp can branch 'feat/<slug>' from the plan.`,
      );
    }

    const planBranch = `plan/${effectiveSlug}`;
    const implBranch = input.implementationBranch?.trim()
      ? formatImplBranchName(input.implementationBranch)
      : `feat/${effectiveSlug}`;

    if (!existsSync(resolve(repoRoot, ".git"))) {
      throw new Error(
        `Cannot start implementation branch '${implBranch}': '${repoRoot}' is not a git repository.`,
      );
    }

    const preTree = inspectWorkingTreeState(repoRoot);
    let warning: string | undefined;
    if (preTree.workingTreeDirty && currentBranch === planBranch) {
      warning = `Uncommitted plan files on '${planBranch}' were carried onto '${implBranch}'. Commit on '${planBranch}' first if you want the branch picker to compare the frozen plan baseline against '${implBranch}'.`;
    }

    const hasPlanBranch = gitLocalBranchExists(repoRoot, planBranch);
    if (!hasPlanBranch) {
      execFileSync("git", ["-C", repoRoot, "branch", planBranch], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: cleanGitEnv(),
      });
    }

    const fromRef =
      currentBranch === planBranch || gitLocalBranchExists(repoRoot, implBranch)
        ? undefined
        : planBranch;
    const createdOrSwitchedBranch = createOrSwitchGitBranch(
      repoRoot,
      implBranch,
      fromRef,
    );

    const discoveredSpec = discoverSpecPathForRepo(
      repoRoot,
      input.specPath,
      effectiveSlug,
    );
    const commitSha = readGitCommitSha(repoRoot);
    const rawGraph = analyzeTarget(
      repoRoot,
      CORE_EXTRACTOR_VERSION,
      commitSha,
      excludeWorkspaces,
    );
    const savedGraph = await persistGraphWithoutGlobalContextMutation(
      repoRoot,
      dbPath,
      rawGraph,
      storageFactory,
      input.onGraphPersisted,
      { repoId: input.repoId, repoName: input.repoName },
    );
    const activeBranch = resolveRepoGitBranch(repoRoot, savedGraph.branchName);
    const report = buildPlanStatusReport(repoRoot, savedGraph);

    return {
      action: "start",
      repoPath: repoRoot,
      dbPath,
      slug: effectiveSlug,
      planBranch,
      implementationBranch: implBranch,
      ...(discoveredSpec ? { specPath: discoveredSpec } : {}),
      ...(activeBranch ? { activeBranch } : {}),
      createdOrSwitchedBranch,
      ...(warning ? { warning } : {}),
      healthStatus: report.healthStatus,
      summary: {
        plannedPackageCount: report.plannedPackages.filter((p) => p.planned).length,
        emptyScaffoldPackageCount: report.plannedPackages.filter(
          (p) => p.isEmptyScaffold,
        ).length,
        plannedContractCount: report.plannedContracts.length,
        readyToGraduateContractCount: report.plannedContracts.filter(
          (c) => c.readyToGraduate,
        ).length,
        plannedWorkspaceLinkCount: report.plannedWorkspaceLinks.length,
      },
      plannedPackages: report.plannedPackages,
      plannedContracts: report.plannedContracts,
      plannedWorkspaceLinks: report.plannedWorkspaceLinks,
    };
  }

  // action === "graduate"
  // Inspect raw `@chomp-planned` / `package.json#chomp.planned` source annotations even when
  // invoked on an implementation branch (`feat/<slug>`), then persist the branch-scoped graph.
  const commitShaBefore = readGitCommitSha(repoRoot);
  const preGraph = analyzeTarget(
    repoRoot,
    CORE_EXTRACTOR_VERSION,
    commitShaBefore,
    excludeWorkspaces,
    { allowPlannedOnAnyBranch: true },
  );
  const preReport = buildPlanStatusReport(repoRoot, preGraph);

  const explicitContractTargets = input.contracts ?? [];
  const explicitPackageTargets = (input.packages ?? []).map((p) =>
    typeof p === "string" ? p.trim() : p.name?.trim() || p.path?.trim() || "",
  ).filter(Boolean);
  const shouldAutoGraduate =
    input.autoGraduateImplemented ??
    (explicitContractTargets.length === 0 && explicitPackageTargets.length === 0);

  const contractsToGraduate = new Map<string, PlannedContractStatusItem>();
  for (const pc of preReport.plannedContracts) {
    if (shouldAutoGraduate && pc.readyToGraduate) {
      contractsToGraduate.set(`${pc.filePath}::${pc.symbolName}`, pc);
    }
    for (const target of explicitContractTargets) {
      if (typeof target === "string") {
        const trimmed = target.trim();
        if (
          pc.id === trimmed ||
          pc.symbolName === trimmed ||
          pc.symbolName.endsWith(`.${trimmed}`) ||
          pc.name === trimmed
        ) {
          contractsToGraduate.set(`${pc.filePath}::${pc.symbolName}`, pc);
        }
      } else if (target && typeof target === "object" && "symbolName" in target) {
        const tSym = target.symbolName.trim();
        const tFile = target.filePath ? toPosixRel(target.filePath) : undefined;
        const symMatches =
          pc.symbolName === tSym || pc.symbolName.endsWith(`.${tSym}`);
        const fileMatches = !tFile || pc.filePath === tFile || pc.filePath.endsWith(`/${tFile}`);
        if (symMatches && fileMatches) {
          contractsToGraduate.set(`${pc.filePath}::${pc.symbolName}`, pc);
        }
      }
    }
  }

  const filesModified = new Set<string>();
  const contractsGraduated: Array<{ symbolName: string; filePath: string }> = [];
  const detachedCommentsCleaned: string[] = [];

  const targetsByFile = new Map<string, PlannedContractStatusItem[]>();
  for (const item of contractsToGraduate.values()) {
    if (!item.filePath) continue;
    let list = targetsByFile.get(item.filePath);
    if (!list) {
      list = [];
      targetsByFile.set(item.filePath, list);
    }
    list.push(item);
  }

  // Also scan analyzed source files for detached `@chomp-planned` comments (e.g. when a `Props`
  // interface or import block was inserted between the scaffolded JSDoc and the implemented function).
  const candidateDetachedFiles = new Set<string>();
  for (const n of preGraph.nodes) {
    const { filePath } = getPrimaryFileAndLine(n);
    if (filePath && /\.[cm]?[jt]sx?$/i.test(filePath)) {
      candidateDetachedFiles.add(toPosixRel(filePath));
    }
    const duFiles = (n.metadata as Record<string, unknown> | undefined)?.analyzedFiles;
    if (Array.isArray(duFiles)) {
      for (const f of duFiles) {
        if (typeof f === "string" && /\.[cm]?[jt]sx?$/i.test(f)) {
          candidateDetachedFiles.add(toPosixRel(f));
        }
      }
    }
  }
  for (const target of explicitContractTargets) {
    if (target && typeof target === "object" && "filePath" in target && target.filePath) {
      candidateDetachedFiles.add(toPosixRel(target.filePath));
    }
  }
  for (const relCandidate of candidateDetachedFiles) {
    if (!relCandidate || targetsByFile.has(relCandidate)) continue;
    let absCandidate: string;
    try {
      absCandidate = resolveSafeRepoPath(repoRoot, relCandidate).absPath;
    } catch {
      continue;
    }
    if (!existsSync(absCandidate)) continue;
    let src = "";
    try {
      src = readFileSync(absCandidate, "utf8");
    } catch {
      continue;
    }
    if (!/@chomp-planned|@chompPlanned|chompPlanned/i.test(src)) continue;
    const inspected = inspectFileDeclarations(src, relCandidate);
    if (inspected.detachedPlannedComments.length === 0) continue;

    const matchesExplicitContractOrFile = explicitContractTargets.some((target) => {
      if (typeof target === "string") {
        const t = target.trim();
        return inspected.declarations.has(t) || relCandidate.endsWith(`/${t}`) || relCandidate === t;
      }
      if (target && typeof target === "object" && "symbolName" in target) {
        const tSym = target.symbolName.trim();
        const tFile = target.filePath ? toPosixRel(target.filePath) : undefined;
        const fileOk = !tFile || relCandidate === tFile || relCandidate.endsWith(`/${tFile}`);
        return fileOk && (inspected.declarations.has(tSym) || Boolean(tFile));
      }
      return false;
    });
    const matchesExplicitPkg = explicitPackageTargets.some((pkgTarget) => {
      const cleanPkg = toPosixRel(pkgTarget).toLowerCase();
      return cleanPkg.length > 0 && relCandidate.toLowerCase().startsWith(`${cleanPkg}/`);
    });
    const hasRemainingStubInFile = [...inspected.declarations.values()].some((d) => d.isStub);
    if (
      (shouldAutoGraduate && !hasRemainingStubInFile) ||
      matchesExplicitContractOrFile ||
      matchesExplicitPkg
    ) {
      targetsByFile.set(relCandidate, []);
    }
  }

  for (const [relFile, items] of targetsByFile.entries()) {
    const { absPath } = resolveSafeRepoPath(repoRoot, relFile);
    if (!existsSync(absPath)) continue;
    const rawSource = readFileSync(absPath, "utf8");
    const inspected = inspectFileDeclarations(rawSource, relFile);
    const edits: Array<{ pos: number; end: number; replacement: string }> = [];

    for (const item of items) {
      const decl =
        inspected.declarations.get(item.symbolName) ??
        inspected.declarations.get(item.symbolName.split(".").pop() ?? "");
      if (!decl || !decl.hasPlannedMarker) continue;
      for (const cRange of decl.plannedCommentRanges) {
        edits.push({
          pos: cRange.pos,
          end: cRange.end,
          replacement: stripPlannedCommentRaw(cRange.raw),
        });
      }
      for (const gRange of decl.guardRanges) {
        edits.push({
          pos: gRange.pos,
          end: gRange.end,
          replacement: "",
        });
      }
      contractsGraduated.push({ symbolName: item.symbolName, filePath: relFile });
    }

    // Clean detached `@chomp-planned` comments in graduated files (preserving `@spec` links)
    if (inspected.detachedPlannedComments.length > 0) {
      const graduatedSymsInFile = new Set(items.map((it) => it.symbolName));
      const remainingStubInFile = [...inspected.declarations.values()].some(
        (d) => d.isStub && !graduatedSymsInFile.has(d.symbolName),
      );
      if (!remainingStubInFile || items.length > 0) {
        for (const dRange of inspected.detachedPlannedComments) {
          edits.push({
            pos: dRange.pos,
            end: dRange.end,
            replacement: stripPlannedCommentRaw(dRange.raw),
          });
        }
        // Also strip leftover `if (Boolean(false))` stub call guards on already-implemented functions in this file
        // and credit implemented symbols whose `@chomp-planned` JSDoc had been detached above imports/interfaces.
        for (const d of inspected.declarations.values()) {
          if (!d.isStub && !graduatedSymsInFile.has(d.symbolName)) {
            for (const gRange of d.guardRanges) {
              edits.push({ pos: gRange.pos, end: gRange.end, replacement: "" });
            }
            contractsGraduated.push({ symbolName: d.symbolName, filePath: relFile });
            graduatedSymsInFile.add(d.symbolName);
          }
        }
        detachedCommentsCleaned.push(relFile);
      }
    }

    if (edits.length > 0) {
      const updated = removeEditSlicesFromSource(rawSource, edits);
      if (updated !== rawSource) {
        writeFileSync(absPath, updated, "utf8");
        filesModified.add(relFile);
      }
    }
  }

  // Re-evaluate packages after graduating contracts so auto-graduation can promote
  // packages whose `@chomp-planned` stubs have all graduated to real contracts!
  const midGraph = analyzeTarget(
    repoRoot,
    CORE_EXTRACTOR_VERSION,
    commitShaBefore,
    excludeWorkspaces,
    { allowPlannedOnAnyBranch: true },
  );
  const midReport = buildPlanStatusReport(repoRoot, midGraph);
  const packagesGraduated: string[] = [];

  for (const pkgItem of midReport.plannedPackages) {
    if (!pkgItem.planned) continue;
    const matchesExplicit = explicitPackageTargets.some((t) => {
      const lower = t.toLowerCase();
      return (
        pkgItem.name.toLowerCase() === lower ||
        pkgItem.packageLabel.toLowerCase() === lower ||
        toPosixRel(pkgItem.packagePath).toLowerCase() === toPosixRel(t).toLowerCase()
      );
    });
    if (!matchesExplicit && !(shouldAutoGraduate && pkgItem.readyToGraduate)) {
      continue;
    }

    const { absPath: pkgDir, relPath: pkgRel } = resolveSafeRepoPath(
      repoRoot,
      pkgItem.packagePath,
    );
    const manifestPath = resolve(pkgDir, "package.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (manifest?.chomp && typeof manifest.chomp === "object") {
        delete manifest.chomp.planned;
        if (Object.keys(manifest.chomp).length === 0) {
          delete manifest.chomp;
        }
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
        filesModified.add(posix.join(pkgRel === "." ? "" : pkgRel, "package.json"));
        packagesGraduated.push(pkgItem.name);
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  const finalGraph = analyzeTarget(
    repoRoot,
    CORE_EXTRACTOR_VERSION,
    commitShaBefore,
    excludeWorkspaces,
  );
  const savedGraph = await persistGraphWithoutGlobalContextMutation(
    repoRoot,
    dbPath,
    finalGraph,
    storageFactory,
    input.onGraphPersisted,
    { repoId: input.repoId, repoName: input.repoName },
  );
  const activeBranch = resolveRepoGitBranch(repoRoot, savedGraph.branchName);
  const inferredSlug = inferSlugFromBranchOrInput(
    input.slug,
    undefined,
    activeBranch,
  );
  const discoveredSpec = discoverSpecPathForRepo(
    repoRoot,
    input.specPath,
    inferredSlug,
  );
  const postReport = buildPlanStatusReport(repoRoot, savedGraph);

  return {
    action: "graduate",
    repoPath: repoRoot,
    dbPath,
    ...(inferredSlug
      ? {
          slug: inferredSlug,
          planBranch: `plan/${inferredSlug}`,
          implementationBranch: `feat/${inferredSlug}`,
        }
      : {}),
    ...(discoveredSpec ? { specPath: discoveredSpec } : {}),
    ...(activeBranch ? { activeBranch } : {}),
    healthStatus: postReport.healthStatus,
    summary: {
      plannedPackageCount: postReport.plannedPackages.filter((p) => p.planned).length,
      emptyScaffoldPackageCount: postReport.plannedPackages.filter(
        (p) => p.isEmptyScaffold,
      ).length,
      plannedContractCount: postReport.plannedContracts.length,
      readyToGraduateContractCount: postReport.plannedContracts.filter(
        (c) => c.readyToGraduate,
      ).length,
      plannedWorkspaceLinkCount: postReport.plannedWorkspaceLinks.length,
    },
    graduated: {
      contractsGraduated,
      packagesGraduated,
      ...(detachedCommentsCleaned.length > 0
        ? { detachedCommentsCleaned: [...new Set(detachedCommentsCleaned)].sort() }
        : {}),
      filesModified: [...filesModified].sort(),
    },
    plannedPackages: postReport.plannedPackages,
    plannedContracts: postReport.plannedContracts,
    plannedWorkspaceLinks: postReport.plannedWorkspaceLinks,
  };
}
