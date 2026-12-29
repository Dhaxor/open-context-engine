import type { EngineeringEvent } from "./engineering";
import type { GitHub } from "./github";
import { privateLine } from "./private-line";
import { isKeyishPath } from "../core/utils";

/**
 * The reviewer sees this complete snapshot before authorizing delivery. Only
 * pull metadata and patch data enter the model request, never a Git checkout.
 */
export async function inspectPull(
  github: GitHub,
  cwd: string,
  event: EngineeringEvent,
  allowed: (file: string) => boolean,
) {
  const n = Number(event.ref.slice(1));
  if (!Number.isSafeInteger(n) || n <= 0 || event.id !== "pr-" + n || event.ref !== "#" + n)
    throw Error("Invalid pull request.");
  const [pull, list] = await Promise.all([github.review(cwd, n), github.list(cwd)]);
  const current = list.pulls.find((row: { number: number }) => row.number === n);
  if (
    !current ||
    current.revision !== event.version ||
    pull.head !== event.version ||
    pull.title !== event.title ||
    pull.number !== n ||
    current.title !== event.title
  )
    throw Error("The pull request changed. Refresh events.");
  if (!pull.complete || !pull.files.length || pull.files.length > 50)
    throw Error("Inspect this partial or large pull request locally.");
  const valid = (path: string) =>
    !!path &&
    path.length < 512 &&
    !/[\\\0-\x1f]/.test(path) &&
    !path.split("/").some((p) => !p || p === "." || p === "..") &&
    !isKeyishPath(path) &&
    !privateLine(path) &&
    allowed(path);
  const files = pull.files.map((f) => {
    if (
      f.protected ||
      !f.complete ||
      !f.patch ||
      !valid(f.path) ||
      (f.previous && !valid(f.previous)) ||
      f.patch.split("\n").some((line) => privateLine(line.slice(1)) || privateLine(line))
    )
      throw Error("This patch includes restricted or incomplete content. Review it locally.");
    return { path: f.path, previous: f.previous, status: f.status, patch: f.patch };
  });
  const checks = current.checks.slice(0, 30).map((row: { name: string; status: string }) => {
    const name = String(row.name);
    const status = String(row.status);
    return {
      name: privateLine(name) ? "Check" : name.slice(0, 80),
      status: /^[a-z_]{1,25}$/i.test(status) ? status : "unknown",
    };
  });
  const snapshot = JSON.stringify({ base: pull.base, head: pull.head, number: n, checks, files });
  if (Buffer.byteLength(snapshot) > 22000)
    throw Error("This change exceeds the report limit. Review it locally.");
  return snapshot;
}
