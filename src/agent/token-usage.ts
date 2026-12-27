import type { TokenUsage } from "./types";

/** A partial report can raise the token estimate but cannot authorize a USD charge. */
export interface UsageReport {
  usage?: TokenUsage;
  tokenFloor?: number;
}

export function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function counts(...parts: unknown[]): number | undefined {
  let sum = 0;
  for (const part of parts) {
    if (!tokenCount(part) || !tokenCount(sum + part)) return undefined;
    sum += part;
  }
  return sum;
}

export function usageReport(input: unknown, output: unknown, total?: unknown): UsageReport {
  const sum = counts(input, output);
  if (sum && tokenCount(input) && tokenCount(output) && (total === undefined || total === sum))
    return { usage: { inputTokens: input, outputTokens: output } };
  const tokenFloor = Math.max(0, ...[sum, total, input, output].filter(tokenCount));
  return tokenFloor ? { tokenFloor } : {};
}

export function estimateTokens(report: UsageReport, chars: number) {
  return report.usage ? 0 : Math.max(report.tokenFloor ?? 0, Math.ceil(chars / 4));
}
