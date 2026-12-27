// Shared by the Studio preview and server. Clients send a list of choices,
// never a path, a patch or replacement text.
export const choices = ["current", "incoming", "both", "base"] as const;
export type Choice = (typeof choices)[number];
export type WorkerConflict = {
  file: string;
  tree: string;
  left: string;
  right: string;
  hunks: { before: string; current: string; base: string; incoming: string }[];
  tail: string;
};
export type ConflictNotice = { ticket: string; count: number; expires: number };

export function resolveHunks(review: WorkerConflict, picks: unknown): string {
  if (!Array.isArray(picks) || picks.length !== review.hunks.length || !picks.length)
    throw Error("Review every conflict before continuing.");
  const result =
    review.hunks
      .map((h, i) => {
        const pick: Choice = picks[i];
        if (!choices.includes(pick)) throw Error("Invalid conflict choice.");
        if (pick !== "both") return h.before + h[pick];
        const join = h.current && h.incoming && !h.current.endsWith("\n") ? "\n" : "";
        return h.before + h.current + join + h.incoming;
      })
      .join("") + review.tail;
  if (/^(?:<{7,}|>{7,}|\|{7,}|={7,})(?: |\r?$)/m.test(result))
    throw Error("Conflict markers remain. Inspect the worker files manually.");
  return result;
}
