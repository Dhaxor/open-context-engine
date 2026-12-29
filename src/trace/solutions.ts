import type { Task } from "./tasks";
import { isTestFile } from "./check-inputs";
import type { AcceptanceRequest } from "./acceptance";
import type { SpendStatus } from "./spend";

export interface CompareRequest {
  goal: string;
  agents: [string, string];
  budget: number;
  limit: number;
  /** Combined USD threshold. Each side receives half. */
  maxUSD: number;
  commands: string[];
  acceptance?: AcceptanceRequest;
  includeSource?: boolean;
  reviewer?: string;
  approved: true;
}
export interface Pair {
  id: string;
  side: "A" | "B";
  head: string;
  checksId: string;
  local?:true;
}
export function reservePair(cap: number, costs: readonly (number | undefined)[], status?: SpendStatus) {
  if (!Number.isFinite(cap) || cap < 0 || cap > 1e6 || costs.length !== 2)
    throw Error("Choose a combined spending limit.");
  if (costs.some((n) => n === undefined || !Number.isFinite(n) || n < 0))
    throw Error("Configure --daily-usd and --reserve-usd before comparing metered agents.");
  if (costs.some((n) => n! > cap / 2))
    throw Error("Each side must cover its first request within half the total limit.");
  if (
    status &&
    (status.unknown ||
      status.spent + (status.held ?? 0) + costs[0]! + costs[1]! >
        status.limit + Number.EPSILON * status.limit)
  )
    throw Error("Insufficient daily allowance to start both solutions.");
}

export function changeKinds(files: readonly string[]) {
  const dependencies = files.filter((f) =>
    /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.(lock|toml)|go\.(mod|sum)|requirements[^/]*\.txt|uv\.lock|poetry\.lock|pyproject\.toml|pom\.xml|Gemfile(\.lock)?)$/.test(
      f,
    ),
  );
  const tests = files.filter(isTestFile);
  return { dependencies, tests };
}

/** Server verification is authoritative. The recommendation never authorizes a merge. */
export function compareSolutions(a: Task, b: Task) {
  const pair = a.pair;
  const other = b.pair;
  if (
    !pair ||
    !other ||
    pair.id !== other.id ||
    pair.side === other.side ||
    pair.head !== other.head ||
    a.goal !== b.goal ||
    pair.checksId !== other.checksId ||
    a.maxUSD !== b.maxUSD ||
    a.budget !== b.budget ||
    a.limit !== b.limit ||
    a.reviewer !== b.reviewer ||
    JSON.stringify(a.acceptance?.criteria) !== JSON.stringify(b.acceptance?.criteria)
  )
    throw Error("Compare two solutions to the same approved task.");
  const rows = [a, b].map((task) => {
    const run = task.attempts?.at(-1);
    const verified =
      task.stage === "ready" &&
      run?.passed === true &&
      task.revision === run.revision &&
      run.revision.split(":")[0] === pair.head &&
      run.revision.split(":")[2] === pair.head;
    const exceptions = task.acceptance?.result?.proofs.filter((p) => p.state === "exception").length ?? 0;
    const cost = !task.unpriced ? task.cost : undefined;
    const files = task.changed ?? [];
    return { task, verified, files, cost, exceptions, ...changeKinds(files) };
  });
  const [left, right] = rows;
  const both = left.verified && right.verified;
  const recommend = (index: number, reason: string) => ({ rows, pick: rows[index].task.id, reason });
  if ([a, b].some((t) => !["ready", "blocked", "cancelled"].includes(t.stage)))
    return { rows, pick: undefined, reason: "Waiting for both solutions to finish." };
  if (left.verified !== right.verified)
    return recommend(left.verified ? 0 : 1, "Only this solution passed verification on the shared base.");
  if (!both) return { rows, pick: undefined, reason: "Neither solution has current passing evidence." };
  if (left.exceptions !== right.exceptions)
    return recommend(left.exceptions < right.exceptions ? 0 : 1, "Fewer acceptance exceptions.");
  if (left.dependencies.length !== right.dependencies.length)
    return recommend(
      left.dependencies.length < right.dependencies.length ? 0 : 1,
      "Fewer dependency files changed. Review package differences.",
    );
  if (left.cost !== undefined && right.cost !== undefined && left.cost !== right.cost)
    return recommend(left.cost < right.cost ? 0 : 1, "Both passed. Lower reported spend.");
  return { rows, pick: undefined, reason: "Both passed. Inspect the patches and reviewer findings to choose." };
}
