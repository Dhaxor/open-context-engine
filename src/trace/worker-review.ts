import { randomUUID } from "node:crypto";
import { conflictBlocks } from "./local-git";
import { resolveHunks, type WorkerConflict, type ConflictNotice } from "./worker-resolution";

const maxBytes = 256 * 1024;
const lifetime = 15 * 60_000;

// Only Git-generated, unambiguous diff3 blocks are eligible for Studio.
// The worktrees remain available for everything else.
export function reviewHunks(
  marked: string,
  n: number,
  versions: string[],
  context: Omit<WorkerConflict, "hunks" | "tail">,
): WorkerConflict {
  const invalid = () =>
    Error("Parallel conflict in " + context.file + ". Inspect the retained worker files.");
  if (
    !Number.isInteger(n) ||
    n < 1 ||
    n > 64 ||
    Buffer.byteLength(marked) > maxBytes ||
    versions.length !== 3 ||
    [...versions, marked].some((s) => /[\0\u202a-\u202e\u2066-\u2069\ufffd]/.test(s)) ||
    versions.some((s) => /^(?:<{7,}|>{7,}|\|{7,}|={7,})(?: |\r?$)/m.test(s))
  )
    throw invalid();
  const blocks = conflictBlocks(marked);
  if (blocks.length !== n) throw invalid();
  let offset = 0;
  const hunks = blocks.map((block) => {
    if (block.base === undefined) throw invalid();
    const { start, end } = block;
    const raw = marked.slice(start, end);
    // Marker endings may follow the platform's line endings.
    if (
      !["\n", "\r\n"].some(
        (nl) =>
          raw ===
          "<<<<<<< current" +
            nl +
            block.current +
            "||||||| base" +
            nl +
            block.base +
            "=======" +
            nl +
            block.incoming +
            ">>>>>>> incoming" +
            nl,
      )
    )
      throw invalid();
    const h = {
      before: marked.slice(offset, start),
      current: block.current,
      base: block.base,
      incoming: block.incoming,
    };
    offset = end;
    // Git supplies a newline before the markers even for an unterminated last line.
    if (end === marked.length) {
      for (const [i, side] of (["current", "base", "incoming"] as const).entries()) {
        if (!versions[i].endsWith("\n") && h[side] && h[side].endsWith("\n")) {
          const text = h[side].slice(0, -1);
          if (!versions[i].endsWith(text)) throw invalid();
          h[side] = text;
        }
      }
    }
    return h;
  });
  return { ...context, hunks, tail: marked.slice(offset) };
}

type Pending = { notice: ConflictNotice; review: WorkerConflict; finish: (text: string) => void };

// A proposal exists only while the original batch is waiting. Nothing in the
// task journal, session replay or task list can reconstruct its authority.
export class WorkerReviews {
  private open = new Map<string, Pending>();
  notice(id: string) {
    const item = this.open.get(id);
    return item && { ...item.notice };
  }
  private require(id: string, ticket: unknown) {
    const item = this.open.get(id);
    if (!item || item.notice.ticket !== ticket || Date.now() >= item.notice.expires)
      throw Error("This conflict review has ended. Check the task queue.");
    return item;
  }
  inspect(id: string, ticket: unknown) {
    return structuredClone(this.require(id, ticket).review);
  }
  resolve(id: string, ticket: unknown, picks: unknown) {
    const item = this.require(id, ticket);
    item.finish(resolveHunks(item.review, picks));
  }
  request(id: string, review: WorkerConflict, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (this.open.has(id)) throw Error("Another conflict is pending.");
    return new Promise((resolve, reject) => {
      const notice = { ticket: randomUUID(), count: review.hunks.length, expires: Date.now() + lifetime };
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.open.delete(id);
      };
      const cancel = () => {
        cleanup();
        reject(
          Error(
            signal.aborted
              ? "Parallel work stopped."
              : "Conflict review expired. Inspect the retained worker files.",
          ),
        );
      };
      const timer = setTimeout(cancel, lifetime);
      timer.unref?.();
      signal.addEventListener("abort", cancel, { once: true });
      this.open.set(id, {
        notice,
        review,
        finish: (text) => {
          cleanup();
          resolve(text);
        },
      });
    });
  }
}
