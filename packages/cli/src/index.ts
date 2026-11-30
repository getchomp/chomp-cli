#!/usr/bin/env node
// packages/cli/src/index.ts
// Chomp CLI entry point.

// Load .env from the package root, anchored to this file's location so it
// works whether invoked via `pnpm --filter @getchomp/cli dev` from the repo root
// or directly from inside packages/cli/.
import { config as dotenvConfig } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const __dirname = dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: resolve(__dirname, '../.env') }); // packages/cli/.env

import { Command } from "commander";
import { registerAnalyzeCommand } from "./commands/analyze.js";
import { registerHealthCommand } from "./commands/health.js";
import { registerMcpCommand } from "./commands/mcp.js";
import { registerUiCommand } from "./commands/ui.js";
import { registerExportCommand } from "./commands/export.js";
import { registerInitCommand } from "./commands/init.js";
import { registerConnectCommand } from "./commands/connect.js";
import { registerUninstallCommand } from "./commands/uninstall.js";
import { registerPluginCommand } from "./commands/plugin.js";

import {
  CORE_EXTRACTOR_VERSION,
  type LayoutData,
  type WorkingNode,
  type SystemHealthSummary,
  type PackageHealthStats,
} from "@getchomp/core";

export type {
  LayoutData,
  WorkingNode,
  SystemHealthSummary,
  PackageHealthStats,
};

const program = new Command();

program
  .name("chomp")
  .description("Chomp CLI — The live map of your codebase")
  .version(CORE_EXTRACTOR_VERSION);

registerAnalyzeCommand(program);
registerHealthCommand(program);
registerMcpCommand(program);
registerUiCommand(program);
registerExportCommand(program);
registerInitCommand(program);
registerConnectCommand(program);
registerUninstallCommand(program);
registerPluginCommand(program);

program.parse(process.argv);
