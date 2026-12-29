import type { Command } from "commander";
import type { CliIo } from "../io";
import { realpathSync, statSync } from "node:fs";
import {
  environmentRecord,
  environmentId,
  environmentDiff,
  saveEnvironment,
  loadEnvironment,
} from "../../trace/environment";
export function registerEnvironment(program: Command, io: CliIo) {
  program
    .command("environment")
    .description("Inspect runtime and dependency inputs, save a record or check a worker for drift")
    .option("-w, --workspace <path>", "Workspace root", process.cwd())
    .option("--save <path>", "Write a new environment record without replacing an existing file")
    .option("--compare <path>", "Fail if runtime, manifests or lockfiles differ")
    .option("--json", "Machine-readable result")
    .action((opts) => {
      if (opts.save && opts.compare) io.fatal("Choose either --save or --compare.");
      const root = realpathSync(opts.workspace);
      if (!statSync(root).isDirectory()) io.fatal("Choose a project directory.");
      const actual = environmentRecord(root);
      const differences = opts.compare ? environmentDiff(loadEnvironment(opts.compare), actual) : [];
      if (opts.save) saveEnvironment(opts.save, actual);
      if (opts.json) io.json({ id: environmentId(actual), record: actual, differences });
      else {
        io.text(
          "Environment " +
            environmentId(actual).slice(0, 12) +
            " · Trace " +
            actual.runtime.trace +
            " · Node " +
            actual.runtime.node +
            " · " +
            actual.runtime.platform +
            "-" +
            actual.runtime.arch,
        );
        io.text(
          actual.files.map((f) => f.path + "  " + f.digest.slice(0, 12)).join("\n") ||
            "No supported root manifests detected.",
        );
        if (opts.compare) io.text(differences.length ? differences.join("\n") : "All captured inputs match.");
        if (opts.save) io.text("Saved. Start Studio with --environment and this file to enforce it.");
      }
      if (differences.length) io.fail("Worker environment differs from the required record.");
    });
}
