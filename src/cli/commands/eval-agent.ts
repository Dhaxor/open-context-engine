import * as fs from "fs";
import * as path from "node:path";
import { benchmarkRates, EvalUsage, externalAgent } from "../../eval/adapter";
import { parseAgentTasks, runAgentTasks, AgentTask, EvalAgent } from "../../eval/agent-runner";
import { openCodeAgent, openCodeBinary, openCodeConfig, cliVersion } from "../../eval/opencode";
import { buildSession } from "../session";
import { resolveConfig } from "../config";
import { CliIo } from "../io";

export function registerEvalAgentCommand(program: import("commander").Command, io: CliIo): void {
  program.command("eval-agent").description("Score the coding agent end to end against labeled tasks (needs an LLM provider)")
    .requiredOption("--tasks <file>", "JSON file of agent tasks: [{ id, instruction, files, verify }]")
    .option("-p, --provider <provider>", "LLM provider: openai | anthropic | google | ollama | custom")
    .option("--llm-model <model>", "LLM model (default: provider-appropriate)")
    .option("--llm-base-url <url>", "LLM endpoint override (custom/ollama)")
    .option("--api-key <key>", "LLM API key")
    .option("--embedding-provider <provider>", "Embedding provider for the task workspaces")
    .option("--embedding-model <model>", "Embedding model")
    .option("--repairs <n>", "Allow 0–3 repairs using grader output as model input (default 0)", "0")
    .option("--rates <values>", "Model USD per million tokens, e.g. trace=1=3")
    .option("--opencode <path>", "Run a local OpenCode CLI against the loopback model server")
    .option("--adapter <path>", "Run this trusted Node adapter instead of Trace, with your local permissions")
    .option("--harness <name>", "External harness label for --adapter (also specify --llm-model)")
    .option("--only <ids>", "Comma-separated task ids to run (default: all)")
    .option("--keep", "Keep task workspaces for inspection (paths are printed)")
    .option("--json", "Print the report as JSON")
    .action(async (opts: any) => {
      const diag = io.diagnosticsFor(opts);
      const rates = benchmarkRates(opts.rates);
      if (!/^[0-3]$/.test(opts.repairs)) io.fatal("Choose 0 to 3 repairs.");
      let openCode: string | undefined;
      const endpoint = opts.llmBaseUrl ?? process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
      if (opts.opencode !== undefined) {
        if (!opts.opencode || [opts.adapter, opts.harness, opts.apiKey, opts.provider, opts.embeddingProvider, opts.embeddingModel].some((arg) => arg !== undefined))
          io.fatal("Use --opencode with --llm-model and an optional loopback --llm-base-url.");
        openCodeConfig(opts.llmModel, endpoint, false);
        openCode = openCodeBinary(path.resolve(opts.opencode));
      }
      const adapter = opts.adapter ? path.resolve(opts.adapter) : undefined;
      if (adapter) {
        if (!opts.harness?.trim() || opts.harness.length > 200 || /[\x00-\x1f]/.test(opts.harness)
            || opts.harness.trim().toLowerCase() === "trace" || !opts.llmModel?.trim())
          io.fatal("Provide --harness with a distinct name and --llm-model for an external adapter.");
        if (!fs.statSync(adapter, {throwIfNoEntry:false})?.isFile()) io.fatal("Select a trusted local adapter file.");
      } else if (opts.harness) io.fatal("--harness requires --adapter.");
      const tasks = parseAgentTasks(JSON.parse(await fs.promises.readFile(opts.tasks, "utf8")));
      const selected: AgentTask[] = opts.only
        ? (() => {
            const wanted = new Set(String(opts.only).split(",").map(s => s.trim()).filter(Boolean));
            const missing = [...wanted].filter(id => !tasks.some(t => t.id === id));
            if (missing.length) io.fatal(`Unknown task ids in --only: ${missing.join(", ")}`);
            return tasks.filter(t => wanted.has(t.id));
          })()
        : tasks;

      // Each task is its own throwaway workspace with its own session, so the
      // agent's retrieval and edit history can never leak across tasks.
      const models=new Set<string>();
      const createAgent = async (workspace: string, task: AgentTask): Promise<EvalAgent> => {
        if (openCode) {
          models.add(opts.llmModel);
          return openCodeAgent(openCode, endpoint, opts.llmModel, task, workspace, rates);
        }
        if (adapter) {
          models.add(opts.llmModel);
          return externalAgent(adapter, opts.llmModel, task, workspace, rates);
        }
        const built = await buildSession({
          opts: { ...opts, workspace, fullAuto: true, allowEdits: true, allowShell:task.allowShell===true, mcp:false, index: true, watch: false, memory: false, audit: false, delegate: false, plan: false },
          diag, interactive: false, traced: false,
          resolveConfig: (o) => resolveConfig(o, io),
          fatal: (message) => { throw new Error(message); },
        });
        models.add(built.model);
        const meter = new EvalUsage(rates);
        return {
          run: (instruction,options) => built.agent.run(instruction,{
            signal:options?.signal,
            implementation: true,
            onModelResponse: (usage,estimate)=>{
              meter.record(usage,estimate);
            },
          }),
          getLastRunStats: () => ({...built.agent.getLastRunStats(), ...meter.stats()}),
          close: () => built.close(),
        };
      };

      diag.info(`Running ${selected.length} agent task(s)…`);
      const report = await runAgentTasks(selected, {
        createAgent,
        keepWorkspaces: !!opts.keep,
        repairs: Number(opts.repairs),
        onTask: (r) => {
          if (opts.json) return;
          const mark = r.ok ? "✓" : "✗";
          io.text(`  ${mark} ${r.id} (${r.durationMs}ms${r.steps !== undefined ? `, ${r.steps} steps` : ""})${r.error ? ` — ${r.error}` : ""}`);
          if (!r.ok && r.verifyOutput) io.text(`      ${r.verifyOutput.split("\n").slice(-3).join("\n      ")}`);
        },
      });
      if (opts.json) {
        io.json({...report, harness:openCode ? "OpenCode "+cliVersion : adapter ? opts.harness.trim() : "Trace", rates, model:models.size===1?[...models][0]:undefined});
        return;
      }
      io.text(`\npass ${report.passed}/${report.results.length} (${(report.passRate * 100).toFixed(0)}%) in ${(report.totalDurationMs / 1000).toFixed(1)}s`);
      if (report.failed) process.exitCode = 1;
    });
}
