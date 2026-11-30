/**
 * @fileoverview Non-blocking interactive hotkey & signal controller for `chomp ui`.
 *
 * Spawns heavy CLI hotkey operations (`[a]` analyze, `[h]` health) in
 * isolated child processes (`stdio: ["ignore", "inherit", "inherit"]`) so the UI
 * Express server, SSE `/api/status`, and raw-mode keyboard handling (`[q]` / `Ctrl+C`)
 * remain immediately responsive at all times.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { filterExecArgvForChild } from "../ports/portHydrator.js";
import { ansi } from "../utils/branding.js";

export interface UiHotkeyControllerOptions {
  url: string;
  dbOption?: string;
  getActiveTarget: () => { target: string; repoName: string; dbPath: string };
  onPrintBanner: () => void;
  onOpenBrowser: (url: string) => void;
  onAfterAnalyze: () => void;
  onShutdown: () => void;
}

export interface UiHotkeyController {
  shutdown: () => void;
  killActiveTask: () => void;
}

function resolveCliEntryPath(): string | null {
  const currentFile = fileURLToPath(import.meta.url);
  const srcRoot = resolve(dirname(currentFile), "..");
  const ext = currentFile.endsWith(".ts") ? ".ts" : ".js";
  const primary = resolve(srcRoot, `index${ext}`);
  if (existsSync(primary)) return primary;
  const fallback = resolve(srcRoot, `index${ext === ".ts" ? ".js" : ".ts"}`);
  return existsSync(fallback) ? fallback : null;
}

export function attachUiInteractiveHotkeys(
  options: UiHotkeyControllerOptions,
): UiHotkeyController {
  let activeChild: ChildProcess | null = null;
  let activeTaskLabel: string | null = null;
  let shuttingDown = false;
  let rawModeActive = false;

  const killActiveTask = () => {
    if (!activeChild) return;
    const child = activeChild;
    activeChild = null;
    activeTaskLabel = null;
    if (!child.killed && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child
      }
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
      }, 1500).unref();
    }
  };

  const restoreTerminal = () => {
    if (!rawModeActive) return;
    rawModeActive = false;
    try {
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
        process.stdin.setRawMode(false);
      }
    } catch {
      // ignore
    }
    try {
      process.stdin.pause();
    } catch {
      // ignore
    }
  };

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    killActiveTask();
    restoreTerminal();
    options.onShutdown();
  };

  const runCliSubcommand = (
    label: string,
    args: string[],
    onSuccess?: () => void,
  ) => {
    if (activeChild) {
      console.log(
        `  ${ansi.yellow("⏳")} Still running ${activeTaskLabel ?? "task"} — press ${ansi.bold("[q]")} or ${ansi.bold("Ctrl+C")} to cancel.`,
      );
      return;
    }

    const cliEntry = resolveCliEntryPath();
    if (!cliEntry) {
      console.error(`  ${ansi.red("✖")} Unable to locate Chomp CLI entry point.`);
      return;
    }

    const child = spawn(
      process.execPath,
      [...filterExecArgvForChild(), cliEntry, ...args],
      {
        stdio: ["ignore", "inherit", "inherit"],
        env: process.env,
      },
    );
    activeChild = child;
    activeTaskLabel = label;

    child.on("error", (err) => {
      if (activeChild === child) {
        activeChild = null;
        activeTaskLabel = null;
      }
      if (!shuttingDown) {
        console.error(
          `  ${ansi.red("✖")} Failed to run ${label}: ${err?.message ?? String(err)}`,
        );
      }
    });

    child.on("exit", (code) => {
      if (activeChild === child) {
        activeChild = null;
        activeTaskLabel = null;
      }
      if (!shuttingDown && code === 0 && onSuccess) {
        onSuccess();
      }
    });
  };

  const onSignal = () => shutdown();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  if (
    process.stdin.isTTY &&
    typeof process.stdin.setRawMode === "function"
  ) {
    process.stdin.setRawMode(true);
    rawModeActive = true;
    process.stdin.resume();
    process.stdin.setEncoding("utf8");

    process.stdin.on("data", (key: string) => {
      if (key === "\u0003" || key === "q" || key === "Q") {
        shutdown();
        return;
      }

      const lower = key.toLowerCase();
      const { target: activeTarget } = options.getActiveTarget();

      if (lower === "o") {
        console.log(`  ${ansi.yellowBold("↗")} Opening ${options.url} in browser...`);
        options.onOpenBrowser(options.url);
      } else if (lower === "a") {
        const args = [
          "analyze",
          activeTarget,
          ...(options.dbOption ? ["--db", options.dbOption] : []),
        ];
        runCliSubcommand("re-analyze", args, () => {
          options.onAfterAnalyze();
        });
      } else if (lower === "h") {
        runCliSubcommand("health check", ["health", activeTarget]);
      } else if (lower === "c") {
        console.clear();
        options.onPrintBanner();
      } else if (lower === "?") {
        options.onPrintBanner();
      }
    });
  }

  return { shutdown, killActiveTask };
}
