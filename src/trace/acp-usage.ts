import { counts, tokenCount, usageReport, type UsageReport } from "../agent/token-usage";

// Trace creates one fresh session per request. A token_usage update describes
// one model call. "used" is context occupancy and can shrink during compaction.
// https://agentclientprotocol.com/rfds/token-usage
export class AcpUsage {
  private input = 0;
  private output = 0;
  private floor = 0;
  private cumulative = 0;
  private incomplete = false;

  observe(update: { sessionUpdate: string; usage?: unknown; cumulativeUsage?: unknown }) {
    if (update.sessionUpdate === "subagent_update") {
      // We don't subscribe to child session IDs. Parent totals may omit their calls.
      this.incomplete = true;
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      const totals = update.cumulativeUsage;
      if (totals != null) {
        const total = typeof totals === "object" && "totalTokens" in totals && totals.totalTokens;
        if (tokenCount(total)) this.cumulative = Math.max(this.cumulative, total);
        else this.incomplete = true;
      }
      return;
    }
    if (update.sessionUpdate !== "token_usage") return;
    const u = update.usage;
    const item = u && typeof u === "object" ? (u as Record<string, unknown>) : {};
    // The required total checks the split. Never infer a price from a total
    // alone, even when the current model has a zero rate.
    const report = usageReport(item.inputTokens, item.outputTokens, item.totalTokens ?? null);
    const parts = report.usage;
    const size = parts ? parts.inputTokens + parts.outputTokens : (report.tokenFloor ?? 0);
    this.floor = counts(this.floor, size) ?? Number.MAX_SAFE_INTEGER;
    if (!parts || counts(this.input, this.output, size) === undefined) {
      this.incomplete = true;
      return;
    }
    // Cache and thought tokens are subsets, so do not add them a second time.
    const cached = counts(item.cachedReadTokens ?? 0, item.cachedWriteTokens ?? 0);
    const thoughts = item.thoughtTokens ?? 0;
    if (
      cached === undefined ||
      cached > parts.inputTokens ||
      !tokenCount(thoughts) ||
      thoughts > parts.outputTokens
    )
      this.incomplete = true;
    this.input += parts.inputTokens;
    this.output += parts.outputTokens;
  }

  finish(): UsageReport {
    const floor = Math.max(this.floor, this.cumulative);
    if (this.incomplete || this.cumulative > this.input + this.output)
      return floor ? { tokenFloor: floor } : {};
    return usageReport(this.input, this.output);
  }
}
