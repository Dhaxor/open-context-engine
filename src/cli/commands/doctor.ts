import * as path from "path";
import * as fs from "fs";
import type { Command } from "commander";
import type { CliIo } from "../io";
import { loadFileConfig, loadUserMcpServers } from "../config-file";
import { checkReady, resolveProvider } from "../../agent/presets";
import { defaultStorePath } from "../../core/context";
import { readStoreIdentity, SqliteStore } from "../../core/sqlite-store";
import { WorktreeManager } from "../../trace/worktree";

/** Offline diagnostics. No model calls, MCP launches, or writable index opens. */
export function registerDoctor(program: Command, io: CliIo): void {
  program.command("doctor").description("Check local dependencies, Git, index and provider settings offline")
    .option("-w, --workspace <path>", "Workspace", process.cwd())
    .option("--store-path <path>", "Custom store directory")
    .option("--json", "Print a machine-readable report")
    .action(async opts => {
      const workspace = path.resolve(opts.workspace);
      const dir = opts.storePath || defaultStorePath(workspace);
      const checks: { name: string; status: "ok" | "warning" | "error"; detail: string }[] = [];
      const add = (name: string, detail: string, status: "ok" | "warning" | "error" = "ok") =>
        checks.push({ name, detail, status });
      add("Runtime", `Node ${process.versions.node} · ${process.platform}/${process.arch}`);
      try {
        const Database = require("better-sqlite3") as typeof import("better-sqlite3");
        new Database(":memory:").close();
        add("SQLite", "Native binding loaded");
        const problem = SqliteStore.whyNoVectors();
        add("Vectors", problem ?? "sqlite-vec loaded", problem ? "warning" : "ok");
        const file = path.join(dir, "context.db");
        if (!fs.existsSync(file)) add("Index", "Missing. Run oce index.", "warning");
        else {
          const db = new Database(file, { readonly: true, fileMustExist: true });
          try {
            const integrity = db.pragma("quick_check(1)", { simple: true });
            const index = readStoreIdentity(dir);
            if (integrity !== "ok") add("Index", "SQLite consistency check failed. Preserve the store before rebuilding.", "error");
            else if (index?.run) add("Index", "Indexing in progress. Run oce status for progress.");
            else if (!index?.populated) add("Index", "Empty. Run oce index.", "warning");
            else add("Index", index.hasVectors ? `Hybrid · ${index.provider ?? "unknown"}/${index.model ?? "unknown"}` : "Keyword search");
          } finally { db.close(); }
        }
      } catch { add("SQLite", "Cannot load SQLite or read the store. Check the installation and store permissions.", "error"); }
      const git = await new WorktreeManager({ repoRoot: workspace }).isRepo();
      add("Git", git ? "Working tree detected" : "Worktree sessions need Git and a repository.", git ? "ok" : "warning");
      try {
        const settings = loadFileConfig(workspace);
        const provider = settings.config.llm?.provider ?? "openai";
        const resolved = resolveProvider({ provider, savedModel: settings.model("llm", provider),
          baseUrl: (provider === "ollama" && process.env.OLLAMA_BASE_URL) || settings.baseUrl("llm", provider) });
        const ready = checkReady(resolved);
        add("Agent", ready.ok ? `${provider} configured (offline check)` : "Incomplete provider settings. Run oce setup.", ready.ok ? "ok" : "warning");
      } catch { add("Agent", "Review provider configuration and trusted endpoints.", "error"); }
      const mcp = loadUserMcpServers(workspace);
      add("MCP", `${Object.keys(mcp.servers).length} configured · ${mcp.warnings.length} configuration warnings`, mcp.warnings.length ? "warning" : "ok");
      if (opts.json) io.json({ workspace, checks });
      else for (const check of checks) io.text(`${check.status.padEnd(8)} ${check.name.padEnd(9)} ${check.detail}`);
      if (checks.some(c => c.status === "error")) process.exitCode = 1;
    });
}
