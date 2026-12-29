import { expect, it } from "vitest";
import { gpuFit, parseDevices } from "./hardware";
it("ignores unknown memory and checks each device separately instead of pooling VRAM", () => {
  const cards = parseDevices("8192, 7004\nN/A, N/A\n6400, 6600\n0,0\n16384, 2000\n");
  expect(cards).toHaveLength(2);
  const available = 7004 * 1024 ** 2;
  const largest = Math.floor((available - 1024 ** 3) / 1.25);
  expect(gpuFit(largest, cards)).toEqual({ fits: true, required: available, device: "NVIDIA" });
  expect(gpuFit(largest + 1, cards)?.fits).toBe(false);
  expect(gpuFit(4_000_000_000, cards)?.fits).toBe(true);
  expect(gpuFit(0, cards)).toBeUndefined();
  expect(gpuFit(1000, [])).toBeUndefined();
});
