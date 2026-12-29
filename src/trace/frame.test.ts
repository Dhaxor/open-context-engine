import { expect, it } from "vitest";
import { readFrame } from "./frame";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
it("accepts only bounded layout data and strips arbitrary layer text", () => {
  const base = {
    format: "trace.frame/1",
    width: 320,
    height: 400,
    image: "iVBORw0KGgo=",
    layers: [{ type: "TEXT", depth: 1, font: "IBM Plex", rawText: "ignored", color: "#ff0012" }],
  };
  expect(readFrame(base).layers).toEqual([{ type: "TEXT", depth: 1, font: "IBM Plex", color: "#ff0012" }]);
  for (const input of [
    { ...base, image: "data:fake" },
    { ...base, layers: new Array(65).fill(base.layers[0]) },
    { ...base, width: -1 },
    { ...base, layers: [{ type: "X", depth: 0, width: "1" }] },
  ])
    expect(() => readFrame(input)).toThrow();
});
it("exports the selected pixels and visible measurements only", async () => {
  const frame = {
    visible: true,
    type: "FRAME",
    width: 100,
    height: 150,
    name: "Internal",
    children: [{ type: "TEXT", visible: false, characters: "never exported" }],
    fills: [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }],
    exportAsync: async () => new Uint8Array([1, 2]),
  };
  const result = await new Promise<any>((resolve, reject) => {
    const figma = {
      currentPage: { selection: [frame] },
      showUI: () => {},
      closePlugin: reject,
      ui: { postMessage: resolve },
    };
    runInNewContext(readFileSync("integrations/figma/code.js", "utf8"), { figma, __html__: "" });
  });
  expect(result.layers).toHaveLength(1);
  expect(result.layers[0].color).toBe("#ff0000");
  expect(JSON.stringify(result)).not.toMatch(/Internal|never exported/);
});
