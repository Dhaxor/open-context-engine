import * as fs from "fs";
import * as path from "path";
import type { Command } from "commander";
import { CliIo } from "./io";

/**
 * Stop unless `given` is a folder. Opening a store creates every missing
 * folder on the way to it, so without this a typo becomes a new empty project
 * that indexes "successfully".
 */
export function requireWorkspace(given: string, io: CliIo): void {
  const full = path.resolve(given);
  const shown = full === given ? given : `${given} (${full})`;
  // Before the check on disk: a server started with a raw "${workspaceFolder}"
  // by an older version has already created a folder with that name.
  if (given.includes("${")) {
    io.fatal(`The workspace path is "${given}": your MCP client or shell did not fill in the variable. Use the full path to the project instead.`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(full);
  } catch (err: any) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") io.fatal(`Cannot open the workspace ${shown}: ${err?.message ?? err}`);
    io.fatal(`Workspace does not exist: ${shown}. Check the path.`);
  }
  if (!stat.isDirectory()) io.fatal(`Workspace is not a folder: ${shown}. Name the folder that holds the project.`);
}

/**
 * Settle which workspace a command works on before the command runs, for every
 * command that has -w: a `[workspace]` argument means the same as -w, and the
 * folder has to exist.
 */
export function checkWorkspaces(program: Command, io: CliIo): void {
  program.hook("preAction", (_program, command) => {
    const at = command.registeredArguments.findIndex(a => a.name() === "workspace");
    const named: string | undefined = at < 0 ? undefined : command.processedArgs[at];
    if (named !== undefined) {
      if (!named) io.fatal("The workspace argument is empty. Give the path to the project, or leave it out to use the current folder.");
      const flag: string = command.opts().workspace;
      if (command.getOptionValueSource("workspace") === "cli" && path.resolve(flag) !== path.resolve(named)) {
        io.fatal(`Two different workspaces: "${named}" and -w "${flag}". Give one of them.`);
      }
      command.setOptionValueWithSource("workspace", named, "cli");
    }
    // With the parents' options: `oce mcp install` takes -w from `oce mcp`.
    const { workspace } = command.optsWithGlobals();
    if (workspace === "") io.fatal("The workspace is empty. Give the path to the project, or leave -w out to use the current folder.");
    // These actions only read a supervisor record or revoke it. A moved
    // checkout should never prevent stopping it or removing a login entry.
    if (command.name() === "trace" && workspace && path.isAbsolute(workspace)
      && ["status", "stop", "disable-login"].includes(command.opts().service)) return;
    if (workspace) requireWorkspace(workspace, io);
  });
}
