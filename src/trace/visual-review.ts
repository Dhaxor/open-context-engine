export interface VisualTarget {
  description: string;
  selector: string;
  left: number;
  top: number;
  width: number;
  height: number;
  id?: string;
  testId?: string;
  source?: string;
  tag?: string;
  label?: string;
}
export interface VisualIssue {
  kind: "name" | "alt" | "hit-area" | "overflow" | "language" | "heading" | "clipped";
  description: string;
  selector?: string;
}
export type PixelDelta = {
  percent: number;
  pixels: number;
  total: number;
  bounds?: { left: number; top: number; width: number; height: number };
};

// Used in Studio and by the CLI in a fresh Chromium document. Keep this
// function self-contained: nothing from the inspected app is executed here.
export async function comparePixels(input: {
  before: string;
  after: string;
  width: number;
  height: number;
}): Promise<PixelDelta> {
  const { width, height } = input;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width * height > 2048000
  )
    throw Error("Unsupported capture dimensions.");
  const load = async (source: string) => {
    if (!source.startsWith("/9j/") || source.length > 6 * 1024 * 1024)
      throw Error("Expected a Trace JPEG capture.");
    const image = new Image();
    image.src = "data:image/jpeg;base64," + source;
    await image.decode();
    if (image.naturalWidth !== width || image.naturalHeight !== height)
      throw Error("Compare captures of the same size.");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, width, height).data;
  };
  const [a, b] = await Promise.all([load(input.before), load(input.after)]);
  let left = width,
    top = height,
    right = -1,
    bottom = -1,
    pixels = 0;
  for (let i = 0; i < a.length; i += 4) {
    // Ignore small JPEG quantisation differences. No averaging away a changed color channel.
    if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) <= 24)
      continue;
    const x = (i / 4) % width,
      y = Math.floor(i / 4 / width);
    left = Math.min(x, left);
    top = Math.min(y, top);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
    pixels++;
  }
  return {
    percent: (100 * pixels) / (width * height),
    pixels,
    total: width * height,
    ...(pixels ? { bounds: { left, top, width: right - left + 1, height: bottom - top + 1 } } : {}),
  };
}
