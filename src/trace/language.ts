import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as path from "node:path";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
import { launch } from "../core/program";

export type LensHit = { path: string; line: number; kind: string; label: string };
interface Location {
  uri: string;
  range: { start: { line: number } };
}

// One request, one server lifetime. LSP commands come only from a trusted
// launch option. Never accept workspace/applyEdit or executeCommand.
export async function queryLanguageServer(
  binary: string,
  root: string,
  file: string,
  text: string,
  line: number,
  column: number,
  paths: Set<string>,
) {
  const program = launch(binary, ["--stdio"]);
  const proc = spawn(program.file, program.args, {
    ...program.options,
    cwd: root,
    windowsHide: true,
    stdio: "pipe",
  });
  proc.stderr.resume();
  const rpc = createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin));
  const rootUri = pathToFileURL(root).href;
  const uri = pathToFileURL(path.join(root, file)).href;
  const languageId =
    (
      {
        ts: "typescript",
        tsx: "typescriptreact",
        js: "javascript",
        jsx: "javascriptreact",
        py: "python",
        rs: "rust",
        go: "go",
      } as Record<string, string>
    )[path.extname(file).slice(1)] ?? "plaintext";
  let timer: NodeJS.Timeout | undefined;
  const stopped = new Promise<never>((_, reject) => {
    const fail = () => reject(Error("Language service stopped. Check --lsp and project dependencies."));
    proc.on("error", fail);
    proc.on("close", fail);
    proc.stdin.on("error", fail);
    timer = setTimeout(() => reject(Error("Language server timed out.")), 15000);
  });
  rpc.onRequest("workspace/configuration", (params: any) => params.items.map(() => null));
  rpc.listen();
  const run = async () => {
    const { capabilities } = await rpc.sendRequest<any>("initialize", {
      rootUri,
      processId: process.pid,
      capabilities: {},
      workspaceFolders: [{ uri: rootUri, name: path.basename(root) }],
    });
    await rpc.sendNotification("initialized", {});
    await rpc.sendNotification("textDocument/didOpen", { textDocument: { uri, text, languageId, version: 1 } });
    const hits: LensHit[] = [];
    for (const key of ["definition", "implementation", "references"]) {
      if (!capabilities[key + "Provider"]) continue;
      const found = await rpc.sendRequest<Location[] | Location | null>("textDocument/" + key, {
        textDocument: { uri },
        position: { line: line - 1, character: column },
        ...(key === "references" ? { context: { includeDeclaration: false } } : {}),
      });
      for (const loc of (Array.isArray(found) ? found : found ? [found] : []).slice(0, 160)) {
        if (!loc.uri?.startsWith("file:")) continue;
        const p = path.relative(root, fileURLToPath(loc.uri)).split(path.sep).join("/");
        if (paths.has(p))
          hits.push({ path: p, line: loc.range.start.line + 1, kind: key, label: "Language server" });
      }
    }
    return hits;
  };
  try {
    return await Promise.race([stopped, run()]);
  } finally {
    clearTimeout(timer);
    rpc.dispose();
    proc.kill();
  }
}
