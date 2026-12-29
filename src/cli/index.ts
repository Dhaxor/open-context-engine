#!/usr/bin/env node
import "./require-node"; // first: explains an unsupported Node before a dependency crashes on it
import { Command, CommanderError } from "commander";
import { packageVersion } from "../version";
import { allowV8Flags } from "../core/ast-graph-shared";
import { createCliIo, CliFatalError, CliIo, stopOnClosedPipe } from "./io";
import { checkWorkspaces } from "./workspace";
import { failInitialize } from "../mcp/startup-error";
import { registerDoctor } from "./commands/doctor";
import { registerIndexingCommands } from "./commands/indexing";
import { registerSearchCommands } from "./commands/search";
import { registerSandbox } from "./commands/sandbox";
import { registerEnvironment } from "./commands/environment";
import { registerWorker } from "./commands/worker";
import { registerAgentCommands } from "./commands/agent";
import { registerMcpCommand } from "./commands/mcp";
import { registerTeamCommands } from "./commands/team";
import { registerMiscCommands } from "./commands/license";
import { registerEvalAgentCommand } from "./commands/eval-agent";
import { registerReviewCommand } from "./commands/review";
import { registerMemoryCommand } from "./commands/memory";

/** The full `oce` command tree around one io, so tests can run commands
 *  in-process against captured output instead of spawning the binary. */
export function buildProgram(io: CliIo = createCliIo()): import("commander").Command {
  const program = new Command();
  program.name("oce").description("Open Context Engine").version(packageVersion());
  // Set before any command is added, so every command inherits it. Commander
  // ignores extra arguments by default, which made `oce index ./other` index
  // the current folder and say it was done.
  program.allowExcessArguments(false);
  program.showHelpAfterError("(add --help to see what it takes)");
  checkWorkspaces(program, io);
  registerIndexingCommands(program, io);
  registerDoctor(program, io);
  registerSearchCommands(program, io);
  registerAgentCommands(program, io);
  registerWorker(program, io);
  registerEnvironment(program, io);
  registerSandbox(program, io);
  registerMcpCommand(program, io);
  registerTeamCommands(program, io);
  registerMiscCommands(program, io);
  registerEvalAgentCommand(program, io);
  registerReviewCommand(program, io);
  registerMemoryCommand(program, io);
  return program;
}

// Only the real entry point parses argv and owns process exit codes and V8
// flags. Tests call buildProgram().parseAsync() with their own io and never
// get killed.
if (require.main === module) {
  allowV8Flags();
  stopOnClosedPipe();
  const program = buildProgram();
  // A mistyped option of `oce mcp` has to reach the client too: see below.
  program.commands.find(c => c.name() === "mcp")!.exitOverride();
  program.parseAsync().catch(async (err: any) => {
    // --help. Commander has printed it, as it has the errors it throws.
    if (err instanceof CommanderError && err.exitCode === 0) process.exit(0);
    // Every action is async. `parse()` left their rejections unhandled, so a
    // misconfiguration surfaced as a raw Node stack trace — the first thing a
    // new user saw. Print the message; keep the stack for OCE_DEBUG.
    if (!(err instanceof CliFatalError || err instanceof CommanderError)) {
      const human = createCliIo();
      human.error(String(err?.message ?? err));
      if (process.env.OCE_DEBUG && err?.stack) process.stderr.write(`${err.stack}\n`);
    }
    const [command, ...rest] = process.argv.slice(2);
    if (command === "mcp" && rest[0] !== "install" && !rest.includes("--http")) await failInitialize(String(err?.message ?? err).replace(/^error: /, ""));
    process.exit(1);
  });
}
