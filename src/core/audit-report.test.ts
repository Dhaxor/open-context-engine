import { it, expect } from "vitest";
import { appendFileSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLogger } from "./audit";
import { auditReport, exportAudit } from "./audit-report";
import { emptyPolicy } from "./policy";
it("reports proof of continuity without user identifiers, arguments, policy paths or raw types", () => {
  const root = mkdtempSync(join(tmpdir(), "trace-audit-"));
  try {
    const writer = new AuditLogger({ dir: root }),
      source = writer.getFilePath(),
      out = join(root, "report.json");
    const policy = {
      ...emptyPolicy(),
      locked: true,
      lockedBy: "private-id",
      sources: ["private-path"],
      agent: { shell: { allowlist: ["private-command"] } },
    };
    expect(auditReport().chain.state).toEqual("disabled");
    expect(auditReport(source).chain.state).toEqual("empty");
    writer.log("run-start", { query: "private-text" });
    writer.log("private-type", { arguments: "private-arguments" });
    const report = exportAudit(out, source, policy);
    expect(report.chain).toMatchObject({ state: "intact", checked: 2, totals: { "run-start": 1, other: 1 } });
    expect(report.policy).toMatchObject({ locked: true, layers: 1, allowlist: 1 });
    expect(readFileSync(out, "utf8")).not.toMatch(/private-/);
    expect(() => exportAudit(out, source, policy)).toThrow();
    appendFileSync(source, "{");
    expect(auditReport(source).chain).toMatchObject({ state: "invalid", checked: 2, line: 3 });
    writeFileSync(source, readFileSync(source, "utf8").replace("private-text", "changed"));
    expect(auditReport(source).chain).toMatchObject({ state: "invalid", checked: 0, line: 1 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
