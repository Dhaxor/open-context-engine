interface FrameReference {
  width: number;
  height: number;
  image: string;
  layers: Record<string, number | string>[];
}
export function readFrame(input: unknown): FrameReference {
  const error = () => Error("Choose a valid frame exported with Trace for Figma.");
  if (!input || typeof input !== "object") throw error();
  const f = input as Record<string, unknown>;
  const dimension = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 30000;
  if (
    f.format !== "trace.frame/1" ||
    !dimension(f.width) ||
    !dimension(f.height) ||
    typeof f.image !== "string" ||
    f.image.length > 2600000 ||
    !f.image.startsWith("iVBORw0KGgo") ||
    !Array.isArray(f.layers) ||
    !f.layers.length ||
    f.layers.length > 64
  )
    throw error();
  const layers = f.layers.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw error();
    const out: Record<string, number | string> = {};
    for (const key of [
      "depth",
      "width",
      "height",
      "itemSpacing",
      "paddingLeft",
      "paddingRight",
      "paddingTop",
      "paddingBottom",
      "cornerRadius",
      "fontSize",
    ]) {
      if (!(key in raw)) continue;
      const n = raw[key];
      if (typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > 100000) throw error();
      out[key] = n;
    }
    if (
      !/^[A-Z_]{1,40}$/.test(raw.type ?? "") ||
      typeof raw.type !== "string" ||
      typeof out.depth !== "number" ||
      !Number.isInteger(out.depth) ||
      out.depth < 0 ||
      out.depth > 5
    )
      throw error();
    out.type = raw.type;
    if (typeof raw.layout === "string" && /^(HORIZONTAL|VERTICAL|GRID)$/.test(raw.layout))
      out.layout = raw.layout;
    if (typeof raw.color === "string" && /^#[\da-fA-F]{6}$/.test(raw.color)) out.color = raw.color;
    if (typeof raw.font === "string" && /^[\p{L}\d ._-]{1,60}$/u.test(raw.font)) out.font = raw.font;
    return out;
  });
  return { width: f.width, height: f.height, image: f.image, layers };
}
