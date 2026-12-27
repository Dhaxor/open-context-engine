import {isKeyishPath} from "./keyish";
export {isKeyishPath};
import { createHash } from "crypto";
import * as fs from "fs";
import * as nodePath from "path";

export function sha256(data: string | Buffer): string { return createHash("sha256").update(data).digest("hex"); }

export function computeBlobName(path: string, contents: string | Buffer): string {
  const h = createHash("sha256");
  h.update(path);
  h.update(typeof contents === "string" ? Buffer.from(contents, "utf8") : contents);
  return h.digest("hex");
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new Error("Vector dimension mismatch");
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; normA += a[i] * a[i]; normB += b[i] * b[i]; }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return true;
  }
  return false;
}

export function isBinaryContent(contents: string | Buffer): boolean {
  return isBinaryBuffer(typeof contents === "string" ? Buffer.from(contents, "utf8") : contents);
}

export class PathOutsideWorkspaceError extends Error {
  constructor(inputPath: string) {
    super(`Path outside workspace: ${inputPath}`);
    this.name = "PathOutsideWorkspaceError";
  }
}

function isInsidePath(root: string, candidate: string): boolean {
  const rel = nodePath.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !nodePath.isAbsolute(rel));
}

function deepestExistingPath(abs: string): string | null {
  let cur = abs;
  while (true) {
    // A dangling link is still a path component. Never treat it as a new file.
    if (fs.lstatSync(cur, { throwIfNoEntry: false })) return cur;
    const parent = nodePath.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** Model-facing file reads and edits share the same exclusions. */
export class RestrictedFileError extends Error {
  constructor() { super("Credential-like files are blocked."); }
}

export function resolveAgentFile(workspaceRoot: string, relPath: string): string {
  return resolveContainedPath(workspaceRoot, relPath, true);
}

export function resolveWorkspacePath(workspaceRoot: string, relPath: string): string {
  return resolveContainedPath(workspaceRoot, relPath, false);
}

/** Require both lexical and real paths (including existing parents of new
 * files) to stay inside the workspace. Reject absolute paths and traversal. */
function resolveContainedPath(workspaceRoot: string, relPath: string, agentFile: boolean): string {
  if (nodePath.isAbsolute(relPath)) throw new PathOutsideWorkspaceError(relPath);
  if (relPath.split(/[\\/]+/).includes("..")) throw new PathOutsideWorkspaceError(relPath);

  const normalized = nodePath.normalize(relPath);
  const absRoot = nodePath.resolve(workspaceRoot);
  const abs = nodePath.resolve(absRoot, normalized);
  if (!isInsidePath(absRoot, abs)) throw new PathOutsideWorkspaceError(relPath);

  const restricted = (p: string) => isKeyishPath(p.replace(/\\/g, "/").toLowerCase());
  if (agentFile && restricted(normalized)) throw new RestrictedFileError();
  const existing = deepestExistingPath(abs);
  if (existing) {
    const realRoot = fs.realpathSync.native(absRoot);
    let realExisting: string;
    try {
      realExisting = fs.realpathSync.native(existing);
    } catch {
      throw new PathOutsideWorkspaceError(relPath);
    }
    if (!isInsidePath(realRoot, realExisting)) throw new PathOutsideWorkspaceError(relPath);
    if (agentFile) {
      const realFile = nodePath.resolve(realExisting, nodePath.relative(existing, abs));
      if (restricted(nodePath.relative(realRoot, realFile))) throw new RestrictedFileError();
    }
  }
  return abs;
}

export function formatResults(results: import("./types").SearchResult[]): string {
  if (!results.length) return "No results found.";
  return results.map(r => {
    const lines = r.chunk.contents.split("\n");
    const code = lines.map((l, i) => `${String(r.chunk.startLine + i).padStart(5)} │ ${l}`).join("\n");
    return `${r.chunk.path}:${r.chunk.startLine}-${r.chunk.endLine}\n${code}`;
  }).join("\n\n---\n\n");
}
