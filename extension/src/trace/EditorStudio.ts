import * as path from "node:path";
import { createHash } from "node:crypto";
import * as vscode from "vscode";
import { inboxItems, orderInbox } from "../../../src/trace/inbox";
import { queryActions, queryWorkspace } from "../../../src/trace/workspace-queries";
import { createCheckChooser } from "../../../src/trace/desktop/checks";
import { WorkspaceTools } from "../../../src/trace/intelligence";
import { AgentHub } from "../../../src/trace/hub";
import { savedInference, localAddress } from "../../../src/core/inference-policy";
import type { SessionRegistry } from "../../../src/trace/registry";
import type { TraceSession } from "../../../src/trace/session";
import type { OpenContext } from "../../../src/core/context";
import type { SessionStore } from "../../../src/agent/session-store";
import type { AgentSettings } from "./agent-settings";

export function studioDirectory(root: string, storage: string, paths: typeof path.win32 = path): string {
  const project = createHash("sha256").update(root).digest("hex");
  const directory = paths.join(storage, "trace-studio", project);
  // SQLite on Windows must also open the rollback journal. The database
  // itself can open successfully even when its first write would fail.
  if (paths.sep === "\\" && paths.join(directory, "schedules.sqlite-journal").length >= 260) {
    return paths.join(storage, "trace-studio", project.slice(0, 32));
  }
  return directory;
}

// This host does not create an HTTP server, expose a web token, or accept
// arbitrary Studio routes. Reads use the same policy-filtered query layer.
export class EditorStudio {
  private readonly commands: string[] = [];
  private readonly choose = createCheckChooser(this.commands);
  readonly directory: string;
  constructor(
    readonly root: string,
    storage: string,
    private readonly trusted: () => boolean,
  ) {
    this.directory = studioDirectory(root, storage);
  }
  assertAccess() {
    if (!this.trusted())
      throw Error(
        "Open Trace in the original trusted workspace. Reload the window if the index folder changed.",
      );
  }
  config(ctx: OpenContext) {
    return {
      taskDir: this.directory,
      verification: { commands: this.commands, policy: ctx.getPolicy() },
      workers: 2,
      validatePolicy: () => this.assertAccess(),
    };
  }
  attach(session: TraceSession, ctx: OpenContext, store: SessionStore, settings: AgentSettings) {
    this.assertAccess();
    session.workspaceTools = new WorkspaceTools(ctx, store, this.directory);
    session.hub = new AgentHub(
      { zeroCost: !!savedInference() },
      settings.model,
      undefined,
      settings.provider,
    );
  }
  async roster(registry: SessionRegistry) {
    this.assertAccess();
    if (registry.list().length > 1) await registry.refreshChanges();
    const sessions = registry.list();
    const info = registry.taskInfo();
    return {
      projects: [this.root],
      ...info,
      sessions,
      inbox: orderInbox(inboxItems(0, sessions, info.tasks)),
    };
  }
  chooseCheck(input: unknown) {
    return this.choose(input, this.trusted, async (command) => {
      const approve = "Allow for this window";
      const answer = await vscode.window.showWarningMessage(
        "Allow " + command + " in Trace worktrees?",
        {
          modal: true,
          detail:
            "Project: " +
            this.root +
            "\n\nChecks can execute modified project code with your permissions. Failures may be sent to your selected model. Other commands stay unavailable. Close this window to revoke.",
        },
        approve,
      );
      return answer === approve;
    });
  }
  // Never test or merge bytes behind a dirty editor. Worktrees can live
  // outside of the current VS Code folder.
  assertSaved(registry: SessionRegistry) {
    this.assertAccess();
    const roots = registry
      .list()
      .map((r) => r.workspace)
      .filter(Boolean);
    for (const document of vscode.workspace.textDocuments) {
      if (!document.isDirty || document.isUntitled) continue;
      if (
        roots.some((root) => {
          const rel = path.relative(root, document.uri.fsPath);
          return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
        })
      )
        throw Error("Save the modified editor buffers first. Verification uses the files on disk.");
    }
  }
  async workspace(
    registry: SessionRegistry,
    session: TraceSession,
    input: Record<string, any>,
    signal: AbortSignal,
  ) {
    this.assertAccess();
    const tools = session.workspaceTools;
    if (!tools) throw Error("Reload Trace Studio.");
    if (queryActions.has(input.action)) return queryWorkspace(session, input, signal);
    const file = String(input.file ?? "");
    const idle = () => {
      if (session.isRunning() || registry.busy(session)) throw Error("Wait for the current task.");
    };
    switch (input.action) {
      case "agents":
        return session.hub?.list();
      case "timeline": {
        const { op, from, to, revision, withEdits } = input;
        if (
          !["diff", "preview", "branch"].includes(op) ||
          typeof to !== "string" ||
          (from !== undefined && typeof from !== "string")
        )
          throw Error("Select a checkpoint.");
        if (op === "branch") this.assertSaved(registry);
        return registry.checkpointAction(session, op, to, from, revision, withEdits === true);
      }
      case "reports":
        return registry.reports(session);
      case "issue-feeds":
        if (input.op === "sources") return [];
        break;
      case "profiles":
        return registry.profiles(session, input.change) ?? null;
      case "worker-conflict":
        return registry.tasks.conflicts.inspect(String(input.id), input.conflictTicket);
      case "repairs":
        return registry.repairMemory();
      case "decideRepair": {
        idle();
        if (
          typeof input.id !== "string" ||
          typeof input.version !== "string" ||
          !["approve", "pause", "forget"].includes(input.decision)
        )
          throw Error("Review the repair first.");
        return registry.repairMemory({ id: input.id, version: input.version, action: input.decision });
      }
      case "clearOutcomes":
        idle();
        tools.forgetOutcomes();
        return [];
      case "note": {
        const notes = tools.changeNote(
          file,
          input.text,
          input.remove,
          input.replace,
          input.version,
          input.control,
        );
        return input.version ? tools.decisions(file) : notes;
      }
      case "setConvention":
        idle();
        return tools.rulesFor(
          file,
          { version: input.version, key: input.key, accept: input.accept },
          input.local === true,
        );
      case "previewEditor": {
        const raw = await vscode.window.showInputBox({
          prompt: "Local app URL",
          placeHolder: "http://127.0.0.1:3000",
          validateInput: (s) => {
            try {
              localAddress(s);
              return undefined;
            } catch {
              return "Enter an HTTP loopback address and port.";
            }
          },
        });
        if (raw) {
          this.assertAccess();
          return vscode.commands.executeCommand("simpleBrowser.show", localAddress(raw));
        }
        return false;
      }
    }
    throw Error("That action is unavailable in the VS Code host.");
  }
}
