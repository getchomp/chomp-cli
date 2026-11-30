import { existsSync, statSync, watch, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import { Command } from "commander";
import express from "express";
import {
  attachTtyBuildProgressSpinner,
  createBuildStatusTracker,
  LAYOUT_BUILD_STAGES,
  type BuildStatusTracker,
  type LayoutBuildStageDef,
  type LayoutBuildStageId,
  type LayoutBuildStatusSnapshot,
} from "../server/buildStatusTracker.js";
import {
  buildLayout,
  cancelActivePortHydration,
  createUiServerState,
  getActiveUiTarget,
  invalidateAllServerCaches,
  scheduleBackgroundPortHydration,
} from "../server/graphLayoutState.js";
import {
  isAllowedLocalhostOrigin,
  isLoopbackHostHeader,
  registerLoopbackSecurityMiddleware,
} from "../server/loopbackSecurity.js";
import { createHostedUiProxyMiddleware } from "../server/hostedUiProxy.js";
import {
  buildAuthStatusPayload,
  registerAuthAndSourceRoutes,
} from "../server/routes/authSourceRoutes.js";
import { registerLayoutRoutes } from "../server/routes/layoutRoutes.js";
import { registerPluginRoutes } from "../server/routes/pluginRoutes.js";
import { registerStoriesRoutes } from "../server/routes/storiesRoutes.js";
import { registerViewAndRulesRoutes } from "../server/routes/viewRulesRoutes.js";
import { attachUiInteractiveHotkeys } from "../server/uiHotkeys.js";
import { ansi, openBrowserUrl } from "../utils/branding.js";
import {
  getGitInfoFromFs,
  isLinkedGitWorktree,
  resolveRepoName,
} from "../utils/git.js";
import {
  resolveDefaultCliTarget,
  setActiveChompTarget,
  type ResolvedCliTargetMode,
} from "../utils/masterContext.js";
import {
  DEFAULT_CLOUD_API_URL,
  DEFAULT_HOSTED_UI_URL,
  hasLocalMasterLayoutEngine,
  resolveLocalMasterWebDir,
} from "../visualizer/localEngineBridge.js";
import { runAnalyze } from "./analyze.js";

export {
  LAYOUT_BUILD_STAGES,
  buildLayout,
  createBuildStatusTracker,
  getActiveUiTarget,
  isAllowedLocalhostOrigin,
  isLoopbackHostHeader,
  type BuildStatusTracker,
  type LayoutBuildStageDef,
  type LayoutBuildStageId,
  type LayoutBuildStatusSnapshot,
};

export interface StartUiServerOptions {
  port?: string | number;
  host?: string;
  db?: string;
  open?: boolean;
  watch?: boolean;
  debug?: boolean;
  cloudUrl?: string;
  hostedUi?: string | boolean;
  remote?: boolean;
  targetMode?: ResolvedCliTargetMode;
}

export async function resolveAvailableUiPort(
  preferredPort: number,
  host: string,
  maxFallbackAttempts = 15,
): Promise<number> {
  for (let offset = 0; offset <= maxFallbackAttempts; offset++) {
    const candidate = preferredPort + offset;
    if (candidate > 65535) break;
    const isFree = await new Promise<boolean>((resolvePort) => {
      const probe = createNetServer();
      probe.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE" || err.code === "EACCES") {
          resolvePort(false);
        } else {
          resolvePort(false);
        }
      });
      probe.once("listening", () => {
        probe.close(() => resolvePort(true));
      });
      probe.listen(candidate, host);
    });
    if (isFree) {
      return candidate;
    }
  }
  return preferredPort;
}

