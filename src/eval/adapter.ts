import { execFile } from "node:child_process";
import type { AgentTask, EvalAgent } from "./agent-runner";

export function benchmarkRates(value?: string) {
  if (value === undefined) return undefined;
  if (!/^trace=\d+(?:\.\d+)?=\d+(?:\.\d+)?$/.test(value))
    throw Error("Use --rates trace=input=output in USD per million tokens.");
  const [, input, output] = value.split("=").map(Number);
  if (![input, output].every((n) => Number.isFinite(n) && n <= 1e6)) throw Error("Invalid model rate.");
  return { input, output };
}

// Totals are cumulative across the original task, summary calls and repairs.
// A single unmetered response makes the entire cost unknown.
export class EvalUsage {
  private input = 0;
  private output = 0;
  private estimated = 0;
  private incomplete = false;
  constructor(private rates?: ReturnType<typeof benchmarkRates>) {}
  record(usage?: { inputTokens: number; outputTokens: number }, estimate = 0) {
    if (
      !usage ||
      ![usage.inputTokens, usage.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e10) ||
      usage.inputTokens + usage.outputTokens === 0
    ) {
      this.incomplete = true;
      if (Number.isSafeInteger(estimate) && estimate > 0) this.estimated += estimate;
      return;
    }
    this.input += usage.inputTokens;
    this.output += usage.outputTokens;
  }
  stats() {
    const total = this.input + this.output;
    return {
      reportedTokens: !this.incomplete && total ? total : undefined,
      estimatedTokens: this.estimated,
      modelUSD:
        !this.incomplete && total && this.rates
          ? (this.input * this.rates.input + this.output * this.rates.output) / 1e6
          : undefined,
    };
  }
}

// Operator-selected, trusted Node script. It runs with the user's permissions.
// A fresh adapter process gets a single JSON request on stdin. Only the actual
// grader can award a pass. Nothing printed by the adapter is executable.
export function externalAgent(
  script: string,
  model: string,
  task: AgentTask,
  workspace: string,
  rates?: ReturnType<typeof benchmarkRates>,
  env?: NodeJS.ProcessEnv,
): EvalAgent {
  const usage = new EvalUsage(rates);
  let attempt = 0;
  let stopped: Promise<void> | undefined;
  let steps: number | undefined, toolCalls: number | undefined;
  return {
    run: (instruction, opts) =>
      new Promise<string>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [script],
          {
            cwd: workspace,
            env,
            signal: opts?.signal,
            windowsHide: true,
            maxBuffer: 65536,
            encoding: "utf8",
          },
          (err, stdout) => {
            if (err) return reject(Error("Adapter failed or exceeded its output limit."));
            try {
              const reply = JSON.parse(stdout);
              if (reply?.model !== model || reply?.allowShell !== !!task.allowShell)
                throw Error("Adapter did not confirm the requested model and shell permission.");
              usage.record(reply.usage);
              steps = Number.isSafeInteger(reply.steps) && reply.steps >= 0 ? reply.steps : undefined;
              toolCalls =
                Number.isSafeInteger(reply.toolCalls) && reply.toolCalls >= 0 ? reply.toolCalls : undefined;
              resolve("Adapter finished.");
            } catch {
              reject(Error("Expected JSON from the adapter confirming model and allowShell."));
            }
          },
        );
        if (env) stopped = new Promise<void>((done) => child.once("close", () => done()));
        child.stdin?.on("error", () => reject(Error("Could not send the task to the adapter.")));
        child.stdin?.end(
          JSON.stringify({
            id: task.id,
            model,
            allowShell: !!task.allowShell,
            instruction,
            attempt: attempt++,
          }) + "\n",
        );
      }),
    getLastRunStats: () => ({ ...usage.stats(), steps, toolCalls }),
    close: async () => {
      await stopped;
    },
  };
}
