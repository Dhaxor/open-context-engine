import * as os from "os";

/**
 * A run over the whole workspace, as its process notes it in the index's meta
 * table. It keeps a second process from indexing the same files at the same
 * time, and tells one that has another index open when this one is finished.
 */
export interface IndexRun {
  id: string;
  pid: number;
  host: string;
  /** When the process last said that it is still at it. */
  at: number;
  /** The index was created for a run that has not begun. Nobody waits for that
   *  one to index, but the index is not recreated for another kind meanwhile. */
  opening?: boolean;
  /** The index lacks something that the run has not stored yet. */
  lacks?: boolean;
}

/** Meta key of the note. */
export const RUN_KEY = "index_run";

/** How often a run says that it goes on. By a timer: storing one window of
 *  files can take minutes when the embeddings are computed on this machine. */
export const RUN_REFRESH_MS = 10_000;
/** After this long without a word it is over, also where nobody can look
 *  whether the process is alive: on another machine, or when its number went
 *  to a new process. */
const RUN_SILENT_MS = 120_000;
const OPENING_SILENT_MS = 30_000;

/** WSL has the host name of its Windows, but numbers processes on its own. */
const HOST = `${os.hostname()} (${process.platform})`;

/** The runs of this process. After a restart, in a container above all, a new
 *  process often has the number of the one that was killed. */
const ours = new Set<string>();

export function noteRun(id: string, opening: boolean, lacks = false): string {
  ours.add(id);
  return JSON.stringify({ id, pid: process.pid, host: HOST, at: Date.now(), ...(opening ? { opening } : {}), ...(lacks ? { lacks } : {}) } satisfies IndexRun);
}

export function forgetRun(id: string): void { ours.delete(id); }

/** The run in a note, or null when there is none or it is over. */
export function liveRun(note: string | null | undefined): IndexRun | null {
  if (!note) return null;
  let run: IndexRun;
  try { run = JSON.parse(note); } catch { return null; }
  if (!run || typeof run.id !== "string" || !Number.isInteger(run.pid) || run.pid <= 0) return null;
  // Either way: a clock that was set back must not keep a run alive for years.
  if (!(Math.abs(Date.now() - run.at) < (run.opening ? OPENING_SILENT_MS : RUN_SILENT_MS))) return null;
  if (run.host !== HOST) return run;
  if (run.pid === process.pid) return ours.has(run.id) ? run : null;
  try {
    process.kill(run.pid, 0);
  } catch (err: any) {
    if (err?.code !== "EPERM") return null; // EPERM: alive, and somebody else's
  }
  return run;
}

/** Whether it keeps this process from building the index for another kind of
 *  search. An index that was only opened, and here, does not: whoever opens it
 *  again with other settings means it. */
export function isInTheWay(run: IndexRun | null | undefined): run is IndexRun {
  return !!run && !(run.opening && run.pid === process.pid);
}

/** "process 4321", and where, when that is not here. */
export function describeRun(run: IndexRun): string {
  return `process ${run.pid}${run.host === HOST ? "" : ` on ${run.host}`}`;
}
