import type { Command } from "commander";
import { defaultOllamaModel } from "../../core/inference-policy";
import { companionConfig } from "../../trace/companion";
import type { CliIo } from "../io";
import * as path from "node:path";

export function registerWorker(program: Command, io: CliIo) {
  program
    .command("worker <action>")
    .description("Start, connect, inspect status or stop an independent Trace worker")
    .option(
      "-w, --workspace <path>",
      "Absolute project path on the worker (defaults to the current local folder)",
    )
    .option("--ssh <host>", "Configured SSH host with Trace on PATH and an already trusted host key")
    .option("--container <name>", "Running trusted Docker container with Trace on PATH")
    .option("--environment <path>", "Absolute path on the worker to a required oce environment record")
    .option("--model <name>", "Start a zero-cost Ollama worker with this local model")
    .option("--workers <count>", "Start with 1 to 4 simultaneous tasks")
    .option("--check <command>", "Trusted worker check (repeatable)", (v: string, prev: string[]) => [
      ...(prev ?? []),
      v,
    ])
    .option("--auto-edit", "Permit agent edits when starting the service")
    .option("--sandbox-shell", "Require OS isolation for native commands")
    .option("--resume-scheduled", "Resume approved recurring tasks on restart")
    .option("--phone-port <n>", "Start a dedicated phone listener on the worker's loopback interface")
    .option("--phone-origin <url>", "Private HTTPS origin forwarding to the worker's phone listener")
    .option("--review-port <n>", "Start a dedicated guest listener on the worker's loopback interface")
    .option("--review-origin <url>", "Private HTTPS origin forwarding to the worker's guest listener")
    .option("--port <port>", "Local loopback port for connect")
    .addHelpText(
      "after",
      "\nExamples:\n  oce worker start --ssh dev --workspace /srv/app --model qwen2.5-coder:7b --check 'npm test'\n  oce worker connect --ssh dev --workspace /srv/app\n  oce worker status --container trace-box --workspace /work/app\n  oce worker stop\n\nClosing connect leaves tasks running. For other providers, launch oce trace --background directly on the trusted machine.",
    )
    .action(async (action: string, opts) => {
      const { pipeTransport, serveWorker, workerOp } = await import("../worker-protocol");
      if (action === "stdio") {
        if (process.stdin.isTTY || process.stdout.isTTY || Object.keys(opts).length)
          io.fatal("Use worker connect to attach.");
        await serveWorker(pipeTransport(process.stdin, process.stdout));
        return;
      }
      const { dialWorker, workerBridge } = await import("../worker-client");
      const { ssh, container } = opts;
      const remote = ssh !== undefined || container !== undefined;
      const workspace = remote ? opts.workspace : path.resolve(opts.workspace ?? process.cwd());
      if (remote && (!workspace || !(path.posix.isAbsolute(workspace) || /^[a-z]:[\\/]/i.test(workspace))))
        io.fatal("Supply the absolute project path on the worker with --workspace.");
      if (
        action !== "start" &&
        [
          opts.check,
          opts.autoEdit,
          opts.model,
          opts.workers,
          opts.sandboxShell,
          opts.resumeScheduled,
          opts.environment,
          opts.phonePort,
          opts.phoneOrigin,
          opts.reviewPort,
          opts.reviewOrigin,
        ].some((v) => v !== undefined)
      )
        io.fatal("Worker launch options only apply to start.");
      if (
        opts.port !== undefined &&
        (action !== "connect" || !/^\d{1,5}$/.test(opts.port) || Number(opts.port) > 65535)
      )
        io.fatal("Choose a valid local port for connect.");
      if (opts.resumeScheduled && !opts.check?.length)
        io.fatal("Resuming schedules requires a trusted check.");
      const listener = (kind: "phone" | "review") => {
        const port = opts[kind + "Port"],
          origin = opts[kind + "Origin"];
        if (port === undefined && origin === undefined) return;
        const config = companionConfig(kind, port, origin);
        return { port: config.port, origin: origin === undefined ? undefined : config.origin };
      };
      const parsed = workerOp.safeParse({
        protocol: 1,
        op: action,
        workspace,
        ...(action === "start"
          ? {
              model: opts.model ?? defaultOllamaModel,
              workers: Number(opts.workers ?? 1),
              checks: opts.check ?? [],
              autoEdit: !!opts.autoEdit,
              sandbox: !!opts.sandboxShell,
              environment: opts.environment,
              phone: listener("phone"),
              review: listener("review"),
              resume: !!opts.resumeScheduled,
            }
          : {}),
      });
      if (!parsed.success)
        return io.fatal(
          "Use worker start, connect, status or stop. Check the project path, local model name, commands and worker count.",
        );
      const target = { ssh, container },
        cmd = parsed.data;
      if (cmd.op !== "connect") {
        const link = await dialWorker(target, cmd);
        link.close();
        io.text(
          "Trace worker · " + link.reply.status + " · " + link.reply.platform + " · Node " + link.reply.node,
        );
        if (cmd.op === "start" && (cmd.phone || cmd.review))
          io.text(
            "Companions listen on the worker. Forward only their dedicated ports through your private network.",
          );
        if (cmd.op === "start")
          io.text("Use worker connect with the same target and workspace to open Studio.");
        return;
      }
      const bridge = await workerBridge(target, cmd, Number(opts.port ?? 0), (s) => io.info(s));
      io.text(
        "Trace worker · " +
          bridge.reply.platform +
          " · Node " +
          bridge.reply.node +
          "\n" +
          bridge.url +
          "\nPrivate link. Ctrl+C disconnects Studio and leaves the worker running.",
      );
      await new Promise<void>((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          void bridge.close().finally(resolve);
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
    });
}
