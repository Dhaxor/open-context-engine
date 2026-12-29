import type { Command } from "commander";
import type { CliIo } from "../io";
import { realpathSync } from "node:fs";

export function registerSandbox(program: Command, io: CliIo) {
  program
    .command("sandbox")
    .description(
      "Review and provision a disposable worker from committed files in a trusted local Docker image",
    )
    .requiredOption("--image <sha256:id>", "Local image ID with Node, Git, tar and oce already installed")
    .requiredOption("--name <name>", "New container name")
    .option("-w, --workspace <path>", "Repository at HEAD", process.cwd())
    .option("--model-container <name>", "Share a dedicated local inference container’s network namespace")
    .option("--approve <digest>", "Create the sandbox only if this review still matches")
    .option("--json", "Machine-readable plan or receipt")
    .action(async (opts) => {
      const { planSandbox, provisionSandbox } = await import("../sandbox-project");
      const { image, name, modelContainer } = opts;
      const snapshot = await planSandbox(realpathSync(opts.workspace), { image, name, modelContainer });
      const { copy, approval } = snapshot;
      if (opts.approve === undefined) {
        const plan = {
          image,
          name,
          network: modelContainer ? "container:" + modelContainer : "none",
          tree: copy.tree,
          bytes: copy.bytes,
          excluded: copy.excluded,
          files: copy.entries.map((i) => i.file),
          approval,
        };
        if (opts.json) return io.json(plan);
        io.text("Sandbox " + name + " · " + image + " · Network " + plan.network);
        io.text(
          "Committed tree " +
            copy.tree +
            " · " +
            plan.files.length +
            " regular files · " +
            copy.bytes +
            " bytes · " +
            copy.excluded +
            " excluded.",
        );
        io.text(
          "Inspect the full file list with --json. Review tracked content for private information. The image will see every included file. Stopping the container discards all changes.",
        );
        io.text("Run again with --approve " + approval + " to create this copy.");
        return;
      }
      const receipt = await provisionSandbox(snapshot, opts.approve);
      if (opts.json) return io.json(receipt);
      io.text("Started " + receipt.id + " at " + receipt.base + ". Use the local Docker daemon.");
      io.text("oce worker start --container " + receipt.id + " --workspace /work/repo --model <local-model>");
      io.text("oce worker connect --container " + receipt.id + " --workspace /work/repo");
      io.text("Save reviewed patches before stopping this disposable container.");
    });
}