export async function startUiServer(
  targetPath: string,
  options: StartUiServerOptions = {},
): Promise<void> {
  const requestedPort =
    typeof options.port === "number"
      ? options.port
      : parseInt(options.port ?? "5555", 10);
  const baseDir = process.env.INIT_CWD ?? process.cwd();
  const resolvedTarget = resolve(baseDir, targetPath);
  const repoName = resolveRepoName(resolvedTarget);
  const resolvedIsWorktree = isLinkedGitWorktree(resolvedTarget);
  const pinToResolvedTarget = Boolean(
    options.db ||
      resolvedIsWorktree ||
      options.targetMode === "explicit" ||
      options.targetMode === "worktree" ||
      options.targetMode === "local",
  );

  const defaultDbDir = resolve(resolvedTarget, ".chomp");
  const dbPath = options.db
    ? resolve(baseDir, options.db)
    : resolve(defaultDbDir, "graph.db");

  // Self-healing: if .chomp/graph.db does not exist yet, run initial extraction automatically ([PAT-CLI-13])
  if (!existsSync(dbPath)) {
    console.log(
      `\n  ${ansi.yellowBold("◆")} No graph found at ${ansi.cyan(dbPath)} — running initial extraction...`,
    );
    await runAnalyze(resolvedTarget, { db: options.db });
  } else if (!options.db && !resolvedIsWorktree) {
    setActiveChompTarget(resolvedTarget);
  }

  const app = express();
  const defaultHost = existsSync("/.dockerenv") ? "0.0.0.0" : "127.0.0.1";
  const host = options.host ?? process.env.CHOMP_UI_HOST ?? defaultHost;
  const port = await resolveAvailableUiPort(requestedPort, host);
  if (port !== requestedPort) {
    console.log(
      `\n  ${ansi.yellowBold("◆")} Port ${ansi.bold(String(requestedPort))} is already in use — binding to ${ansi.yellowBold(String(port))} instead`,
    );
  }

  registerLoopbackSecurityMiddleware(app);

  // Serve the local Next.js static export when running inside the master monorepo
  const localWebDir = options.remote ? null : resolveLocalMasterWebDir();
  if (localWebDir) {
    const resolvedWebRoot = resolve(localWebDir);
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      const cleanRel = req.path.replace(/^\/+|\/+$/g, "");
      if (!cleanRel || cleanRel === "api" || cleanRel.startsWith("api/")) return next();
      if (/\/[^/]+\.[^/]+$/.test(`/${cleanRel}`) || cleanRel.includes("..")) return next();
      const htmlCandidate = resolve(resolvedWebRoot, `${cleanRel}.html`);
      if (
        htmlCandidate.startsWith(`${resolvedWebRoot}${sep}`) &&
        existsSync(htmlCandidate) &&
        statSync(htmlCandidate).isFile()
      ) {
        return res.sendFile(htmlCandidate);
      }
      return next();
    });
    app.use(express.static(localWebDir, { redirect: false }));
  }

  const resolvedCloudApiUrl = (
    options.cloudUrl ??
    process.env.CHOMP_LAYOUT_API_URL ??
    DEFAULT_CLOUD_API_URL
  )
    .trim()
    .replace(/\/+$/, "");
  const isMasterLocalMode = Boolean(
    !options.remote &&
      !options.cloudUrl &&
      !process.env.CHOMP_LAYOUT_API_URL &&
      hasLocalMasterLayoutEngine(),
  );
  const localDaemonUrl = `http://localhost:${port}`;
  const rawHostedUi =
    options.hostedUi === true
      ? DEFAULT_HOSTED_UI_URL
      : typeof options.hostedUi === "string" && options.hostedUi.trim()
        ? options.hostedUi.trim()
        : process.env.CHOMP_HOSTED_UI_URL?.trim() ||
          (!localWebDir ? DEFAULT_HOSTED_UI_URL : "");
  const url = rawHostedUi
    ? `${rawHostedUi.replace(/\/+$/, "")}?port=${port}`
    : localDaemonUrl;

  const statusTracker = createBuildStatusTracker(repoName);
  attachTtyBuildProgressSpinner(statusTracker);

  const state = createUiServerState({
    port,
    resolvedTarget,
    repoName,
    dbPath,
    explicitDbOption: options.db,
    pinToResolvedTarget,
    resolvedIsWorktree,
    debug: Boolean(options.debug),
    cloudUrl: options.cloudUrl,
    remote: Boolean(options.remote),
    resolvedCloudApiUrl,
    isMasterLocalMode,
    localWebDir,
    localDaemonUrl,
    url,
    statusTracker,
  });

  // Register domain route controllers
  registerAuthAndSourceRoutes(app, state);
  registerLayoutRoutes(app, state);
  registerViewAndRulesRoutes(app, state);
  registerStoriesRoutes(app, state);
  registerPluginRoutes(app, state);

  // SPA fallback (local static export in master monorepo, or same-origin reverse proxy in NPM mode for Safari)
  const hostedProxyMiddleware = !localWebDir
    ? createHostedUiProxyMiddleware(rawHostedUi || DEFAULT_HOSTED_UI_URL)
    : null;
  app.use((req, res, next) => {
    if (req.path === "/api" || req.path.startsWith("/api/")) {
      return res.status(404).json({ error: "Not Found" });
    }
    if (localWebDir) {
      return res.sendFile(join(localWebDir, "index.html"));
    }
    if (hostedProxyMiddleware) {
      return hostedProxyMiddleware(req, res, next);
    }
    return res.redirect(302, url);
  });

  const printServerBannerAndShortcuts = () => {
    const { target: activeTarget, dbPath: activeDbPath } =
      getActiveUiTarget(state);
    const activeBranch = getGitInfoFromFs(activeTarget).branchName;
    const modeBadge = state.pinToResolvedTarget
      ? state.resolvedIsWorktree
        ? "Worktree · pinned"
        : "Local · pinned"
      : "Tethered · ~/.chomp/context.json";
    console.log(
      `\n  ${ansi.green("●")} ${ansi.bold("Chomp Map")} running at ${ansi.yellowBold(url)}`,
    );
    if (rawHostedUi) {
      console.log(`  ${ansi.dim("Local Daemon:")} ${localDaemonUrl}`);
    }
    const authSnap = buildAuthStatusPayload(state);
    const initialAccessLine = isMasterLocalMode
      ? "Master Local (Unlimited)"
      : authSnap.authenticated
        ? `Authenticated${authSnap.githubHandle ? ` (@${authSnap.githubHandle})` : ""} — Full repository unlocked`
        : "Preview Mode (System Map + 100 stations — sign in with GitHub in browser to unlock full repo)";
    console.log(`  ${ansi.dim("Access:")} ${initialAccessLine}`);
    console.log(
      `  ${ansi.dim("Workspace:")} ${activeTarget}${activeBranch ? ` ${ansi.cyan(`(${activeBranch})`)}` : ""}  ${ansi.dim(`[${modeBadge}]`)}  ${ansi.dim("·")}  ${ansi.dim("DB:")} ${activeDbPath}`,
    );
    if (options.watch) {
      console.log(
        `  ${ansi.cyan("👀")} Watching source files for structural changes...`,
      );
    }
    if (process.stdin.isTTY) {
      console.log(
        `\n  ${ansi.dim("Shortcuts:")}  ${ansi.bold("[o]")} open browser   ${ansi.bold("[a]")} re-analyze graph   ${ansi.bold("[h]")} health check`,
      );
      console.log(
        `              ${ansi.bold("[c]")} clear console  ${ansi.bold("[q]")} quit\n`,
      );
    } else {
      console.log("");
    }
  };

  const server = app.listen(port, host, () => {
    try {
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      const serverMetaPath = join(dirname(activeDbPath), "ui_server.json");
      writeFileSync(
        serverMetaPath,
        JSON.stringify(
          {
            url,
            port: Number(port),
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        "utf-8",
      );
    } catch {
      // Non-fatal if .chomp directory is read-only
    }
    printServerBannerAndShortcuts();
    if (options.open) {
      openBrowserUrl(url);
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // Optional --watch mode: re-analyze automatically on source file changes (debounced)
  let watchDebounce: ReturnType<typeof setTimeout> | null = null;
  if (options.watch) {
    try {
      watch(resolvedTarget, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        const normalized = filename.replace(/\\/g, "/");
        if (
          normalized.startsWith(".git/") ||
          normalized.startsWith(".chomp/") ||
          normalized.includes("node_modules/") ||
          normalized.includes("/dist/") ||
          normalized.includes("/.next/") ||
          normalized.includes("/out/")
        ) {
          return;
        }
        if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(normalized)) {
          return;
        }
        if (watchDebounce) clearTimeout(watchDebounce);
        watchDebounce = setTimeout(async () => {
          const { target: activeTarget } = getActiveUiTarget(state);
          console.log(
            `  ${ansi.cyan("↻")} File changed (${normalized}) — re-chomping graph...`,
          );
          cancelActivePortHydration(state);
          await runAnalyze(activeTarget, {
            db: options.db,
            quiet: true,
          });
          invalidateAllServerCaches(state);
          setImmediate(() => {
            void scheduleBackgroundPortHydration(state, false);
          });
          console.log(
            `  ${ansi.green("✓")} Graph updated for ${ansi.yellowBold(url)}`,
          );
        }, 450);
      });
    } catch {
      // Recursive fs.watch may not be supported on all platforms
    }
  }

  // Interactive Hotkey Loop & OS Signal Lifecycle (runs heavy commands in child processes)
  attachUiInteractiveHotkeys({
    url,
    dbOption: options.db,
    getActiveTarget: () => getActiveUiTarget(state),
    onPrintBanner: printServerBannerAndShortcuts,
    onOpenBrowser: openBrowserUrl,
    onAfterAnalyze: () => {
      cancelActivePortHydration(state);
      invalidateAllServerCaches(state);
      setImmediate(() => {
        void scheduleBackgroundPortHydration(state, false);
      });
    },
    onShutdown: () => {
      cancelActivePortHydration(state);
      console.log(`\n  ${ansi.dim("Shutting down Chomp Map...")}`);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 300).unref();
    },
  });
}

export function registerUiCommand(program: Command): void {
  program
    .command("ui [path]")
    .description(
      "Start the local Chomp server and open Chomp Map (defaults to active connected repo or current directory)",
    )
    .option("-p, --port <number>", "Port to run the local server on", "5555")
    .option(
      "--host <host>",
      "Host interface to bind to (defaults to 127.0.0.1, or 0.0.0.0 inside Docker)",
    )
    .option(
      "--db <path>",
      "Path to SQLite database file (default: <path>/.chomp/graph.db)",
    )
    .option("-o, --open", "Automatically open Chomp Map in your browser", false)
    .option(
      "-w, --watch",
      "Watch source files and automatically re-analyze on changes",
      false,
    )
    .option(
      "--debug",
      "Write matrix_debug.csv and layout_debug.csv debug artifacts",
      false,
    )
    .option(
      "--cloud-url <url>",
      "Stateless Cloudflare Layout Worker URL (or set CHOMP_LAYOUT_API_URL, e.g. https://api.getchomp.dev)",
    )
    .option(
      "--hosted-ui [url]",
      "Open the hosted Chomp Map app (defaults to https://app.getchomp.dev?port=<port>)",
    )
    .option(
      "--remote",
      "Simulate published NPM cloud mode against https://api.getchomp.dev & https://app.getchomp.dev",
      false,
    )
    .action(
      async (
        inputPath: string | undefined,
        options: {
          port: string;
          host?: string;
          db?: string;
          open?: boolean;
          watch?: boolean;
          debug?: boolean;
          cloudUrl?: string;
          hostedUi?: string | boolean;
          remote?: boolean;
        },
      ) => {
        const baseDir = process.env.INIT_CWD ?? process.cwd();
        const { targetPath, mode } = resolveDefaultCliTarget(inputPath, baseDir, true);
        await startUiServer(targetPath, { ...options, targetMode: mode });
      },
    );
}
