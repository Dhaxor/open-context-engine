import { it, expect, describe } from "vitest";
import type { TraceEnvelope, TraceEvent } from "./protocol";
import { PresentationHistory } from "./presentation-history";
import { initialState, reduce } from "./view-model";
const wrap = (seq: number, event: TraceEvent, agentId?: string): TraceEnvelope => ({
  seq,
  sessionId: "A",
  ts: new Date(seq).toISOString(),
  event,
  agentId,
});
const text = (seq: number, value: string, id?: string) => wrap(seq, { type: "text", text: value }, id);
describe("bounded renderer recovery", () => {
  it("joins only adjacent text in the same stream without mutating delivered events", () => {
    const history = new PresentationHistory();
    const first = text(1, "A");
    for (const item of [
      first,
      text(2, "B"),
      text(3, "C", "child"),
      text(4, "D", "child"),
      text(5, "E"),
      { ...text(6, "F"), replayed: true as const },
    ])
      history.remember(item);
    const current = history.snapshot([{ ...text(7, "G"), replayed: true }, text(9, "H")]);
    expect(current.frames.map((r) => r.seq)).toEqual([2, 4, 5, 7, 9]);
    expect(current.frames[0].ts).toBe(first.ts);
    expect(current.frames.map((r) => (r.event as any).text)).toEqual(["AB", "CD", "E", "FG", "H"]);
    expect(first.event).toMatchObject({ text: "A" });
    expect(history.snapshot([]).frames.at(-1)?.event).toMatchObject({ text: "F" });
  });
  it("bounds bytes and rows, marks a partial history and forgets everything on clear", () => {
    const h = new PresentationHistory(1024, 2);
    h.remember(text(1, "x".repeat(1025)));
    expect(h.snapshot([])).toEqual({ frames: [], partial: true });
    h.clear();
    expect(h.snapshot([])).toEqual({ frames: [], partial: false });
    for (let i = 2; i < 6; i++) h.remember(text(i, "x", "agent" + i));
    const r = h.snapshot([]);
    expect(r.partial).toBe(true);
    expect(r.frames.map((v) => v.seq)).toEqual([4, 5]);
    h.remember(wrap(6, { type: "cleared" }));
    expect(h.snapshot([])).toMatchObject({ partial: false, frames: [{ seq: 6 }] });
  });
  it("replaces stale state, preserves connectivity and records truncation", () => {
    const stale = reduce(
      { ...initialState, connected: true },
      { type: "event", envelope: wrap(34, { type: "turn_start", prompt: "stale", turn: 10 }) },
    );
    const meta = { id: "A" } as any;
    const next = reduce(stale, {
      type: "event",
      envelope: { ...wrap(0, { type: "session", meta }), presentation: "partial" },
    });
    expect(next.turns).toHaveLength(0);
    expect(next.connected).toBe(true);
    expect(next.cursor).toBe(0);
    expect(next.meta).toBe(meta);
    expect(next.notices).toContainEqual(
      expect.objectContaining({ level: "warn", message: expect.stringContaining("Partial history") }),
    );
    expect(reduce(stale, { type: "event", envelope: wrap(0, { type: "session", meta }) })).toBe(stale);
  });
});
