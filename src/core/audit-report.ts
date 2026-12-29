import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { verifyAuditChain, type AuditEvent } from "./audit";
import {
  type EffectivePolicy,
  policyAllowsEdits,
  policyAllowsWebSearch,
  policyAllowsShell,
  policyRequiresAudit,
} from "./policy";

const categories = new Set([
  "run-start",
  "run-end",
  "tool-call",
  "checkpoint",
  "rewind",
  "edit",
  "search",
  "mcp",
  "approval",
  "task",
  "issue-comment",
]);
export type AuditSummary = {
  state: "intact" | "empty" | "invalid" | "unavailable" | "disabled";
  checked: number;
  line?: number;
  from?: string;
  until?: string;
  head?: string;
  totals: Record<string, number>;
};
export function auditSummary(file?: string): AuditSummary {
  const empty = (state: AuditSummary["state"]): AuditSummary => ({ state, checked: 0, totals: {} });
  if (file === undefined) return empty("disabled");
  let raw: string;
  try {
    const parent = lstatSync(dirname(file)),
      s = lstatSync(file);
    if (!parent.isDirectory() || !s.isFile() || s.nlink !== 1 || s.size > 32 * 1024 * 1024)
      return empty("unavailable");
    raw = new TextDecoder("utf8", { fatal: true }).decode(readFileSync(file));
    const current = lstatSync(file);
    if (s.ino !== current.ino || s.size !== current.size || s.mtimeMs !== current.mtimeMs)
      return empty("unavailable");
  } catch (e) {
    return empty((e as NodeJS.ErrnoException).code === "ENOENT" ? "empty" : "unavailable");
  }
  if (!raw.length) return empty("empty");
  const rows = raw.split("\n");
  if (!rows.at(-1)) rows.pop();
  if (rows.length > 100000) return empty("unavailable");
  const events: AuditEvent[] = [];
  let invalid = false;
  for (const line of rows) {
    try {
      const e = JSON.parse(line);
      if (
        !e ||
        !Number.isSafeInteger(e.seq) ||
        typeof e.type !== "string" ||
        !e.type ||
        typeof e.ts !== "string" ||
        new Date(e.ts).toISOString() !== e.ts ||
        !e.data ||
        typeof e.data !== "object" ||
        Array.isArray(e.data) ||
        typeof e.hash !== "string" ||
        typeof e.prev !== "string" ||
        Object.keys(e).length !== 6
      )
        throw Error();
      events.push(e);
    } catch {
      invalid = true;
      break;
    }
  }
  let chain;
  try {
    chain = verifyAuditChain(events);
  } catch {
    return empty("invalid");
  }
  const verified = events.slice(0, chain.checked);
  const totals: Record<string, number> = {};
  for (const event of verified) {
    const kind = categories.has(event.type) ? event.type : "other";
    totals[kind] = (totals[kind] ?? 0) + 1;
  }
  return {
    state: invalid || !chain.ok ? "invalid" : "intact",
    checked: verified.length,
    ...(invalid || !chain.ok ? { line: verified.length + 1 } : {}),
    from: verified[0]?.ts,
    until: verified.at(-1)?.ts,
    head: verified.at(-1)?.hash,
    totals,
  };
}
export function policySummary(policy?: EffectivePolicy | null) {
  const p = policy ?? undefined;
  return {
    locked: !!p?.locked,
    layers: p?.sources.length ?? 0,
    warnings: p?.warnings.length ?? 0,
    edits: policyAllowsEdits(p),
    shell: policyAllowsShell(p),
    web: policyAllowsWebSearch(p),
    requiresAudit: policyRequiresAudit(p),
    allowlist: p?.agent?.shell?.allowlist?.length,
    requiresSandbox: p?.agent?.shell?.sandbox === true,
    timeoutMs: p?.agent?.shell?.maxTimeoutMs,
    ignored: p?.ignore?.length ?? 0,
    localEmbeddings: !!p?.embedding?.localOnly,
    providers: p?.embedding?.allowedProviders?.length,
  };
}
export function auditReport(file?: string, policy?: EffectivePolicy | null, failures = 0) {
  return {
    format: "trace.audit-summary/1" as const,
    capturedAt: new Date().toISOString(),
    policy: policySummary(policy),
    chain: auditSummary(file),
    writeFailures: failures,
  };
}
export function exportAudit(path: string, file: string, policy?: EffectivePolicy | null) {
  const record = auditReport(file, policy);
  writeFileSync(path, JSON.stringify(record, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return record;
}
