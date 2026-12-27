/** Browser and desktop share this small, data-only storage format. */
export type Scheme = "light" | "dark" | "system";
export type Preset = {
  left: number;
  right: number;
  navigation: boolean;
  console: boolean;
  inspector: boolean;
};
type Named = Preset & { name: string; theme?: Scheme };
export type Preferences = Preset & { theme: Scheme; saved: Named[] };
export const initial: Preset = { left: 224, right: 332, navigation: true, console: false, inspector: true };
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(n)));
export function normalize(v: Partial<Preset>): Preset {
  return {
    left: Number.isFinite(v.left) ? clamp(v.left!, 204, 320) : initial.left,
    right: Number.isFinite(v.right) ? clamp(v.right!, 292, 480) : initial.right,
    navigation: v.navigation !== false,
    console: v.console === true,
    inspector: v.inspector !== false,
  };
}
function scheme(value: unknown): Scheme | undefined {
  return value === "light" || value === "dark" || value === "system" ? value : undefined;
}
export function readLayout(raw: unknown): Preferences | undefined {
  if (typeof raw !== "string" || raw.length > 8192) return;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return;
    const saved: Named[] = [];
    if (Array.isArray(v.saved))
      for (const item of v.saved) {
        if (typeof item?.name !== "string") continue;
        const name = item.name.slice(0, 36).trim();
        if (!name || saved.some((p) => p.name === name)) continue;
        saved.push({ ...normalize(item), name, theme: scheme(item.theme) });
        if (saved.length === 12) break;
      }
    return { ...normalize(v), theme: scheme(v.theme) ?? "dark", saved };
  } catch {
    return;
  }
}
