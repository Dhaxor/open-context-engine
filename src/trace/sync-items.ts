// The sync format is an allow-list of project data. Session recordings,
// evidence excerpts, accounts, approval receipts and permissions have no slot.
import { parseProfile, type Profile } from "./profile";
import { readLayout, type Preferences } from "./layout-prefs";
import { memoryControl, type MemoryControl } from "./task-kind";
import { privateLine } from "./private-line";

export type SyncedNote = {
  kind: "memory";
  id: string;
  path: string;
  text: string;
  control: MemoryControl;
  revision: string;
};
type SavedLayout = Preferences["saved"][number];
export type SyncItem =
  | SyncedNote
  | { kind: "profile"; body: Profile }
  | { kind: "layout"; body: SavedLayout };
export type SyncPackage = { format: "trace.sync/1"; project: string; saved: number; items: SyncItem[] };
const text = (s: unknown, n: number, multi = false) => {
  if (
    typeof s !== "string" ||
    !s.trim() ||
    s.trim() !== s ||
    s.length > n ||
    (!multi && s.includes("\n")) ||
    s
      .split("\n")
      .some(
        (line) =>
          privateLine(line) ||
          /(?:^|\s)(?:[a-z]:[\\/]|~\/|\/(?:home|Users|root|mnt|private|var|etc)\/|\\\\[^\\])/i.test(line),
      )
  )
    throw Error("Private, oversized or invalid text. Remove credentials, personal details and local paths.");
  return s;
};
function record(raw: unknown, allowed: string[]) {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    Object.keys(raw).some((k) => !allowed.includes(k))
  )
    throw Error("Unexpected fields in device sync file.");
  return raw as Record<string, unknown>;
}
export function parseSyncItem(raw: unknown): SyncItem {
  const k = (raw as { kind?: unknown } | null)?.kind;
  if (k === "memory") {
    const v = record(raw, ["kind", "id", "path", "revision", "control", "text"]);
    const path = text(v.path, 500);
    if (
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(String(v.id)) ||
      typeof v.id !== "string" ||
      typeof v.revision !== "string" ||
      !/^[0-9a-f]{64}$/.test(v.revision) ||
      /[\\:\0]/.test(path) ||
      path
        .split("/")
        .some((p) => !p || p === "." || p === ".." || /^\.(git|env|open-context|ssh)(\.|$)/i.test(p))
    )
      throw Error("Invalid memory source.");
    const control = memoryControl(record(v.control, ["category", "confidence", "approved"]));
    if (!control.approved) throw Error("Approve a memory before synchronizing it.");
    return { kind: k, id: v.id, path, text: text(v.text, 1600, true), control, revision: v.revision };
  }
  const { body } = record(raw, ["kind", "body"]);
  if (k === "layout") {
    const data = record(body, ["name", "theme", "left", "right", "navigation", "inspector", "console"]);
    text(data.name, 36);
    const parsed = readLayout(JSON.stringify({ saved: [body] }))?.saved[0];
    if (!parsed || Object.entries(parsed).some(([key, value]) => value !== data[key]))
      throw Error("Invalid layout.");
    return { kind: k, body: parsed };
  }
  if (k === "profile") {
    const profile = parseProfile(body);
    // parseProfile validates the full recursive schema, including all sizes.
    // Review every allowed string as well, including skill reference contents.
    JSON.stringify(profile, (_field, raw) => (typeof raw === "string" ? text(raw, 12000, true) : raw));
    return { kind: k, body: profile };
  }
  throw Error("Unknown device sync item.");
}
export function syncKey(item: SyncItem) {
  return item.kind + ":" + (item.kind === "memory" ? item.id : item.body.name.normalize("NFC").toLowerCase());
}
export function syncRows(local: SyncItem[], remote: SyncItem[]) {
  const here = new Map(local.map((x) => [syncKey(x), x])),
    there = new Map(remote.map((x) => [syncKey(x), x]));
  return [...new Set([...there.keys(), ...here.keys()])].map((key) => {
    const local = here.get(key),
      file = there.get(key);
    return {
      key,
      local,
      file,
      status: !file
        ? "Local only"
        : !local
          ? "File only"
          : JSON.stringify(local) === JSON.stringify(file)
            ? "In sync"
            : "Different",
    } as const;
  });
}
export function parseSyncPackage(raw: unknown): SyncPackage {
  const v = record(raw, ["format", "project", "saved", "items"]);
  if (
    v.format !== "trace.sync/1" ||
    typeof v.saved !== "number" ||
    !Number.isSafeInteger(v.saved) ||
    v.saved < 0 ||
    v.saved > 8.64e15 ||
    !Array.isArray(v.items) ||
    !v.items.length ||
    v.items.length > 200
  )
    throw Error("Choose a supported Trace sync file with 1–200 items.");
  const items = v.items.map(parseSyncItem);
  if (new Set(items.map(syncKey)).size !== items.length) throw Error("Duplicate items in device sync file.");
  return { format: v.format, project: text(v.project, 96), saved: v.saved, items };
}
