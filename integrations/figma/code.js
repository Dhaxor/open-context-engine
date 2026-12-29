// Development plugin. No network access, file key, document traversal or edits.
async function run() {
  const selection = figma.currentPage.selection;
  if (
    selection.length !== 1 ||
    !selection[0].visible ||
    !["FRAME", "COMPONENT", "INSTANCE", "SECTION", "GROUP"].includes(selection[0].type)
  ) {
    figma.closePlugin("Select one visible frame, component, group or instance.");
    return;
  }
  const frame = selection[0];
  if (frame.width <= 0 || frame.height <= 0 || Math.max(frame.width, frame.height) > 30000)
    throw Error("Select a smaller frame.");
  const scale = Math.min(1, 1800 / Math.max(frame.width, frame.height));
  const png = await frame.exportAsync({
    format: "PNG",
    constraint: { type: "SCALE", value: scale },
    contentsOnly: true,
  });
  if (png.length > 1900000) throw Error("This export is too large. Choose a smaller frame.");
  const layers = [];
  const round = (v) => Math.round(v * 10) / 10;
  // Coordinates are local to the containing layer. Hidden layers are skipped.
  function visit(node, depth) {
    if (!node.visible || layers.length >= 64 || depth > 5) return;
    const item = { type: node.type, depth, width: round(node.width), height: round(node.height) };
    for (const k of [
      "itemSpacing",
      "paddingLeft",
      "paddingRight",
      "paddingTop",
      "paddingBottom",
      "cornerRadius",
      "fontSize",
    ])
      if (typeof node[k] === "number") item[k] = round(node[k]);
    if (node.layoutMode && node.layoutMode !== "NONE") item.layout = node.layoutMode;
    if (node.fontName && typeof node.fontName === "object") item.font = node.fontName.family;
    if (Array.isArray(node.fills)) {
      const solid = node.fills.find((p) => p.type === "SOLID" && p.visible !== false);
      if (solid)
        item.color =
          "#" +
          ["r", "g", "b"]
            .map((k) =>
              Math.round(solid.color[k] * 255)
                .toString(16)
                .padStart(2, "0"),
            )
            .join("");
    }
    layers.push(item);
    if ("children" in node)
      for (const child of node.children) {
        if (layers.length >= 64) break;
        visit(child, depth + 1);
      }
  }
  visit(frame, 0);
  figma.showUI(__html__, { width: 340, height: 428, themeColors: true });
  figma.ui.onmessage = (message) => {
    if (message === "done") figma.closePlugin();
  };
  figma.ui.postMessage({
    format: "trace.frame/1",
    width: round(frame.width),
    height: round(frame.height),
    layers,
    bytes: png,
  });
}
run().catch(() => figma.closePlugin("Could not export this selection. Try a smaller frame."));
