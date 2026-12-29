/** Shared read-only Studio queries. The host chooses the sessions and project
 * list. The client may only select entries in that list, never a directory. */
import type { TraceSession } from "./session";
import { architecture } from "./architecture";

type Project = { session: TraceSession };
export const queryActions = new Set([
  "discovery",
  "paths",
  "document",
  "scope",
  "callPaths",
  "callLocation",
  "services",
  "architecture",
  "architectureLocation",
  "lookup",
  "outcomes",
  "memory",
  "memoryExport",
  "references",
  "impact",
  "history",
  "notes",
  "decisions",
  "conventions",
]);
export async function queryWorkspace(
  s: TraceSession,
  body: Record<string, any>,
  signal: AbortSignal,
  projects: Project[] = [{ session: s }],
  current: Project = projects[0],
) {
  const tools = s.workspaceTools;
  if (!tools) throw Error("Studio workspace is unavailable.");
  signal.throwIfAborted();
  const file = String(body.file ?? "");
  const target = projects.find((_, index) => body.index === index);
  const owner = target === current ? tools : target?.session.workspaceTools;
  switch (body.action) {
    case "discovery": {
      const { discover } = await import("./discovery");
      return discover(
        s.meta().workspace,
        tools.paths(),
        (file) => tools.gitPathAllowed(file),
        !!s.hub?.zeroCost,
      );
    }
    case "paths":
      return tools.paths();
    case "document":
      return tools.document(file);
    case "scope":
      return tools.previewScope(
        String(body.goal ?? ""),
        s.meta().windowTokens,
        body.includeSource === true,
        signal,
      );
    case "callPaths":
    case "callLocation": {
      if (!owner) throw Error("Project unavailable.");
      const { callerPaths, callLocation } = await import("./call-paths");
      const report = await callerPaths(owner, file, String(body.symbol ?? ""), signal, body.wide === true);
      return body.action === "callLocation"
        ? callLocation(report, body.revision, body.chain, body.hop, body.forward)
        : report;
    }
    case "services": {
      const { serviceMap } = await import("./service-map");
      const sources = projects.flatMap((p, index) => {
        const tools = (p === current ? s : p.session).workspaceTools;
        return tools ? [{ tools, index }] : [];
      });
      return serviceMap(
        sources,
        signal,
        body.protocol === "graphql" || body.protocol === "grpc" ? body.protocol : "http",
        body.wide === true,
      );
    }
    case "architecture":
      return architecture(
        projects.flatMap((p, index) => {
          const session = p === current ? s : p.session;
          return session.workspaceTools?.projectGraph(index, session.meta().workspace) ?? [];
        }),
      );
    case "architectureLocation":
      if (!owner) throw Error("Project unavailable.");
      return body.revision !== undefined
        ? owner.serviceLocation(file, body.line, body.revision)
        : owner.architectureLocation(file, String(body.symbol ?? ""));
    case "lookup": {
      const query = String(body.query ?? "");
      return projects.map((p, index) => {
        const tool = p === current ? tools : p.session.workspaceTools;
        return {
          index,
          workspace: p.session.meta().workspace,
          hits: tool?.lookup(query) ?? [],
          sessions:
            tool
              ?.sessions()
              .filter((row) => row.title.toLowerCase().includes(query.toLowerCase()))
              .slice(0, 8) ?? [],
          notes:
            tool
              ?.memory()
              .filter((n) => n.text.toLowerCase().includes(query.toLowerCase()))
              .slice(0, 8) ?? [],
        };
      });
    }
    case "outcomes":
      return tools.outcomes();
    case "memory":
      return tools.memory();
    case "memoryExport":
      return tools.memoryExport();
    case "references":
      return tools.references(file, Number(body.line), String(body.symbol));
    case "impact":
      return { ...tools.impact(file), coverage: tools.coverage([file])[0], language: !!tools.languageServer };
    case "history":
      return tools.sessions();
    case "notes":
      return tools.notes();
    case "decisions":
      return tools.decisions(file);
    case "conventions":
      return tools.rulesFor(file, undefined, body.local === true);
    default:
      throw Error("Unsupported Studio query.");
  }
}
