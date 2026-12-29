import type { TraceEnvelope } from "./protocol";

// Keep only the prefix evicted from the exact SDK ring. UI replay can join
// consecutive deltas without inventing text or exposing cursor gaps to SDKs.
// These are original event references, except for coalesced text.
const MAX_TEXT = 16 * 1024;
function append(rows: TraceEnvelope[], item: TraceEnvelope) {
  const previous = rows.at(-1);
  if (
    previous?.event.type === "text" &&
    item.event.type === "text" &&
    previous.agentId === item.agentId &&
    previous.sessionId === item.sessionId &&
    previous.replayed === item.replayed &&
    previous.seq + 1 === item.seq &&
    previous.event.text.length + item.event.text.length <= MAX_TEXT
  ) {
    rows[rows.length - 1] = {
      ...item,
      ts: previous.ts,
      event: { type: "text", text: previous.event.text + item.event.text },
    };
    return true;
  }
  rows.push(item);
  return false;
}

export class PresentationHistory {
  private rows: TraceEnvelope[] = [];
  private sizes: number[] = [];
  private size = 0;
  private trimmed = false;
  constructor(
    private readonly cap = 2 * 1024 * 1024,
    private readonly count = 512,
  ) {}
  clear() {
    this.rows.length = this.sizes.length = 0;
    this.size = 0;
    this.trimmed = false;
  }
  remember(item: TraceEnvelope) {
    if (item.event.type === "cleared") this.clear();
    const joined = append(this.rows, item);
    let bytes: number;
    try {
      // Count only the delta when joining. Reserializing the whole growing
      // answer on every token is quadratic in the length of that answer.
      bytes = Buffer.byteLength(
        JSON.stringify(joined && item.event.type === "text" ? item.event.text : item),
      );
    } catch {
      this.clear();
      this.trimmed = true;
      return;
    }
    this.size += bytes;
    if (joined) this.sizes[this.sizes.length - 1] += bytes;
    else this.sizes.push(bytes);
    while (this.size > this.cap || this.rows.length > this.count) {
      this.size -= this.sizes.shift()!;
      this.rows.shift();
      this.trimmed = true;
    }
  }
  snapshot(tail: TraceEnvelope[]) {
    const frames = this.rows.slice();
    for (const frame of tail) append(frames, frame);
    return { frames, partial: this.trimmed };
  }
}
