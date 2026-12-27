import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";
import { isKeyishPath } from "../core/utils";
import { launch } from "../core/program";
const run = promisify(execFile);

const types = new Map(
  Object.entries({
    html: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    svg: "image/svg+xml",
    png: "image/png",
    ico: "image/x-icon",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    woff: "font/woff",
    woff2: "font/woff2",
  }),
);
function safe(file: string) {
  return (
    file.length > 0 &&
    file.length <= 512 &&
    !isKeyishPath(file) &&
    file
      .split("/")
      .every((s) => !!s && !s.startsWith(".") && !/[\\:\x00-\x1f\x7f?#]/.test(s) && s !== "node_modules")
  );
}

export function staticEntry(file: string) {
  if (typeof file !== "string" || !safe(file) || !file.endsWith(".html"))
    throw Error("Choose a project-relative HTML file, for example web/index.html.");
  return file;
}

// Only Git's tree and blob IDs cross the capture boundary. Assets can never
// come from an adjacent checkout, a symlink or a later save to the worktree.
export function staticPreview(cwd: string, tree: string, entry: string) {
  staticEntry(entry);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw Error("Invalid preview tree.");
  const dir = path.posix.dirname(entry);
  const root = dir === "." ? "" : dir + "/";
  const url = new URL("https://trace-preview.invalid/" + encodeURIComponent(path.posix.basename(entry)));
  let reads = 0,
    bytes = 0;
  const git = async (...args: string[]) => {
    const program = launch("git", args);
    return (
      await run(program.file, program.args, {
        ...program.options,
        cwd,
        encoding: "buffer",
        timeout: 4000,
        maxBuffer: 2 * 1024 * 1024,
      })
    ).stdout;
  };
  async function load(request: URL) {
    if (request.origin !== url.origin || request.username || request.password || ++reads > 100) return;
    let rel;
    try {
      rel = decodeURIComponent(request.pathname.slice(1));
    } catch {
      return;
    }
    const file = root + rel;
    const contentType = types.get(path.posix.extname(file).slice(1).toLowerCase());
    if (!safe(file) || !contentType || (contentType.startsWith("text/html") && file !== entry)) return;
    const record = (await git("--literal-pathspecs", "ls-tree", "-l", "-z", tree, "--", file)).toString();
    const meta = /^100(?:644|755) blob ([a-f0-9]+) +([0-9]+)\t([^\0]+)\0$/.exec(record);
    if (!meta || meta[3] !== file || +meta[2] > 2 * 1024 * 1024 || (bytes += +meta[2]) > 12 * 1024 * 1024)
      return;
    const body = await git("cat-file", "blob", meta[1]);
    return {
      body,
      contentType,
      headers: {
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
      },
    };
  }
  // Bound subprocess concurrency even for a document with many parallel requests.
  let queue = Promise.resolve();
  function asset(request: URL) {
    const result = queue.then(() => load(request));
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  return { entry, url, tree, asset };
}
