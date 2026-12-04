import { Command } from "commander";
import { runMcpServer } from "@getchomp/mcp";
import { resolve } from "node:path";

export function registerMcpCommand(program: Command): void {
  program
    .command("mcp [path]")
    .option(
      "--follow-global-context",
      "Follow mutable ~/.chomp/context.json when no explicit path argument is provided",
    )
    .description("Start the Chomp MCP Server for Agentic Querying")
    .action(
      async (
        inputPath: string | undefined,
        options: { followGlobalContext?: boolean },
      ) => {
        const baseDir = process.env.INIT_CWD ?? process.cwd();
        const hasExplicitPath = Boolean(inputPath && inputPath.trim());
        const targetPath = hasExplicitPath
          ? resolve(baseDir, inputPath!)
          : undefined;
        await runMcpServer(targetPath, {
          pinned: hasExplicitPath ? true : options?.followGlobalContext ? false : undefined,
        });
      },
    );
}
